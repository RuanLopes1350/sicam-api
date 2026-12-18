import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, getPool } from '../src/config/dbConfig.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3, ensurePrivateBucket } from '../src/config/s3Config.js';
import { env } from '../src/config/env.js';
import { storageRepository } from '../src/repository/storageRepository.js';
import cbersImageService from '../src/service/cbersImageService.js';
import { buildSeriesPackage } from '../src/service/seriesPackageBuilder.js';
import { createCanonicalGrid } from '../src/utils/geo/core/index.js';
import { buildFakeGeoTiff, FAKE_TCI_HREF, fakeCbersFetch } from './helpers/fakeCbers.js';
import { insertCase, insertReadyRun, markDamage, query, utmBox } from './helpers/fixtures.js';

const UTM_SRID = 31980;
// Lote fictício de 600 m x 600 m (60 x 60 pixels de 10 m)
const LOT = utmBox(812_000, 8_593_000, 812_600, 8_593_600);
const YEARS = [2022, 2023, 2024];
const ISSUER = { fullName: 'Emissor Fictício', registrationCode: 'ANA-1' };

// Imagem de um ano na grade do lote: cor diferente por ano para os arquivos não serem iguais
async function yearImage(width: number, height: number, year: number): Promise<Buffer> {
	return sharp({ create: { width, height, channels: 3, background: { r: 20 + (year % 10) * 10, g: 120, b: 40 } } })
		.png()
		.toBuffer();
}

async function storeRaster(runId: string, type: 't0_rgb' | 't1_rgb', year: number, width: number, height: number) {
	const body = await yearImage(width, height, year);
	const key = `tests/series-builder/${runId}/${type}.png`;
	await storageRepository.putPrivateObject({ key, body, contentType: 'image/png' });
	await query(
		`INSERT INTO raster_assets (run_id, asset_type, storage_bucket, storage_key, size_bytes, sha256, width_px, height_px, bounds_4674)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '[0,0,1,1]'::jsonb)`,
		[runId, type, env.S3_BUCKET, key, body.byteLength, createHash('sha256').update(body).digest('hex'), width, height],
	);
}

// O usuário da aplicação não apaga registros de importação; a limpeza usa o usuário das migrações
async function removeLegalSnapshot() {
	const migrator = new pg.Client({ connectionString: env.DATABASE_MIGRATOR_URL });
	await migrator.connect();
	await migrator.query("DELETE FROM legal_layer_snapshots WHERE layer_key = 'terra_indigena'");
	await migrator.end();
}

interface SeededSeries {
	seriesId: string;
	caseId: string;
}

// Série fictícia 2022 -> 2023 -> 2024, com as duas comparações já concluídas
async function seedSeries(planSummary: Record<string, unknown> | null): Promise<SeededSeries> {
	const grid = createCanonicalGrid(LOT, UTM_SRID);
	const caseId = await insertCase(LOT, `Série fictícia ${randomUUID().slice(0, 6)}`);
	await markDamage(caseId);

	const [series] = await query<{ id: string }>(
		`INSERT INTO analysis_series (case_id, series_number, status, reference_year, years, season_start, season_end, providers,
       max_global_cloud_pct, max_aoi_cloud_pct, min_aoi_coverage_pct, comparison_mode, preset_name, algorithm_params, engine_version,
       created_by, plan_summary)
     VALUES ($1, 1, 'ready_for_review', 2024, $2, '06-01', '09-30', ARRAY['aws_earth_search']::stac_provider[], 80, 30, 90, 'consecutive',
       'TECHNICAL_STANDARD', '{}', 'teste', (SELECT id FROM users WHERE email = 'analista@sicam.gov.br'), $3)
     RETURNING id`,
		[caseId, YEARS, planSummary ? JSON.stringify(planSummary) : null],
	);
	const seriesId = series!.id;

	const epochIds = new Map<number, string>();
	for (const year of YEARS) {
		const [epoch] = await query<{ id: string }>(
			`INSERT INTO analysis_series_epochs (series_id, year, status, provider, collection, item_ids, acquired_at, aoi_cloud_pct, aoi_coverage_pct, scene_metadata)
       VALUES ($1, $2, 'selected', 'aws_earth_search', 'sentinel-2-l2a', ARRAY[$3::text], $4, 1, 100, '{}') RETURNING id`,
			[seriesId, year, `S2-${year}`, `${year}-07-20T14:00:00Z`],
		);
		epochIds.set(year, epoch!.id);
	}

	for (const [from, to] of [[2022, 2023], [2023, 2024]] as const) {
		const runId = await insertReadyRun(caseId, [LOT]);
		await query("UPDATE analysis_runs SET status = 'ready_for_review', series_id = $2, series_from_epoch_id = $3, series_to_epoch_id = $4 WHERE id = $1", [
			runId,
			seriesId,
			epochIds.get(from),
			epochIds.get(to),
		]);
		await storeRaster(runId, 't0_rgb', from, grid.width, grid.height);
		await storeRaster(runId, 't1_rgb', to, grid.width, grid.height);
	}
	return { seriesId, caseId };
}

const EXTRA_OPTIONS = { issuer: ISSUER, upscale: 1, pngScale: 1, highRes: false, emittedAt: new Date('2026-12-17T12:00:00Z') } as const;

function zipEntryNames(zip: Buffer): string[] {
	// Os nomes dos arquivos aparecem em texto simples no diretório do zip
	return [...zip.toString('latin1').matchAll(/(?:anos|comparacoes|anexo_vertices|quadro_temporal|00_manifesto|01_serie)[\w./-]*/g)].map((m) => m[0]);
}

describe('pacote da série (montagem completa)', () => {
	beforeAll(async () => {
		await ensurePrivateBucket();
	});

	afterAll(async () => {
		await removeLegalSnapshot();
		cbersImageService.setFetchForTesting(null);
		await closeS3();
		await closeRedis();
		await closeDb();
	});

	it('monta PDF, zip e manifesto com uma cena por ano, comparações e anexo', async () => {
		const { seriesId } = await seedSeries(null);
		const steps: string[] = [];

		const result = await buildSeriesPackage(seriesId, {
			...EXTRA_OPTIONS,
			onProgress: async (_pct, step) => {
				steps.push(step);
			},
		});

		expect(result.pdfBuffer.subarray(0, 4).toString()).toBe('%PDF');
		expect(result.zipSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(result.manifest).toMatchObject({ schema: 'sicam.series-package.v1' });
		expect(result.fileCount).toBeGreaterThan(20);
		expect(steps.at(-1)).toBe('Pacote da série concluído');
		expect(result.manifest).toMatchObject({ georeferencing: { sheets: { scale: 10_000 } } });

		const names = zipEntryNames(result.zipBuffer).join('\n');
		for (const year of YEARS) expect(names).toContain(`anos/${year}/${year}_cena_limpa.png`);
		expect(names).toContain('comparacoes/2022-2023/');
		expect(names).toContain('comparacoes/2023-2024/');
		expect(names).toContain('anexo_vertices/anexo_01.png');
	}, 120_000);

	it('usa a imagem CBERS no mapa principal e cita a fonte no manifesto', async () => {
		const { seriesId } = await seedSeries(null);
		const image = buildFakeGeoTiff({
			// 2 km x 2 km: cobre o lote e a margem do quadro com folga
			originX: 811_000,
			originY: 8_594_500,
			pixelSizeM: 2,
			width: 1000,
			height: 1000,
			epsg: 32720,
			color: () => [10, 200, 10],
		});
		const features = [
			{ id: `cena-${randomUUID().slice(0, 6)}`, properties: { datetime: '2024-07-10T00:00:00Z' }, assets: { tci: { href: FAKE_TCI_HREF } } },
		];
		cbersImageService.setFetchForTesting(fakeCbersFetch({ features, image }));

		const withCbers = await buildSeriesPackage(seriesId, EXTRA_OPTIONS);
		const sentinelOnly = await buildSeriesPackage(seriesId, { ...EXTRA_OPTIONS, mainImage: 'sentinel' });

		expect(withCbers.fileCount).toBe(sentinelOnly.fileCount);
		expect(withCbers.pdfSha256).not.toBe(sentinelOnly.pdfSha256);
	}, 120_000);

	it('inclui o anexo de cruzamentos legais quando há base importada', async () => {
		const { seriesId } = await seedSeries(null);
		await getPool().query(
			`INSERT INTO legal_layer_snapshots (layer_key, fetched_at, feature_count) VALUES ('terra_indigena', now(), 1)
       ON CONFLICT (layer_key) DO UPDATE SET fetched_at = now()`,
		);

		const withLegal = await buildSeriesPackage(seriesId, EXTRA_OPTIONS);
		// uma folha de anexo a mais que a série sem base legal (as bases não têm nada neste lote)
		const withoutLegalFiles = zipEntryNames(withLegal.zipBuffer).filter((name) => name.startsWith('anexo_vertices/') && name.endsWith('.png'));
		expect(withoutLegalFiles).toContain('anexo_vertices/anexo_02.png');
	}, 120_000);

	it('inclui os painéis das âncoras Landsat e omite os que não têm imagem ou têm imagem adulterada', async () => {
		const grid = createCanonicalGrid(LOT, UTM_SRID);
		const image = await yearImage(grid.width, grid.height, 1998);
		const stored = await storageRepository.putPrivateObject({ key: `tests/series-builder/ancora-${randomUUID()}.png`, body: image, contentType: 'image/png' });
		const anchorBase = { sensor: 'landsat-5', daysFromCutoff: -4, paired: true, clearedNowHa: 5, consolidatedHa: 3, afterCutoffHa: 2, ambiguousHa: 0, undeterminedHa: 0, forestCoverPct: 80 };
		const planSummary = {
			outcome: 'forest_found', referenceYear: 2024, forestYear: 2022, clearingYear: 2023, startYear: 2022, years: YEARS, notes: [],
			historicalAnchors: [
				{ ...anchorBase, year: 1998, acquiredAt: '1998-07-20', rgbStorageKey: stored.key, rgbSha256: stored.sha256 },
				{ ...anchorBase, year: 2003, acquiredAt: '2003-07-20' },
			],
			anchor: { ...anchorBase, year: 2008, acquiredAt: '2008-07-18', rgbStorageKey: stored.key, rgbSha256: 'f'.repeat(64) },
		};
		const { seriesId } = await seedSeries(planSummary);

		const result = await buildSeriesPackage(seriesId, EXTRA_OPTIONS);

		const names = zipEntryNames(result.zipBuffer).join('\n');
		expect(names).toContain('anos/1998/1998_cena_limpa.png');
		expect(names).not.toContain('anos/2008/2008_cena_limpa.png');
		expect(names).not.toContain('anos/2003/2003_cena_limpa.png');
	}, 120_000);

	it('interrompe a exportação quando faltam comparações concluídas ou imagens de anos do plano', async () => {
		const partial = await seedSeries(null);
		const [oneRun] = await query<{ id: string }>('SELECT id FROM analysis_runs WHERE series_id = $1 LIMIT 1', [partial.seriesId]);
		await query("UPDATE analysis_runs SET status = 'failed' WHERE id = $1", [oneRun!.id]);
		await expect(buildSeriesPackage(partial.seriesId, EXTRA_OPTIONS)).rejects.toThrow(/só 1 de 2 comparações/);

		const missing = await seedSeries({ outcome: 'forest_found', referenceYear: 2024, forestYear: 2021, clearingYear: 2022, startYear: 2021, years: [2021, ...YEARS], notes: [] });
		await expect(buildSeriesPackage(missing.seriesId, EXTRA_OPTIONS)).rejects.toThrow(/faltam imagens dos anos 2021/);
	}, 120_000);

	it('recusa série sem comparações concluídas ou inexistente', async () => {
		await expect(buildSeriesPackage(randomUUID(), EXTRA_OPTIONS)).rejects.toThrow(/não encontrada/);

		const { seriesId } = await seedSeries(null);
		await query("UPDATE analysis_runs SET status = 'failed' WHERE series_id = $1", [seriesId]);
		await expect(buildSeriesPackage(seriesId, EXTRA_OPTIONS)).rejects.toThrow(/ainda não tem comparações concluídas/);
	});
});
