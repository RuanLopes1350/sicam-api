import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, getPool } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import runEventsRepository from '../src/repository/runEventsRepository.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import runService from '../src/service/runService.js';
import sceneService from '../src/service/sceneService.js';
import seriesImageReviewRepository from '../src/repository/seriesImageReviewRepository.js';
import seriesExportService from '../src/service/seriesExportService.js';
import seriesService from '../src/service/seriesService.js';
import {
	normalizeStacItem,
	type NormalizedStacItem,
	type StacCatalogAdapter,
	type StacItemRaw,
} from '../src/utils/geo/stacClient.js';
import { markDamage } from './helpers/fixtures.js';
import cbersImageService from '../src/service/cbersImageService.js';
import { fakeCbersFetch } from './helpers/fakeCbers.js';

// Catálogo simulado: 1 cena AWS por ano em 15/08, exceto 2021 (sem cena). 2022 tem 80% de nuvem na AOI.
const YEARS_WITH_SCENE = [2018, 2019, 2020, 2022, 2023, 2024];
const CLOUD_BY_YEAR: Record<number, number> = { 2018: 0, 2019: 0, 2020: 1, 2022: 80, 2023: 0, 2024: 2 };
// Máscara de mata simulada (100 px, índice < N = mata). Desmate entre 2020 e 2023:
// referência 2024 tem mata em 4 px; em 2020/2019/2018 quase todos os pixels hoje sem mata eram mata.
const FOREST_BY_YEAR: Record<number, number> = { 2018: 95, 2019: 93, 2020: 91, 2023: 6, 2024: 4 };
const GRID_PX = 100;

function makeItem(year: number): NormalizedStacItem {
	const id = `S2A_20LMP_${year}0815_0_L2A`;
	const prefix = `https://sentinel-cogs.s3.us-west-2.amazonaws.com/series/${year}`;
	const raw: StacItemRaw = {
		id,
		collection: 'sentinel-2-l2a',
		bbox: [-60.6, -12.9, -60.0, -12.4],
		properties: {
			datetime: `${year}-08-15T14:27:19Z`,
			'eo:cloud_cover': 5,
			's2:processing_baseline': '05.11',
			's2:mgrs_tile': '20LMP',
			'proj:epsg': 32720,
		},
		assets: {
			blue: { href: `${prefix}/b02.tif` },
			green: { href: `${prefix}/b03.tif` },
			red: { href: `${prefix}/b04.tif` },
			nir: { href: `${prefix}/b08.tif` },
			scl: { href: `${prefix}/scl.tif` },
		},
	};
	return normalizeStacItem(raw, 'aws_earth_search')!;
}

vi.mock('../src/service/seriesPackageBuilder.js', () => ({
	buildSeriesPackage: async (_seriesId: string) => {
		const { createHash } = await import('node:crypto');
		const pdf = Buffer.from('%PDF-1.4 teste');
		const zip = Buffer.from('PK-teste-zip');
		return {
			pdfBuffer: pdf,
			pdfSha256: createHash('sha256').update(pdf).digest('hex'),
			zipBuffer: zip,
			zipSha256: createHash('sha256').update(zip).digest('hex'),
			manifest: { schema: 'teste' },
			fileCount: 3,
			caseId: '00000000-0000-4000-8000-000000000001',
			seriesNumber: 1,
			protocolCode: 'CI-TESTE',
		};
	},
}));

describe('Fase 1 - Séries multitemporais (planejamento, épocas e comparações)', () => {
	let app: FastifyInstance;
	const itemsByYear = new Map<number, NormalizedStacItem>(YEARS_WITH_SCENE.map((y) => [y, makeItem(y)]));
	const enqueuedRunIds: string[] = [];
	let measuredYears: number[] = [];
	// Cenário de cena anômala: a 1ª cena medida em 2019 sai com pouca mata (fumaça); a alternativa é normal
	let anomaly2019 = false;
	let measured2019 = 0;
	let analystToken = '';
	let analyst2Token = '';
	let caseId = '';
	let case2Id = '';

	const mockCatalog: StacCatalogAdapter = {
		searchItems: async ({ fromDate, toDate }) =>
			[...itemsByYear.values()].filter((it) => {
				const d = it.acquiredAt.slice(0, 10);
				return d >= fromDate && d <= toDate;
			}),
		getItem: async ({ itemId }) => {
			const found = [...itemsByYear.values()].find((it) => it.id === itemId);
			if (!found) throw new Error(`item ${itemId} inexistente no catálogo simulado`);
			return found;
		},
		fetchAssetBytes: async () => ({ contentType: 'image/png', buffer: Buffer.alloc(0) }),
	};

	const sclEvaluator = async ({ sclTiles }: { sclTiles: ReadonlyArray<{ href: string }> }) => {
		const year = Number(/series\/(\d{4})\//.exec(sclTiles[0]!.href)![1]);
		return { aoiCloudPct: CLOUD_BY_YEAR[year] ?? 0, aoiCoveragePct: 100 };
	};

	async function createAnalyst(tag: string, ip: string): Promise<string> {
		const adminRes = await app.inject({
			method: 'POST',
			url: '/api/v1/auth/login',
			remoteAddress: '10.90.0.1',
			payload: { email: 'admin@sicam.gov.br', password: 'Sicam@Admin2026!' },
		});
		const adminToken = adminRes.json().accessToken as string;
		const email = `series.${tag}@sicam.gov.br`;
		const password = 'Sicam@Series2026!';
		const created = await app.inject({
			method: 'POST',
			url: '/api/v1/users',
			headers: { authorization: `Bearer ${adminToken}` },
			payload: {
				fullName: `Analista Séries ${tag}`,
				registrationCode: `SER-${tag.toUpperCase()}`,
				email,
				password,
				role: 'analyst',
			},
		});
		expect(created.statusCode).toBe(201);
		const login = await app.inject({
			method: 'POST',
			url: '/api/v1/auth/login',
			remoteAddress: ip,
			payload: { email, password },
		});
		return login.json().accessToken as string;
	}

	async function createCase(token: string, title: string, lonShift: number): Promise<string> {
		const res = await app.inject({
			method: 'POST',
			url: '/api/v1/cases',
			headers: { authorization: `Bearer ${token}` },
			payload: {
				title,
				aoiGeoJson: {
					type: 'Polygon',
					coordinates: [
						[
							[-60.3 + lonShift, -12.7],
							[-60.29 + lonShift, -12.7],
							[-60.29 + lonShift, -12.69],
							[-60.3 + lonShift, -12.69],
							[-60.3 + lonShift, -12.7],
						],
					],
				},
			},
		});
		expect(res.statusCode).toBe(201);
		return res.json().id as string;
	}

	// Rate limit da rota é por IP (5/hora): cada chamada do teste usa um IP de origem distinto
	let ipSeq = 0;
	const postSeries = (token: string, cid: string, body: Record<string, unknown>) =>
		app.inject({
			method: 'POST',
			url: `/api/v1/cases/${cid}/series`,
			remoteAddress: `10.91.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`,
			headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
			payload: { presetName: 'TECHNICAL_STANDARD', providers: ['aws_earth_search'], ...body },
		});

	beforeAll(async () => {
		await runMigrations();
		await runSeed();

		sceneService.setAdaptersForTesting({ catalogAdapter: mockCatalog, sclEvaluator, resetBreaker: true });
		runService.setAdaptersForTesting({
			catalogAdapter: mockCatalog,
			sclEvaluator,
			enqueueJobFn: async ({ runId }) => {
				enqueuedRunIds.push(runId);
				return `job-${runId}`;
			},
			resetBreaker: true,
		});
		const measured: number[] = [];
		seriesService.setForestMeasurerForTesting(async ({ sceneMetadata }) => {
			const year = Number(sceneMetadata.acquiredAt.slice(0, 4));
			measured.push(year);
			let forestPx = FOREST_BY_YEAR[year] ?? 0;
			if (anomaly2019 && year === 2019 && measured2019++ === 0) forestPx = 20;
			const forestMask = new Uint8Array(GRID_PX).map((_, i) => (i < forestPx ? 2 : 1));
			return {
				aoiTotalPixels: GRID_PX,
				validPixels: GRID_PX,
				forestPixels: forestPx,
				forestCoverPct: forestPx,
				validPct: 100,
				forestMask,
			};
		});
		measuredYears = measured;
		// Nenhum worker real: o planejamento é disparado manualmente via seriesService.planSeries
		vi.spyOn(runEventsRepository, 'enqueueSeriesPlanningJob').mockImplementation(
			async ({ seriesId }) => `series-${seriesId}`,
		);

		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		await app.ready();

		const tag = randomUUID().slice(0, 6);
		analystToken = await createAnalyst(`a${tag}`, '10.90.1.1');
		analyst2Token = await createAnalyst(`b${tag}`, '10.90.1.2');
		caseId = await createCase(analystToken, `Série A ${tag}`, 0);
		case2Id = await createCase(analyst2Token, `Série B ${tag}`, 0.05);
	});

	afterAll(async () => {
		seriesService.setForestMeasurerForTesting(null);
		vi.restoreAllMocks();
		if (app) await app.close();
		closeS3();
		await closeRedis();
		await closeDb();
	});

	it('valida o payload: anos pré-Sentinel-2, duplicados e estação inválida são recusados; auditor não cria', async () => {
		const bad = await postSeries(analystToken, caseId, { years: [2015, 2024] });
		expect(bad.statusCode).toBe(400);
		const dup = await postSeries(analystToken, caseId, { years: [2024, 2024] });
		expect(dup.statusCode).toBe(400);
		const season = await postSeries(analystToken, caseId, {
			years: [2023, 2024],
			season: { start: '06-01', end: '12-31' },
		});
		expect(season.statusCode).toBe(400);

		const auditorLogin = await app.inject({
			method: 'POST',
			url: '/api/v1/auth/login',
			remoteAddress: '10.90.1.9',
			payload: { email: 'auditor@sicam.gov.br', password: 'Sicam@Auditor2026!' },
		});
		const forbidden = await postSeries(auditorLogin.json().accessToken, caseId, { years: [2023, 2024] });
		expect(forbidden.statusCode).toBe(403);
	});

	it('planeja: escolhe a cena de cada ano, rejeita nuvem/sem cena e cria só a comparação válida; replanejar é idempotente', async () => {
		const res = await postSeries(analystToken, caseId, { years: [2021, 2022, 2023, 2024] });
		expect(res.statusCode).toBe(202);
		const { seriesId, status, years } = res.json();
		expect(status).toBe('planning');
		expect(years).toEqual([2021, 2022, 2023, 2024]);

		await seriesService.planSeries(seriesId, randomUUID());

		const detail = await app.inject({
			method: 'GET',
			url: `/api/v1/series/${seriesId}`,
			headers: { authorization: `Bearer ${analystToken}` },
		});
		expect(detail.statusCode).toBe(200);
		const body = detail.json();

		const byYear = Object.fromEntries(
			body.epochs.map((e: { year: number }) => [e.year, e]),
		) as Record<number, { status: string; rejectionReason: string | null; itemIds: string[] }>;
		expect(byYear[2021]!.status).toBe('no_scene');
		expect(byYear[2021]!.rejectionReason).toMatch(/^NO_SCENES_IN_WINDOW/);
		expect(byYear[2022]!.status).toBe('unusable');
		expect(byYear[2022]!.rejectionReason).toMatch(/^HIGH_AOI_CLOUD/);
		expect(byYear[2023]!.status).toBe('selected');
		expect(byYear[2023]!.itemIds).toEqual(['S2A_20LMP_20230815_0_L2A']);
		expect(byYear[2024]!.status).toBe('selected');

		// Anos descartados são ignorados: a comparação consecutiva une as épocas utilizáveis 2023 -> 2024
		expect(body.status).toBe('running');
		expect(body.comparisons).toHaveLength(1);
		expect(body.comparisons[0]).toMatchObject({ fromYear: 2023, toYear: 2024, status: 'queued' });
		expect(body.progress).toEqual({ totalComparisons: 1, completed: 0, failed: 0, running: 1 });
		expect(enqueuedRunIds).toContain(body.comparisons[0].runId);

		// Replanejar (retentativa do job) não duplica runs
		const before = enqueuedRunIds.length;
		await seriesService.planSeries(seriesId, randomUUID());
		expect(enqueuedRunIds.length).toBe(before);
		const pool = getPool();
		const count = await pool.query('SELECT COUNT(*)::int AS n FROM analysis_runs WHERE series_id = $1', [seriesId]);
		expect(count.rows[0].n).toBe(1);

		// O run herda parâmetros e cenas da época e fica vinculado à série e às épocas
		const run = await pool.query(
			`SELECT r.t0_item_ids, r.t1_item_ids, r.series_from_epoch_id, r.series_to_epoch_id, r.preset_name
         FROM analysis_runs r WHERE r.series_id = $1`,
			[seriesId],
		);
		expect(run.rows[0].t0_item_ids).toEqual(['S2A_20LMP_20230815_0_L2A']);
		expect(run.rows[0].t1_item_ids).toEqual(['S2A_20LMP_20240815_0_L2A']);
		expect(run.rows[0].preset_name).toBe('TECHNICAL_STANDARD');

		// Quando o run termina, o status agregado da série é recalculado
		const runId = body.comparisons[0].runId as string;
		await pool.query("UPDATE analysis_runs SET status = 'ready_for_review' WHERE id = $1", [runId]);
		await seriesService.refreshStatusForRun(runId);
		const done = await app.inject({
			method: 'GET',
			url: `/api/v1/series/${seriesId}`,
			headers: { authorization: `Bearer ${analystToken}` },
		});
		expect(done.json().status).toBe('ready_for_review');
		expect(done.json().finishedAt).not.toBeNull();

		const list = await app.inject({
			method: 'GET',
			url: `/api/v1/cases/${caseId}/series`,
			headers: { authorization: `Bearer ${analystToken}` },
		});
		expect(list.json().items[0]).toMatchObject({ id: seriesId, status: 'ready_for_review' });

		const csv = await app.inject({
			method: 'GET',
			url: `/api/v1/series/${seriesId}/export.csv`,
			headers: { authorization: `Bearer ${analystToken}` },
		});
		expect(csv.statusCode).toBe(200);
		expect(csv.headers['content-type']).toMatch(/text\/csv/);
		expect(csv.headers['x-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
		expect(csv.body).toContain('secao;ano;de;para');
		expect(csv.body).toContain('comparacao');
	});

	it('falha de forma explícita quando menos de 2 anos têm cena utilizável', async () => {
		const res = await postSeries(analystToken, caseId, { years: [2021, 2022] });
		expect(res.statusCode).toBe(202);
		const { seriesId } = res.json();
		await seriesService.planSeries(seriesId, randomUUID());

		const detail = (
			await app.inject({
				method: 'GET',
				url: `/api/v1/series/${seriesId}`,
				headers: { authorization: `Bearer ${analystToken}` },
			})
		).json();
		expect(detail.status).toBe('failed');
		expect(detail.errorCode).toBe('ERR_SERIES_INSUFFICIENT_EPOCHS');
		expect(detail.comparisons).toHaveLength(0);
	});

	it('aplica o limite de séries simultâneas por operador (409)', async () => {
		const first = await postSeries(analyst2Token, case2Id, { years: [2023, 2024] });
		const second = await postSeries(analyst2Token, case2Id, { years: [2023, 2024] });
		expect(first.statusCode).toBe(202);
		expect(second.statusCode).toBe(202);
		const third = await postSeries(analyst2Token, case2Id, { years: [2023, 2024] });
		expect(third.statusCode).toBe(409);
		expect(third.json().code).toBe('ERR_CONCURRENT_JOBS_LIMIT');
	});

	it('marca a série como failed quando o planejamento esgota as tentativas', async () => {
		const res = await postSeries(analystToken, caseId, { years: [2023, 2024] });
		expect(res.statusCode).toBe(202);
		const { seriesId } = res.json();
		await seriesService.onPlanningFailed(seriesId, 'ERR_UPSTREAM_STAC_UNAVAILABLE', 'catálogos fora do ar');
		const detail = (
			await app.inject({
				method: 'GET',
				url: `/api/v1/series/${seriesId}`,
				headers: { authorization: `Bearer ${analystToken}` },
			})
		).json();
		expect(detail.status).toBe('failed');
		expect(detail.errorCode).toBe('ERR_UPSTREAM_STAC_UNAVAILABLE');
	});

	it('back_to_forest: volta do ano de referência até achar mata e inclui 2 anos antes do desmate', async () => {
		const res = await postSeries(analystToken, caseId, {
			strategy: 'back_to_forest',
			referenceYear: 2024,
			yearsBeforeClearing: 2,
		});
		expect(res.statusCode, res.body).toBe(202);
		const { seriesId } = res.json();
		await seriesService.planSeries(seriesId, randomUUID());

		const body = (
			await app.inject({
				method: 'GET',
				url: `/api/v1/series/${seriesId}`,
				headers: { authorization: `Bearer ${analystToken}` },
			})
		).json();

		// 2024 e 2023 sem mata; 2022 nublado (descartado); 2021 sem cena; 2020 com mata → 2020 e 2019
		expect(body.strategy).toBe('back_to_forest');
		expect(body.years).toEqual([2019, 2020, 2023, 2024]);
		expect(body.planSummary).toMatchObject({
			outcome: 'forest_found',
			referenceYear: 2024,
			forestYear: 2020,
			clearingYear: 2023,
			startYear: 2019,
		});
		const role = Object.fromEntries(body.epochs.map((e: { year: number; role: string | null }) => [e.year, e.role]));
		expect(role).toMatchObject({ 2024: 'reference', 2023: 'clearing', 2020: 'forest', 2019: 'pre_clearing' });
		// 2019 e 2018 confirmam a estabilização (sem ganho relevante); só 2019 entra na janela
		expect(role[2018] ?? null).toBeNull();

		const forestEpoch = body.epochs.find((e: { year: number }) => e.year === 2020);
		expect(forestEpoch.forestCoverPct).toBe(91);
		expect(forestEpoch.forestInClearedPct).toBeGreaterThan(85);
		expect(measuredYears).toContain(2018);

		// consecutive entre os anos escolhidos: 2019→2020, 2020→2023, 2023→2024
		expect(body.status).toBe('running');
		expect(body.comparisons.map((c: { fromYear: number; toYear: number }) => `${c.fromYear}-${c.toYear}`).sort()).toEqual([
			'2019-2020',
			'2020-2023',
			'2023-2024',
		]);
	});

	it('back_to_forest: cena anômala (queda brusca de mata) é substituída por outra cena do mesmo ano', async () => {
		const alt = makeItem(2019);
		alt.id = 'S2B_20LMP_20190801_0_L2A';
		alt.acquiredAt = '2019-08-01T14:27:19Z';
		alt.passDateUtc = '2019-08-01';
		itemsByYear.set(1002019, alt);
		anomaly2019 = true;
		measured2019 = 0;
		try {
			const res = await postSeries(analystToken, caseId, { strategy: 'back_to_forest', referenceYear: 2024 });
			expect(res.statusCode, res.body).toBe(202);
			const { seriesId } = res.json();
			await seriesService.planSeries(seriesId, randomUUID());
			const body = (
				await app.inject({
					method: 'GET',
					url: `/api/v1/series/${seriesId}`,
					headers: { authorization: `Bearer ${analystToken}` },
				})
			).json();
			const e2019 = body.epochs.find((e: { year: number }) => e.year === 2019);
			expect(measured2019).toBe(2);
			expect(e2019.forestCoverPct).toBe(93);
			expect(body.planSummary.notes.join(' ')).toMatch(/substituída pela cena de/);
		} finally {
			itemsByYear.delete(1002019);
			anomaly2019 = false;
		}
	});

	it('back_to_forest com anchorYears: grava a âncora no plano; falha da âncora não derruba a série', async () => {
		seriesService.setAnchorMeasurerForTesting(async ({ anchorYear, referenceMask }) => {
			let cleared = 0;
			for (const v of referenceMask) if (v === 1) cleared++;
			return {
				year: anchorYear,
				sensor: 'landsat-5',
				sceneId: 'LT05_TESTE',
				acquiredAt: '2008-07-23',
				daysFromCutoff: 1,
				validPct: 100,
				forestCoverPct: 90,
				clearedNowHa: cleared,
				consolidatedHa: 1,
				afterCutoffHa: cleared - 1,
				ambiguousHa: 0,
				undeterminedHa: 0,
				paired: true,
				controlSceneId: 'LC09_TESTE',
				rgbPng: Buffer.from('png-de-teste'),
			};
		});
		try {
			await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE case_id = $1", [caseId]);
			const res = await postSeries(analystToken, caseId, { strategy: 'back_to_forest', referenceYear: 2024, anchorYears: [2008] });
			expect(res.statusCode, res.body).toBe(202);
			await seriesService.planSeries(res.json().seriesId, randomUUID());
			const ok = (
				await app.inject({ method: 'GET', url: `/api/v1/series/${res.json().seriesId}`, headers: { authorization: `Bearer ${analystToken}` } })
			).json();
			expect(ok.planSummary.anchor).toMatchObject({ year: 2008, sensor: 'landsat-5', consolidatedHa: 1 });
			expect(ok.planSummary.notes.join(' ')).toMatch(/Âncora 2008/);
			// miniatura da âncora vai para o storage privado; os bytes nunca entram no resumo do plano
			expect(ok.planSummary.anchor.rgbStorageKey).toMatch(/anchor_2008_rgb\.png$/);
			expect(ok.planSummary.anchor.rgbSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(ok.planSummary.anchor.rgbPng).toBeUndefined();

			// 1998 entra como referência histórica, sem tocar no resumo legal de 2008
			await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE case_id = $1", [caseId]);
			const both = await postSeries(analystToken, caseId, { strategy: 'back_to_forest', referenceYear: 2024, anchorYears: [2008, 1998] });
			await seriesService.planSeries(both.json().seriesId, randomUUID());
			const withHistory = (
				await app.inject({ method: 'GET', url: `/api/v1/series/${both.json().seriesId}`, headers: { authorization: `Bearer ${analystToken}` } })
			).json();
			expect(withHistory.anchorYears).toEqual([1998, 2008]);
			expect(withHistory.planSummary.anchor.year).toBe(2008);
			expect(withHistory.planSummary.historicalAnchors).toHaveLength(1);
			expect(withHistory.planSummary.historicalAnchors[0]).toMatchObject({ year: 1998 });
			expect(withHistory.planSummary.historicalAnchors[0].rgbStorageKey).toMatch(/anchor_1998_rgb\.png$/);
			expect(withHistory.planSummary.notes.join(' ')).toMatch(/Referência histórica 1998/);

			seriesService.setAnchorMeasurerForTesting(async () => {
				throw new Error('catálogo Landsat fora do ar');
			});
			await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE case_id = $1", [caseId]);
			const res2 = await postSeries(analystToken, caseId, { strategy: 'back_to_forest', referenceYear: 2024, anchorYears: [2008] });
			await seriesService.planSeries(res2.json().seriesId, randomUUID());
			const degraded = (
				await app.inject({ method: 'GET', url: `/api/v1/series/${res2.json().seriesId}`, headers: { authorization: `Bearer ${analystToken}` } })
			).json();
			expect(degraded.planSummary.anchor).toBeNull();
			expect(degraded.planSummary.notes.join(' ')).toMatch(/Âncora 2008 indisponível/);
			expect(degraded.years.length).toBeGreaterThan(1);
		} finally {
			seriesService.setAnchorMeasurerForTesting(null);
		}
	});

	it('história anual: mede todos os anos, aplica a regra temporal e gera o resumo', async () => {
		await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE case_id = $1", [caseId]);

		const invalid = await postSeries(analystToken, caseId, { strategy: 'annual_history', referenceYear: 2016 });
		expect(invalid.statusCode).toBe(400);
		const withYears = await postSeries(analystToken, caseId, { strategy: 'annual_history', years: [2023, 2024] });
		expect(withYears.statusCode).toBe(400);

		const res = await postSeries(analystToken, caseId, { strategy: 'annual_history', referenceYear: 2024 });
		expect(res.statusCode, res.body).toBe(202);
		expect(res.json().years).toEqual([2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024]);
		await seriesService.planSeries(res.json().seriesId, randomUUID());

		const series = (
			await app.inject({ method: 'GET', url: `/api/v1/series/${res.json().seriesId}`, headers: { authorization: `Bearer ${analystToken}` } })
		).json();
		const summary = series.planSummary;
		expect(series.strategy).toBe('annual_history');
		expect(summary.temporal.endYear).toBe(2024);
		expect(summary.temporal.suppressedHa).toBeGreaterThan(0);
		expect(summary.temporal.intervals.length).toBeGreaterThan(0);
		expect(summary.clearingYear).not.toBeNull();
		expect(summary.notes.join(' ')).toMatch(/História anual/);
	});

	it('exportação da série: permissões, pré-condições, fila, geração, download e auditoria', async () => {
		await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE case_id = $1", [caseId]);
		const res = await postSeries(analystToken, caseId, { years: [2023, 2024] });
		expect(res.statusCode, res.body).toBe(202);
		const { seriesId } = res.json();
		await seriesService.planSeries(seriesId, randomUUID());

		let ip = 0;
		const requestExport = (token: string, body: Record<string, unknown> = {}) =>
			app.inject({
				method: 'POST',
				url: `/api/v1/series/${seriesId}/exports`,
				remoteAddress: `10.93.0.${++ip}`,
				headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
				payload: body,
			});

		// auditor não exporta; sem comparação concluída também não
		const auditorLogin = await app.inject({
			method: 'POST',
			url: '/api/v1/auth/login',
			remoteAddress: '10.94.0.1',
			payload: { email: 'auditor@sicam.gov.br', password: 'Sicam@Auditor2026!' },
		});
		expect((await requestExport(auditorLogin.json().accessToken)).statusCode).toBe(403);
		const early = await requestExport(analystToken);
		expect(early.statusCode).toBe(409);
		expect(early.json().code).toBe('ERR_RUN_NOT_REVIEWABLE');
		expect(early.json().detail).toMatch(/ainda não terminou|ainda não tem/);
		expect((await requestExport(analystToken, { upscale: 3 })).statusCode).toBe(400);

		const runRow = await getPool().query('SELECT id FROM analysis_runs WHERE series_id = $1 LIMIT 1', [seriesId]);
		await getPool().query("UPDATE analysis_runs SET status = 'ready_for_review' WHERE id = $1", [runRow.rows[0].id]);

		// Com uma comparação a mais ainda em andamento, o pacote PARCIAL é recusado (nunca 2018-2021 de uma série 2018-2025)
		await getPool().query("UPDATE analysis_series SET status = 'running' WHERE id = $1", [seriesId]);
		const partial = await requestExport(analystToken);
		expect(partial.statusCode).toBe(409);
		expect(partial.json().detail).toMatch(/ainda não terminou/);
		await getPool().query("UPDATE analysis_series SET status = 'ready_for_review' WHERE id = $1", [seriesId]);

		// Sem município a série também não emite; sem dano marcado, emite (o dano é opcional)
		const saved = await getPool().query('SELECT primary_municipality_name FROM analysis_cases WHERE id = $1', [caseId]);
		await getPool().query('UPDATE analysis_cases SET primary_municipality_name = NULL WHERE id = $1', [caseId]);
		const blocked = await requestExport(analystToken);
		expect(blocked.json().code).toBe('ERR_EMISSION_BLOCKED');
		await getPool().query('UPDATE analysis_cases SET primary_municipality_name = $2 WHERE id = $1', [caseId, saved.rows[0].primary_municipality_name]);
		await markDamage(caseId);

		const accepted = await requestExport(analystToken, { upscale: 4, focus: 'contexto' });
		expect(accepted.statusCode, accepted.body).toBe(202);
		const { exportId } = accepted.json();
		const dup = await requestExport(analystToken);
		expect(dup.statusCode).toBe(409);
		expect(dup.json().code).toBe('ERR_CONCURRENT_JOBS_LIMIT');

		// Miniaturas CBERS do lote; o servidor do INPE é simulado sobre a área do caso
		const optionsUrl = `/api/v1/series/${seriesId}/main-image-options`;
		const offline = await app.inject({ method: 'GET', url: optionsUrl, headers: { authorization: `Bearer ${analystToken}` } });
		expect(offline.json()).toEqual({ items: [] });
		cbersImageService.setFetchForTesting(fakeCbersFetch({ features: [] }));
		const empty = await app.inject({ method: 'GET', url: optionsUrl, headers: { authorization: `Bearer ${analystToken}` } });
		expect(empty.statusCode, empty.body).toBe(200);
		cbersImageService.setFetchForTesting(null);
		const unknown = await app.inject({
			method: 'GET',
			url: `/api/v1/series/${randomUUID()}/main-image-options`,
			headers: { authorization: `Bearer ${analystToken}` },
		});
		expect(unknown.statusCode).toBe(404);

		await seriesExportService.processExportJob(exportId, randomUUID());
		const list = (
			await app.inject({ method: 'GET', url: `/api/v1/series/${seriesId}/exports`, headers: { authorization: `Bearer ${analystToken}` } })
		).json();
		expect(list.items[0]).toMatchObject({ id: exportId, status: 'ready', upscale: 4, focus: 'contexto', fileCount: 3 });
		expect(list.items[0].zipSha256).toMatch(/^[0-9a-f]{64}$/);

		const pdf = await app.inject({ method: 'GET', url: `/api/v1/series-exports/${exportId}/download?artifact=pdf`, headers: { authorization: `Bearer ${analystToken}` } });
		expect(pdf.statusCode).toBe(200);
		expect(pdf.headers['content-type']).toBe('application/pdf');
		expect(pdf.headers['x-artifact-sha256']).toBe(list.items[0].pdfSha256);
		expect(pdf.body).toContain('%PDF');
		const zip = await app.inject({ method: 'GET', url: `/api/v1/series-exports/${exportId}/download?artifact=zip`, headers: { authorization: `Bearer ${analystToken}` } });
		expect(zip.statusCode).toBe(200);
		expect(zip.headers['content-type']).toBe('application/zip');

		// Conferência de nuvem: guarda sem duplicar, lista, responde e audita
		const review = { seriesId, year: 2022, sceneId: 'cena-em-duvida', acquiredAt: '2022-08-05', cloudPct: '12.6', thumbnailPng: 'bWluaQ==' };
		await seriesImageReviewRepository.addMissing([review]);
		await seriesImageReviewRepository.addMissing([review]);
		const url = `/api/v1/series/${seriesId}/image-reviews`;
		const headers = { authorization: `Bearer ${analystToken}` };
		const listed = (await app.inject({ method: 'GET', url, headers })).json();
		expect(listed.items).toHaveLength(1);
		expect(listed.items[0]).toMatchObject({ year: 2022, cloudPct: 12.6, decision: null });
		const answered = await app.inject({ method: 'PUT', url: `${url}/${listed.items[0].id}`, headers, payload: { decision: 'rejected' } });
		expect(answered.statusCode).toBe(200);
		expect(answered.json().decision).toBe('rejected');
		const unknownReview = await app.inject({ method: 'PUT', url: `${url}/${randomUUID()}`, headers, payload: { decision: 'approved' } });
		expect(unknownReview.statusCode).toBe(404);
		const reviewed = await getPool().query("SELECT action FROM audit_logs WHERE entity_id = $1 AND action = 'series_image_reviewed'", [seriesId]);
		expect(reviewed.rows).toHaveLength(1);

		const audit = await getPool().query("SELECT action FROM audit_logs WHERE entity_id = $1 AND action IN ('series_export_generated','series_export_downloaded')", [seriesId]);
		expect(audit.rows.map((r: { action: string }) => r.action).sort()).toEqual(['series_export_downloaded', 'series_export_downloaded', 'series_export_generated']);

		const missing = await app.inject({ method: 'GET', url: `/api/v1/series-exports/${randomUUID()}/download?artifact=pdf`, headers: { authorization: `Bearer ${analystToken}` } });
		expect(missing.statusCode).toBe(404);
	});

	it('back_to_forest recusa years e fixed_years exige years', async () => {
		const both = await postSeries(analystToken, caseId, { strategy: 'back_to_forest', years: [2023, 2024] });
		expect(both.statusCode).toBe(400);
		const none = await postSeries(analystToken, caseId, { strategy: 'fixed_years' });
		expect(none.statusCode).toBe(400);
	});
});
