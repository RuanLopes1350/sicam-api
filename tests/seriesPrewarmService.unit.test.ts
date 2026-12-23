import sharp from 'sharp';
import { env } from '../src/config/env.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { prefetchCbersImages } from '../src/service/seriesHighResImages.js';
import { prewarmSeriesHighResolution, scheduleSeriesPrewarm } from '../src/service/seriesPrewarmService.js';
import { computeSceneFrame } from '../src/service/seriesPackage/sceneImages.js';
import type { LoadedSeries } from '../src/service/seriesPackage/packageTypes.js';

// A leitura da série no banco é de mentira: o aquecimento de verdade só precisa falhar de forma controlada
vi.mock('../src/service/seriesPackage/loadSeriesData.js', () => ({ loadSeriesData: vi.fn(async () => { throw new Error('série não encontrada'); }) }));

// Lote pequeno em Vilhena (UTM 31980), com um raster de 10 m de lado 60 x 60 px
const AOI = {
	type: 'Polygon' as const,
	coordinates: [[[-60.122, -12.707], [-60.1206, -12.7057], [-60.1199, -12.7046], [-60.1188, -12.7053], [-60.122, -12.707]]],
};

async function fakeSeries(): Promise<LoadedSeries> {
	const raster = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#335533' } }).png().toBuffer();
	return {
		first: { aoiGeoJson: AOI, utmSrid: 31980, aoiBoundsUtm: [812190, 8592991, 812445, 8593176] },
		years: [2021, 2022],
		epochs: [
			{ year: 2021, acquiredAt: new Date('2021-08-29T00:00:00Z') },
			{ year: 2022, acquiredAt: null },
		],
		rasterByYear: new Map([[2021, raster], [2022, raster]]),
	} as unknown as LoadedSeries;
}

describe('aquecimento do cache das imagens de 2 m', () => {
	it('pede ao INPE a mesma moldura que o pacote pedirá, com a data da cena de cada ano', async () => {
		const data = await fakeSeries();
		const prefetch = vi.fn<typeof prefetchCbersImages>(async () => 2);

		const found = await prewarmSeriesHighResolution('s1', { loadData: vi.fn(async () => data), prefetch });

		expect(found).toBe(2);
		const call = prefetch.mock.calls[0]![0];
		expect(call.years).toEqual([2021, 2022]);
		expect(call.utmSrid).toBe(31980);
		// O lote vai junto, para o aquecimento baixar as mesmas cenas que o pacote vai escolher
		expect(call.aoiRings).toEqual(AOI.coordinates);
		// Ano com data de cena usa essa data; ano sem data cai no meio da estação seca
		expect(call.dateOfYear(2021)).toBe('2021-08-29');
		expect(call.dateOfYear(2022)).toBe('2022-07-15');
		// A moldura baixada cobre a das imagens avulsas
		const { frame } = await computeSceneFrame(data, { upscale: 4, focus: 'aoi' });
		expect(call.fetchBboxUtm[0]!).toBeLessThanOrEqual(frame.bboxUtm[0]);
		expect(call.fetchBboxUtm[3]!).toBeGreaterThanOrEqual(frame.bboxUtm[3]);
	});

	it('a moldura não muda com a ampliação: aquecer com 2x serve o pacote de 4x', async () => {
		const data = await fakeSeries();

		const two = await computeSceneFrame(data, { upscale: 2, focus: 'aoi' });
		const four = await computeSceneFrame(data, { upscale: 4, focus: 'aoi' });

		expect(four.frame.bboxUtm).toEqual(two.frame.bboxUtm);
	});
});

describe('fila do aquecimento', () => {
	beforeEach(() => vi.clearAllMocks());

	it('não faz nada quando está desligado', async () => {
		const run = vi.fn(async () => 1);

		await scheduleSeriesPrewarm('desligada', { enabled: false, run });

		expect(run).not.toHaveBeenCalled();
	});

	it('roda um de cada vez, na ordem, e não repete a mesma série enquanto ela espera', async () => {
		const order: string[] = [];
		let release!: () => void;
		const firstRuns = new Promise<void>((resolve) => { release = resolve; });
		const run = vi.fn(async (id: string) => {
			order.push(`inicio ${id}`);
			if (id === 'a') await firstRuns;
			order.push(`fim ${id}`);
			return 1;
		});

		const a = scheduleSeriesPrewarm('a', { enabled: true, run });
		const repeated = scheduleSeriesPrewarm('a', { enabled: true, run });
		const b = scheduleSeriesPrewarm('b', { enabled: true, run });
		await Promise.resolve();
		expect(order).toEqual(['inicio a']);

		release();
		await Promise.all([a, repeated, b]);

		expect(order).toEqual(['inicio a', 'fim a', 'inicio b', 'fim b']);
		expect(run).toHaveBeenCalledTimes(2);
	});

	it('erro no aquecimento não chega a quem agendou e libera a série para tentar de novo', async () => {
		const run = vi.fn().mockRejectedValueOnce(new Error('INPE fora do ar')).mockResolvedValueOnce(3);

		await expect(scheduleSeriesPrewarm('falha', { enabled: true, run })).resolves.toBeUndefined();
		await scheduleSeriesPrewarm('falha', { enabled: true, run });

		expect(run).toHaveBeenCalledTimes(2);
	});

	it('por padrão só agenda fora dos testes e com a imagem de 2 m ligada', async () => {
		const settable = env as { NODE_ENV: string; ENABLE_CBERS_IMAGERY: boolean };
		const original = { ...settable };
		const run = vi.fn(async () => 1);
		try {
			settable.NODE_ENV = 'production';
			settable.ENABLE_CBERS_IMAGERY = false;
			await scheduleSeriesPrewarm('imagem-desligada', { run });
			expect(run).not.toHaveBeenCalled();

			settable.ENABLE_CBERS_IMAGERY = true;
			await scheduleSeriesPrewarm('producao', { run });
			expect(run).toHaveBeenCalledWith('producao');
		} finally {
			Object.assign(settable, original);
		}
	});

	it('nos testes, sem opções, não agenda nada', async () => {
		// O ambiente do vitest é "test": o padrão é não agendar
		const run = vi.fn(async () => 1);
		await scheduleSeriesPrewarm('padrao', { run });
		expect(run).not.toHaveBeenCalled();
	});

	it('sem a função de execução, usa o aquecimento de verdade (que falha ao carregar a série e só registra)', async () => {
		await expect(scheduleSeriesPrewarm('sem-serie', { enabled: true })).resolves.toBeUndefined();
	});
});
