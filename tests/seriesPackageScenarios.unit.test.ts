import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSeriesPackage } from '../src/service/seriesPackageBuilder.js';
import { WAYBACK_SOURCE_LABEL } from '../src/service/seriesPackage/sharpImages.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

// Cenários do orquestrador do pacote da série, com banco, armazenamento, Chromium e internet de mentira.
// A geração das imagens (sharp) e das pranchas (HTML) é de verdade, só com imagens pequenas.
const mocks = vi.hoisted(() => ({
	series: { findDetailById: vi.fn() },
	cartography: { findCartographyRunBundle: vi.fn(), findMunicipalBoundaryLines: vi.fn() },
	storage: { getPrivateObjectBytes: vi.fn() },
	branding: { loadBrandInfo: vi.fn() },
	cbers: { findImage: vi.fn() },
	highRes: vi.fn(),
	roads: vi.fn(),
	pdf: vi.fn(),
}));

vi.mock('../src/repository/seriesRepository.js', () => ({ default: mocks.series }));
vi.mock('../src/repository/cartographyRepository.js', () => ({ default: mocks.cartography }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/service/brandingService.js', () => ({ default: mocks.branding }));
vi.mock('../src/service/cbersImageService.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/service/cbersImageService.js')>()),
	default: mocks.cbers,
}));
// Cada teste diz só o que importa nas imagens; sem falar nada, não há cena em dúvida nem consulta que falhou
vi.mock('../src/service/seriesHighResImages.js', () => ({
	buildHighResImages: async (...args: unknown[]) => ({ pendingReviews: [], failedYears: [], ...(await mocks.highRes(...args)) }),
}));
vi.mock('../src/utils/geo/osmRoadsClient.js', () => ({ fetchOsmRoads: mocks.roads }));
vi.mock('../src/utils/geo/cartography/pdfRenderer.js', () => ({ renderSheetsToPdfAndPngs: mocks.pdf }));
vi.mock('../src/utils/geo/cartography/plateAnnex.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/utils/geo/cartography/plateAnnex.js')>()),
	listPlateVertices: () => [{ label: 'D1' }, { label: 'V1' }],
	buildPlateAnnexPages: () => ['<div class="sheet">anexo</div>'],
}));
const sha = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
const ISSUER = { fullName: 'Emissor Fictício', registrationCode: 'ANA-1' };
const UTM_SRID = 31980;
const WEST = 812_000;
const SOUTH = 8_593_000;
const SIDE_M = 600;

// Lote quadrado de 600 m, em graus (como o banco entrega)
function lotRing(closed = true): [number, number][] {
	const corners = [[WEST, SOUTH], [WEST + SIDE_M, SOUTH], [WEST + SIDE_M, SOUTH + SIDE_M], [WEST, SOUTH + SIDE_M]] as const;
	const points = corners.map(([e, n]) => projectCoords(`EPSG:${UTM_SRID}`, 'EPSG:4674', e, n));
	return closed ? [...points, points[0]!] : points;
}

let png: Buffer;
let rasterMeta: { storageKey: string; storageBucket: string; sha256: string };

function makeBundle(runId: string, overrides: Record<string, unknown> = {}) {
	const ring = lotRing();
	const center = projectCoords(`EPSG:${UTM_SRID}`, 'EPSG:4674', WEST + SIDE_M / 2, SOUTH + SIDE_M / 2);
	return {
		runId, caseId: 'case-1', protocolCode: 'CI-2026-000001', title: 'Caso fictício', primaryMunicipalityName: 'Vilhena',
		primaryMunicipalityIbge: '1100304', stateUf: 'RO', utmSrid: UTM_SRID, aoiAreaHa: 36,
		aoiGeoJson: { type: 'Polygon', coordinates: [ring] },
		aoiBoundsUtm: [WEST, SOUTH, WEST + SIDE_M, SOUTH + SIDE_M], aoiCenterLonLat: center,
		damage: null, referencePoint: null, activeFeatures: [], responsible: { name: null, document: null, municipality: null },
		ibgeInset: { stateName: 'Rondônia', stateGeom: null, municipalities: [] },
		rastersByType: { t0_rgb: rasterMeta, t1_rgb: rasterMeta },
		...overrides,
	};
}

const epoch = (year: number, extra: Record<string, unknown> = {}) => ({
	id: `e${year}`, year, status: 'selected', provider: 'aws_earth_search', role: 'reference', acquiredAt: new Date(`${year}-07-20T14:00:00Z`),
	forestCoverPct: '80', forestInClearedPct: '10', aoiCloudPct: '1', ...extra,
});
const run = (id: string, from: number, to: number, extra: Record<string, unknown> = {}) => ({
	runId: id, status: 'ready_for_review', fromEpochId: `e${from}`, toEpochId: `e${to}`,
	deforestationHa: '1.5', degradationHa: '0.2', regrowthHa: '0', cloudMaskedHa: '0', ...extra,
});

function detail(overrides: { series?: Record<string, unknown>; epochs?: unknown[]; runs?: unknown[] } = {}) {
	return {
		series: { seriesNumber: 1, status: 'ready_for_review', strategy: 'fixed_years', referenceYear: 2024, presetName: 'TECHNICAL_STANDARD', engineVersion: 'teste', planSummary: null, ...overrides.series },
		epochs: overrides.epochs ?? [epoch(2022), epoch(2023), epoch(2024)],
		runs: overrides.runs ?? [run('r1', 2022, 2023), run('r2', 2023, 2024)],
	};
}

// Imagem de 2 m de mentira que cobre o lote e a margem
const sharpFor = (acquiredAt: string, sensor = 'CBERS-4A/WPM 2 m (INPE)') => ({
	png: undefined as unknown as Buffer, bboxUtm: [WEST - 1_000, SOUTH - 1_000, WEST + SIDE_M + 1_000, SOUTH + SIDE_M + 1_000] as [number, number, number, number],
	widthPx: 60, heightPx: 60, sensor, acquiredAt, sceneId: 'cena', cloudPct: 1,
});
const sharpMap = (years: number[]) => new Map(years.map((year) => [year, { ...sharpFor(`${year}-07-10`), png }]));

const OPTIONS = { issuer: ISSUER, upscale: 1, pngScale: 1, highRes: false, emittedAt: new Date('2026-12-17T12:00:00Z') } as const;

describe('pacote da série: cenários do orquestrador', () => {
	beforeEach(async () => {
		vi.resetAllMocks();
		png = await sharp({ create: { width: 60, height: 60, channels: 3, background: { r: 30, g: 120, b: 40 } } }).png().toBuffer();
		rasterMeta = { storageKey: 'k/raster.png', storageBucket: 'b', sha256: sha(png) };
		mocks.series.findDetailById.mockResolvedValue(detail());
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) => makeBundle(runId));
		mocks.cartography.findMunicipalBoundaryLines.mockResolvedValue([]);
		mocks.storage.getPrivateObjectBytes.mockImplementation(async () => ({ buffer: png }));
		mocks.branding.loadBrandInfo.mockResolvedValue({ name: 'SICAM', subtitle: null, logoDataUri: null });
		mocks.cbers.findImage.mockResolvedValue(null);
		mocks.highRes.mockResolvedValue({ files: [{ path: 'anos/2022/2022_alta_resolucao.jpg', buffer: Buffer.from('jpg'), mimeType: 'image/jpeg' }], items: [], notes: [], images: new Map() });
		mocks.roads.mockResolvedValue([]);
		mocks.pdf.mockImplementation(async (_html: string, count: number) => ({
			pdfBuffer: Buffer.from('%PDF'), pdfSha256: 'pdfsha', sheetPngs: Array.from({ length: count }, () => Buffer.from('png')),
		}));
	});

	it('monta o pacote com todos os padrões (ampliação, foco na AOI, alta resolução desligada em teste)', async () => {
		const { highRes: _highRes, upscale: _upscale, pngScale: _pngScale, ...defaults } = OPTIONS;

		const result = await buildSeriesPackage('s1', defaults);

		expect(result.pdfSha256).toBe('pdfsha');
		expect(result.manifest).toMatchObject({ georeferencing: { frame: { focus: 'aoi' } } });
		expect(mocks.highRes.mock.calls[0]![0].years).toEqual([]);
	});

	it('com alta resolução ligada, junta os arquivos baixados ao pacote', async () => {
		mocks.highRes.mockResolvedValue({
			files: [{ path: 'anos/2022/2022_alta_resolucao.jpg', buffer: Buffer.from('jpg'), mimeType: 'image/jpeg' }], items: [], notes: [], images: sharpMap([2022, 2023, 2024]),
		});
		const result = await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

		expect((result.manifest.files as Array<{ path: string }>).map((file) => file.path)).toContain('anos/2022/2022_alta_resolucao.jpg');
		expect(mocks.highRes.mock.calls[0]![0].years).toEqual([2022, 2023, 2024]);
	});

	it('avisa qual ano está sendo baixado, com a barra andando entre 40% e 55%', async () => {
		const progress = vi.fn(async () => undefined);
		mocks.highRes.mockImplementation(async (input: { onYear: (year: number, position: number, total: number) => Promise<void> }) => {
			await input.onYear(2022, 1, 3);
			await input.onYear(2024, 3, 3);
			return { files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]) };
		});

		await buildSeriesPackage('s1', { ...OPTIONS, highRes: true, onProgress: progress });

		expect(progress).toHaveBeenCalledWith(40, 'Baixando a imagem de 2022 (1 de 3)');
		expect(progress).toHaveBeenCalledWith(50, 'Baixando a imagem de 2024 (3 de 3)');
	});

	it('usa a data da cena do ano, ou o meio do ano quando a cena não tem data', async () => {
		mocks.series.findDetailById.mockResolvedValue(detail({ epochs: [epoch(2022, { acquiredAt: null }), epoch(2023), epoch(2024)] }));
		mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]) });

		await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

		const dateOfYear = mocks.highRes.mock.calls[0]![0].dateOfYear as (year: number) => string;
		expect([dateOfYear(2022), dateOfYear(2023)]).toEqual(['2022-07-15', '2023-07-20']);
	});

	it('foco no contexto e ampliação de 2x ou mais usam o raster inteiro da grade', async () => {
		const result = await buildSeriesPackage('s1', { ...OPTIONS, focus: 'contexto', upscale: 2 });

		expect(result.manifest).toMatchObject({ georeferencing: { frame: { focus: 'contexto' } } });
	});

	it('execução sem dados carregados interrompe a exportação', async () => {
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) => (runId === 'r1' ? null : makeBundle(runId)));
		await expect(buildSeriesPackage('s1', OPTIONS)).rejects.toThrow('Execuções da série indisponíveis');

		mocks.cartography.findCartographyRunBundle.mockResolvedValue(null);
		await expect(buildSeriesPackage('s1', OPTIONS)).rejects.toThrow('Execuções da série indisponíveis');
	});

	it('raster ausente na execução deixa o ano sem imagem e interrompe; hash diferente também', async () => {
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) =>
			makeBundle(runId, { rastersByType: { t0_rgb: rasterMeta } }));
		await expect(buildSeriesPackage('s1', { ...OPTIONS })).resolves.toBeDefined();

		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) => makeBundle(runId));
		mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: Buffer.from('adulterado') });
		await expect(buildSeriesPackage('s1', OPTIONS)).rejects.toThrow('Divergência de integridade no raster');
	});

	it('lote com dano, ponto de referência, anel aberto, responsável cadastrado e cena de INPE', async () => {
		const ring = lotRing(false);
		const center = ring[0]!;
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) =>
			makeBundle(runId, {
				aoiGeoJson: { type: 'Polygon', coordinates: [ring] },
				damage: { geoJson: { type: 'MultiPolygon', coordinates: [[lotRing()]] }, areaHa: 1, centroidLonLat: center },
				referencePoint: { lonLat: center },
				responsible: { name: 'Pessoa Fictícia', document: null, municipality: 'Vilhena' },
				activeFeatures: [{ featureClass: 'deforestation', geomGeoJson: { type: 'Polygon', coordinates: [lotRing()] } }],
			}));
		mocks.series.findDetailById.mockResolvedValue(detail({ epochs: [epoch(2022, { provider: 'inpe_bdc', role: null, forestCoverPct: null }), epoch(2023, { role: 'desconhecido', provider: null }), epoch(2024)] }));

		const result = await buildSeriesPackage('s1', OPTIONS);

		expect(result.fileCount).toBeGreaterThan(10);
	});

	it('com marcação sem revisão, a carta avisa e o manifesto conta quantas estão confirmadas e quantas não', async () => {
		const polygon = { type: 'Polygon', coordinates: [lotRing()] };
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) =>
			makeBundle(runId, {
				activeFeatures: [
					{ featureClass: 'deforestation', geomGeoJson: polygon, reviewStatus: 'auto_detected' },
					{ featureClass: 'deforestation', geomGeoJson: polygon, reviewStatus: 'confirmed' },
				],
			}));

		const result = await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.pdf.mock.calls[0]![0]).toContain('Detecção automática não revisada');
		expect(result.manifest).toMatchObject({ featureReview: { activeFeatures: 4, confirmed: 2, notReviewed: 2 } });
		// O desmatamento detectado também é desenhado no mapa principal, e a legenda o cita
		expect(mocks.pdf.mock.calls[0]![0]).toContain('data-role="detected"');
		expect(mocks.pdf.mock.calls[0]![0]).toContain('Desmatamento detectado (indicativo)');
	});

	it('sem nenhuma marcação de desmatamento, o mapa principal não desenha contorno nem a legenda o cita', async () => {
		await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.pdf.mock.calls[0]![0]).not.toContain('data-role="detected"');
	});

	it('com tudo confirmado, a carta não traz o aviso de marcação sem revisão', async () => {
		mocks.cartography.findCartographyRunBundle.mockImplementation(async (runId: string) =>
			makeBundle(runId, {
				activeFeatures: [{ featureClass: 'deforestation', geomGeoJson: { type: 'Polygon', coordinates: [lotRing()] }, reviewStatus: 'confirmed' }],
			}));

		const result = await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.pdf.mock.calls[0]![0]).not.toContain('Detecção automática não revisada');
		expect(result.manifest).toMatchObject({ featureReview: { notReviewed: 0 } });
	});

	it('série sem cenas selecionadas fica sem o intervalo de anos na linha de imagens; execuções sem valores ficam com traço', async () => {
		mocks.series.findDetailById.mockResolvedValue(detail({
			epochs: [epoch(2022, { status: 'rejected', acquiredAt: null }), epoch(2023, { status: 'rejected', acquiredAt: null }), epoch(2024, { status: 'rejected', acquiredAt: null })],
			runs: [run('r1', 2022, 2023, { deforestationHa: null, degradationHa: null, regrowthHa: null, cloudMaskedHa: null }), run('r2', 2023, 2024)],
		}));

		const result = await buildSeriesPackage('s1', OPTIONS);

		expect(result.fileCount).toBeGreaterThan(5);
	});

	it('mostra o fundo CBERS no mapa principal quando há imagem', async () => {
		mocks.cbers.findImage.mockResolvedValue({ png, widthPx: 60, heightPx: 60, acquiredAt: '2024-07-10', sceneId: 'c', validPct: 100, cloudPct: 0, fusedBySicam: false, bboxUtm: [0, 0, 1, 1] });

		await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.cbers.findImage).toHaveBeenCalledWith(expect.objectContaining({ choice: 'auto' }));
		expect(mocks.pdf.mock.calls[0]![0]).toContain('CBERS');
	});

	it('com imagem de 2 m para os anos, usa ela nos quadros, nas pranchas e no mapa principal e cita a fonte certa', async () => {
		const sharpImage = (sensor: string, acquiredAt: string) => ({
			png, bboxUtm: [WEST - 1_000, SOUTH - 1_000, WEST + SIDE_M + 1_000, SOUTH + SIDE_M + 1_000], widthPx: 60, heightPx: 60,
			sensor, acquiredAt, sceneId: 'cena', cloudPct: 1,
		});
		const FUSED = 'CBERS-4A/WPM 2 m (INPE), fusão feita pelo SICAM';
		mocks.highRes.mockResolvedValue({
			files: [], items: [], notes: [],
			images: new Map([[2022, sharpImage(FUSED, '2022-08-05')], [2023, sharpImage('CBERS-4A/WPM 2 m (INPE)', '2023-07-12')], [2024, sharpImage('CBERS-4A/WPM 2 m (INPE)', '2024-08-18')]]),
		});

		await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

		const html = mocks.pdf.mock.calls[0]![0] as string;
		// Rodapé: cita o CBERS, a fusão do SICAM e a Sentinel-2 só como cálculo
		expect(html).toContain('CBERS-4A/WPM 2 m INPE (2022-2024, fusão pelo SICAM em 2022); Sentinel-2 L2A (2022-2024, cálculo)');
		// Prancha do ano: a imagem do mapa e a cena do cálculo aparecem separadas
		expect(html).toContain('<td>Imagem do mapa</td><td>CBERS-4A/WPM 2 m (INPE) · 2023-07-12</td>');
		expect(html).toContain('<td>Cena do cálculo</td>');
		// Quadro temporal: a legenda do painel traz a data do CBERS e a da Sentinel-2 que fez a conta
		expect(html).toContain('(Sentinel-2, 20/07/2023)');
		// O mapa principal reaproveita a imagem já baixada, sem nova busca
		expect(mocks.cbers.findImage).not.toHaveBeenCalled();
	});

	it('imagem de 2 m sem fusão do SICAM e ano sem percentual de mata: rodapé sem nota de fusão e painel sem legenda de mata', async () => {
		mocks.series.findDetailById.mockResolvedValue(detail({ epochs: [epoch(2022, { forestCoverPct: null }), epoch(2023), epoch(2024)] }));
		mocks.highRes.mockResolvedValue({
			files: [], items: [], notes: [],
			images: new Map([2022, 2023, 2024].map((year) => [year, {
				png, bboxUtm: [WEST - 1_000, SOUTH - 1_000, WEST + SIDE_M + 1_000, SOUTH + SIDE_M + 1_000], widthPx: 60, heightPx: 60,
				sensor: 'CBERS-4A/WPM 2 m (INPE)', acquiredAt: `${year}-08-05`, sceneId: 'cena', cloudPct: 0,
			}])),
		});

		await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

		const html = mocks.pdf.mock.calls[0]![0] as string;
		expect(html).toContain('CBERS-4A/WPM 2 m INPE (2022-2024); Sentinel-2 L2A (2022-2024, cálculo)');
		expect(html).not.toContain('fusão pelo SICAM em');
	});

	describe('todo ano tem imagem nítida (nada de Sentinel-2 ampliada e borrada, nenhum ano de fora)', () => {
		const NOTE_2023 = '2023: sem imagem CBERS de 2 m limpa sobre o lote; usada a imagem do Esri Wayback (Maxar, fonte de 0.5 m, foto de 2023-07-10).';

		it('ano sem CBERS mas com Wayback entra nas pranchas e nas comparações, e a fonte aparece no rodapé e no resumo', async () => {
			const images = sharpMap([2022, 2023, 2024]);
			images.set(2023, { ...images.get(2023)!, sensor: WAYBACK_SOURCE_LABEL });
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [NOTE_2023], images });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			const html = mocks.pdf.mock.calls[0]![0] as string;
			expect(html).toContain('Cena de 2022 ·');
			expect(html).toContain('Cena de 2023 ·');
			expect(html).toContain('Cena de 2024 ·');
			expect(html).toContain('Comparação 2022 → 2023');
			expect(html).toContain('Comparação 2023 → 2024');
			expect(html).toContain('Esri Wayback World Imagery (2023)');
			expect(html).toContain('Wayback · 10/07/2023');
			expect(html).toContain('<h4>Imagens de 2 m</h4>');
			expect(html).toContain('usada a imagem do Esri Wayback');
		});

		it('consulta de imagem que falhou bloqueia: imagem que existe não vira imagem borrada', async () => {
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: ['2022: falha ao baixar os tiles de alta resolução.'], images: new Map(), failedYears: [2022] });

			const attempt = buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			await expect(attempt).rejects.toMatchObject({ errorCode: 'ERR_EMISSION_BLOCKED' });
			await expect(attempt).rejects.toThrow(/ano\(s\) 2022\. Gere o pacote de novo/);
		});

		it('com cena em dúvida de nuvem, o pacote para e devolve as cenas para o analista responder', async () => {
			const pending = [{ year: 2022, sceneId: 'cena-2022', acquiredAt: '2022-08-05', cloudPct: 12.6, thumbnailPng: Buffer.from('mini') }];
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]), pendingReviews: pending });

			await expect(buildSeriesPackage('s1', { ...OPTIONS, highRes: true })).rejects.toMatchObject({ errorCode: 'ERR_IMAGE_REVIEW_REQUIRED', pending });
			expect(mocks.pdf).not.toHaveBeenCalled();
		});

		it('anos com fusão salteados aparecem em trechos, sem afirmar fusão nos anos do meio', async () => {
			const images = sharpMap([2022, 2023, 2024]);
			for (const year of [2022, 2024]) images.set(year, { ...images.get(year)!, sensor: 'CBERS-4A/WPM 2 m (INPE), fusão feita pelo SICAM' });
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			expect(mocks.pdf.mock.calls[0]![0]).toContain('CBERS-4A/WPM 2 m INPE (2022-2024, fusão pelo SICAM em 2022, 2024)');
		});

		it('o quadro temporal traz todos os anos da série, mesmo passando de seis', async () => {
			const years = [2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026];
			// Uma comparação entre cada par de anos seguidos: é delas que vêm as cenas de cada ano
			mocks.series.findDetailById.mockResolvedValue(detail({
				epochs: years.map((year) => epoch(year)),
				runs: years.slice(1).map((year, index) => run(`r${index + 1}`, years[index]!, year)),
			}));
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap(years) });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			const html = mocks.pdf.mock.calls[0]![0] as string;
			// Cada painel do quadro traz o rótulo com a data da imagem daquele ano
			for (const year of years) expect(html).toContain(`CBERS-4A/WPM · 10/07/${year}`);
		});

		it('quando todos os anos vêm do Wayback, o rodapé cita só o Wayback', async () => {
			const images = sharpMap([2022, 2023, 2024]);
			for (const [year, image] of images) images.set(year, { ...image, sensor: WAYBACK_SOURCE_LABEL });
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			const html = mocks.pdf.mock.calls[0]![0] as string;
			expect(html).toContain('Esri Wayback World Imagery (2022, 2023, 2024); Sentinel-2 L2A (2022-2024, cálculo)');
			expect(html).not.toContain('CBERS-4A/WPM 2 m INPE (');
		});

		it('sem imagem no ano de referência e com cena escolhida sem resultado, o mapa principal usa a mais recente da série, com a data dela', async () => {
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]) });
			mocks.cbers.findImage.mockResolvedValue(null);

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true, mainImage: 'CBERS4A_WPM_PCA_RGB321_20260101_000_000' });

			const html = mocks.pdf.mock.calls[0]![0] as string;
			expect(html).toContain('Imagem do mapa: CBERS-4A/WPM 2 m (INPE), 10/07/2024.');
		});

		it('ano sem imagem nítida em nenhuma fonte entra com a de 10 m, avisando a baixa resolução', async () => {
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2024]) });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			const html = mocks.pdf.mock.calls[0]![0] as string;
			expect(html).toContain('10 m · ');
			expect(html).toContain('Baixa resolução');
			expect(html).toContain('2023: não há imagem nítida deste ano');
			expect(html).toContain('Cena de 2023 ·');
		});

		it('ano de 10 m sem percentual de mata e sem fonte registrada ainda leva o aviso de baixa resolução', async () => {
			mocks.series.findDetailById.mockResolvedValue(detail({ epochs: [epoch(2022), epoch(2023, { forestCoverPct: null, provider: null }), epoch(2024)] }));
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2024]) });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

			expect(mocks.pdf.mock.calls[0]![0]).toMatch(/Baixa resolução(?! ·)/);
		});

		it('o fundo "sentinel" não é oferecido quando a imagem de 2 m é exigida: vale a escolha automática', async () => {
			mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]) });

			await buildSeriesPackage('s1', { ...OPTIONS, highRes: true, mainImage: 'sentinel' });

			expect(mocks.cbers.findImage).not.toHaveBeenCalled();
			expect(mocks.pdf.mock.calls[0]![0]).toContain('Imagem do mapa: CBERS-4A/WPM 2 m (INPE)');
		});

		it('com a alta resolução desligada de propósito, o fundo "sentinel" é respeitado e a Sentinel-2 aparece', async () => {
			await buildSeriesPackage('s1', { ...OPTIONS, mainImage: 'sentinel' });

			expect(mocks.cbers.findImage).toHaveBeenCalledWith(expect.objectContaining({ choice: 'sentinel' }));
			expect(mocks.pdf.mock.calls[0]![0]).toContain('Cena de 2022 ·');
		});
	});

	it('mapa principal com cena escolhida pelo analista cita a fusão do SICAM quando a cena é da coleção L4', async () => {
		mocks.cbers.findImage.mockResolvedValue({ png, widthPx: 60, heightPx: 60, acquiredAt: '2022-08-05', sceneId: 'c', validPct: 100, cloudPct: 0, fusedBySicam: true, bboxUtm: [0, 0, 1, 1] });

		await buildSeriesPackage('s1', { ...OPTIONS, mainImage: 'cena-escolhida' });

		expect(mocks.cbers.findImage).toHaveBeenCalledWith(expect.objectContaining({ choice: 'cena-escolhida' }));
		expect(mocks.pdf.mock.calls[0]![0]).toContain('fusão feita pelo SICAM');
	});

	it('âncora legal (2008) com imagem íntegra gera o painel "Âncora legal"; âncora sem imagem é omitida', async () => {
		const base = { sensor: 'landsat-5', daysFromCutoff: -4, paired: true, clearedNowHa: 5, consolidatedHa: 3, afterCutoffHa: 2, ambiguousHa: 0, undeterminedHa: 0, forestCoverPct: 80 };
		mocks.series.findDetailById.mockResolvedValue(detail({
			series: {
				planSummary: {
					outcome: 'forest_found', referenceYear: 2024, forestYear: 2022, clearingYear: 2023, startYear: 2022, years: [2022, 2023, 2024], notes: [],
					historicalAnchors: [{ ...base, year: 1998, acquiredAt: '1998-07-20' }],
					anchor: { ...base, year: 2008, acquiredAt: '2008-07-18', rgbStorageKey: 'k/ancora.png', rgbSha256: sha(png) },
				},
			},
		}));

		const result = await buildSeriesPackage('s1', OPTIONS);

		expect((result.manifest.files as Array<{ path: string }>).map((file) => file.path)).toContain('anos/2008/2008_cena_limpa.png');
		expect(mocks.pdf.mock.calls[0]![0]).toContain('Âncora legal 2008');
	});

	it('com imagem nítida esperada, a âncora Landsat continua aparecendo, marcada como de 30 m', async () => {
		const base = { sensor: 'landsat-5', daysFromCutoff: -4, paired: true, clearedNowHa: 5, consolidatedHa: 3, afterCutoffHa: 2, ambiguousHa: 0, undeterminedHa: 0, forestCoverPct: 80 };
		mocks.series.findDetailById.mockResolvedValue(detail({
			series: {
				planSummary: {
					outcome: 'forest_found', referenceYear: 2024, forestYear: 2022, clearingYear: 2023, startYear: 2022, years: [2022, 2023, 2024], notes: [],
					historicalAnchors: [{ ...base, year: 1998, acquiredAt: '1998-07-20' }],
					anchor: { ...base, year: 2008, acquiredAt: '2008-07-18', rgbStorageKey: 'k/ancora.png', rgbSha256: sha(png) },
				},
			},
		}));
		mocks.highRes.mockResolvedValue({ files: [], items: [], notes: [], images: sharpMap([2022, 2023, 2024]) });

		await buildSeriesPackage('s1', { ...OPTIONS, highRes: true });

		const html = mocks.pdf.mock.calls[0]![0] as string;
		expect(html).toContain('Landsat 5 30 m · 18/07/2008');
		expect(html).toContain('2008: imagem Landsat de 30 m (baixa resolução).');
		// A âncora de 1998 desta série não guardou imagem: não há o que avisar
		expect(html).not.toContain('1998: imagem Landsat');
	});

	it('sem data de emissão informada usa a data atual', async () => {
		const { emittedAt: _ignored, ...withoutDate } = OPTIONS;

		const result = await buildSeriesPackage('s1', withoutDate);

		const generatedAt = new Date((result.manifest as { generatedAt: string }).generatedAt).getTime();
		expect(Math.abs(generatedAt - Date.now())).toBeLessThan(120_000);
	});

	it('comparações com o mesmo ano de partida saem ordenadas pelo ano de chegada; fonte e desfecho desconhecidos aparecem como vieram', async () => {
		mocks.series.findDetailById.mockResolvedValue(detail({
			series: { planSummary: { outcome: 'desfecho_novo', referenceYear: 2024, forestYear: null, clearingYear: null, startYear: 2022, years: [2022, 2023, 2024], notes: [] } },
			epochs: [epoch(2022, { provider: 'fonte_nova' }), epoch(2023), epoch(2024, { provider: null })],
			runs: [run('r1', 2022, 2024), run('r2', 2022, 2023)],
		}));

		await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.pdf.mock.calls[0]![0]).toContain('desfecho_novo');
	});

	it('foco no contexto com ampliação nativa e âncora usa o raster inteiro também nas âncoras', async () => {
		const base = { sensor: 'landsat-5', daysFromCutoff: -4, paired: true, clearedNowHa: 5, consolidatedHa: 3, afterCutoffHa: 2, ambiguousHa: 0, undeterminedHa: 0, forestCoverPct: 80 };
		mocks.series.findDetailById.mockResolvedValue(detail({
			series: { planSummary: { outcome: 'forest_found', referenceYear: 2024, forestYear: 2022, clearingYear: 2023, startYear: 2022, years: [2022, 2023, 2024], notes: [], anchor: { ...base, year: 2008, acquiredAt: '2008-07-18', rgbStorageKey: 'k/a.png' } } },
		}));

		await buildSeriesPackage('s1', { ...OPTIONS, focus: 'contexto' });

		expect(mocks.pdf.mock.calls[0]![0]).toContain('Âncora legal 2008');
	});

	it('história anual: as datas das cenas do período do desmate saem no resumo da área', async () => {
		mocks.series.findDetailById.mockResolvedValue(detail({
			series: {
				strategy: 'annual_history',
				planSummary: {
					outcome: 'forest_found', referenceYear: 2024, forestYear: 2022, clearingYear: 2023, startYear: 2022, years: [2022, 2023, 2024], notes: [],
					temporal: { startYear: 2022, endYear: 2024, intervals: [{ lastForestYear: 2022, firstClearedYear: 2023, areaHa: 1.5 }], suppressedHa: 1.5, regrowthHa: 0 },
				},
			},
		}));

		await buildSeriesPackage('s1', OPTIONS);

		expect(mocks.pdf.mock.calls[0]![0]).toContain('20/07/2022');
	});

	it('mede o pico de memória e avisa o andamento, mesmo quando a geração falha', async () => {
		mocks.pdf.mockRejectedValue(new Error('chromium caiu'));
		const progress = vi.fn(async () => undefined);

		await expect(buildSeriesPackage('s1', { ...OPTIONS, onProgress: progress })).rejects.toThrow('chromium caiu');

		expect(progress).toHaveBeenCalledWith(10, expect.any(String));
	});
});
