import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import { measureAnchor, rankAnchorScenes } from '../src/service/anchorService.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/index.js';
import type { LandsatScene } from '../src/utils/geo/landsatClient.js';
import { buildFakeBand, fakeFilesFetch } from './helpers/fakeRasterServer.js';
import { utmBox } from './helpers/fixtures.js';

// O DNS é trocado por uma resposta fixa: a barreira anti-SSRF roda de verdade, sem internet
vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '20.50.1.1', family: 4 }]) }));

const LOT = utmBox(812_000, 8_593_000, 812_600, 8_593_600);
const BLOB = 'https://landsateuwest.blob.core.windows.net/landsat-c2';
const UTM_SRID = 31980;
const DN = { forestRed: 8363, forestNir: 21818, soilRed: 14545, soilNir: 16364, visible: 10000, clearQa: 21824, cloudQa: 21832 };

function landsatFeature(id: string, datetime: string, cloud = 3) {
	return {
		id,
		properties: { datetime, platform: 'landsat-5', 'eo:cloud_cover': cloud, 'proj:epsg': UTM_SRID },
		assets: Object.fromEntries(
			[['red', 'red'], ['nir08', 'nir'], ['qa_pixel', 'qa'], ['green', 'green'], ['blue', 'blue']].map(([asset, file]) => [asset, { href: `${BLOB}/${file}.tif` }]),
		),
	};
}

function bands(qa: number) {
	const base = { originX: 811_600, originY: 8_594_200, pixelSizeM: 30, width: 60, height: 60, epsg: UTM_SRID };
	return {
		'red.tif': buildFakeBand({ ...base, value: (column) => (column < 20 ? DN.forestRed : DN.soilRed) }),
		'nir.tif': buildFakeBand({ ...base, value: (column) => (column < 20 ? DN.forestNir : DN.soilNir) }),
		'qa.tif': buildFakeBand({ ...base, value: () => qa }),
		'green.tif': buildFakeBand({ ...base, value: () => DN.visible }),
		'blue.tif': buildFakeBand({ ...base, value: () => DN.visible }),
	};
}

interface Internet {
	anchorScenes: unknown[];
	controlScenes: unknown[] | 'erro';
	qa?: number;
}

// Planetary Computer simulado: catálogo (busca e token) e os arquivos das bandas
function stubInternet({ anchorScenes, controlScenes, qa = DN.clearQa }: Internet) {
	const blob = fakeFilesFetch(bands(qa)).fetchFn!;
	vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith('/search')) {
			const datetime = String(JSON.parse(String(init!.body)).datetime);
			const isAnchorSearch = datetime.startsWith('2008');
			if (!isAnchorSearch && controlScenes === 'erro') return new Response('erro', { status: 500 });
			return Response.json({ features: isAnchorSearch ? anchorScenes : controlScenes });
		}
		if (url.pathname.includes('/sas/')) return Response.json({ token: 'sv=token', 'msft:expiry': new Date(Date.now() + 3_600_000).toISOString() });
		return blob(input, init);
	});
}

function measure(referenceDate: string | null) {
	const grid = createCanonicalGrid(LOT, UTM_SRID);
	// Hoje, a metade leste do lote está sem mata; a oeste continua com mata
	const referenceMask = buildCanonicalAoiMask(grid).map((inside, index) => (inside === 1 ? (index % grid.width < grid.width / 2 ? 2 : 1) : 0));
	return measureAnchor({
		aoiGeoJson: LOT,
		utmSrid: UTM_SRID,
		bbox: [-60.2, -12.8, -60.1, -12.7],
		anchorYear: 2008,
		referenceMask,
		referenceDate,
		algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD,
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('escolha das cenas de âncora', () => {
	const scene = (id: string, acquiredAt: string, sceneCloudPct: number) => ({ id, acquiredAt, sceneCloudPct }) as LandsatScene;

	it('ordena pela proximidade de 22/07 e descarta cenas muito nubladas', () => {
		const ranked = rankAnchorScenes(
			[scene('longe', '2008-06-02T00:00:00Z', 5), scene('perto-nublada', '2008-07-22T00:00:00Z', 90), scene('perto', '2008-07-20T00:00:00Z', 10), scene('perto-limpa', '2008-07-24T00:00:00Z', 2)],
			2008,
		);

		expect(ranked.map((item) => item.id)).toEqual(['perto-limpa', 'perto', 'longe']);
	});
});

describe('medição da âncora Landsat', () => {
	const anchorScene = landsatFeature('LT05_ANCORA', '2008-07-18T14:00:00Z');
	const controlScene = landsatFeature('LT05_CONTROLE', '2024-07-25T14:00:00Z');

	it('mede a âncora e a pareia com um Landsat perto da data de referência', async () => {
		stubInternet({ anchorScenes: [anchorScene], controlScenes: [controlScene] });

		const result = await measure('2024-07-20T00:00:00Z');

		expect(result).toMatchObject({ year: 2008, sceneId: 'LT05_ANCORA', sensor: 'landsat-5', acquiredAt: '2008-07-18', paired: true, controlSceneId: 'LT05_CONTROLE' });
		expect(result.validPct).toBe(100);
		expect(result.clearedNowHa).toBeGreaterThan(0);
		expect(result.rgbPng!.subarray(1, 4).toString()).toBe('PNG');
	});

	it('entre cenas do mesmo dia escolhe a menos nublada; sem bandas visíveis não há miniatura', async () => {
		const sameDayCloudier = landsatFeature('MAIS_NUBLADA', '2008-07-18T14:00:00Z', 30);
		const sameDayClear = landsatFeature('MAIS_LIMPA', '2008-07-18T14:00:00Z', 1);
		const withoutVisible = { ...sameDayClear, assets: { red: sameDayClear.assets.red, nir08: sameDayClear.assets.nir08, qa_pixel: sameDayClear.assets.qa_pixel } };
		stubInternet({ anchorScenes: [sameDayCloudier, withoutVisible], controlScenes: [] });

		const result = await measure(null);

		expect(result.sceneId).toBe('MAIS_LIMPA');
		expect(result.rgbPng).toBeUndefined();
	});

	it('sem data de referência, ou com o controle fora do ar, segue sem pareamento', async () => {
		stubInternet({ anchorScenes: [anchorScene], controlScenes: [controlScene] });
		expect((await measure(null)).paired).toBe(false);

		stubInternet({ anchorScenes: [anchorScene], controlScenes: 'erro' });
		const withoutControl = await measure('2024-07-20T00:00:00Z');
		expect(withoutControl).toMatchObject({ paired: false, controlSceneId: null });
	});

	it('controle sem cena utilizável também deixa a âncora sem pareamento', async () => {
		stubInternet({ anchorScenes: [anchorScene], controlScenes: [] });

		expect((await measure('2024-07-20T00:00:00Z')).paired).toBe(false);
	});

	it('falha com mensagem clara quando não há cena ou nenhuma serve', async () => {
		stubInternet({ anchorScenes: [], controlScenes: [] });
		await expect(measure(null)).rejects.toThrow(/Nenhuma cena Landsat em 2008/);

		stubInternet({ anchorScenes: [landsatFeature('NUBLADA', '2008-07-18T14:00:00Z', 95)], controlScenes: [] });
		await expect(measure(null)).rejects.toThrow(/ao menos 60%/);

		stubInternet({ anchorScenes: [anchorScene], controlScenes: [], qa: DN.cloudQa });
		await expect(measure(null)).rejects.toThrow(/ao menos 60%/);
	});
});
