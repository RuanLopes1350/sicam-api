import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bboxOfPolygon, type CandidateScene, chipDir, loadChip, pickBestScene, sameChip, saveChip } from '../src/scripts/phase4/chipCache.js';
import type { ChipSpec } from '../src/scripts/phase4/labelTypes.js';

const scene = (acquiredAt: string, aoiCloudPct: number, aoiCoveragePct = 100): CandidateScene => ({
	provider: 'inpe_bdc',
	collection: 'S2_L2A-1',
	itemIds: [`item-${acquiredAt}`],
	acquiredAt,
	aoiCloudPct,
	aoiCoveragePct,
});

describe('escolha da cena de cada data', () => {
	it('prefere a mais limpa; no empate, a de data mais próxima do alvo', () => {
		const candidates = [scene('2021-08-01', 5), scene('2021-08-20', 2), scene('2021-08-10', 2)];

		expect(pickBestScene(candidates, '2021-08-12')!.acquiredAt).toBe('2021-08-10');
	});

	it('descarta cena com nuvem acima do limite ou que cobre pouco o recorte', () => {
		const candidates = [scene('2021-08-01', 25), scene('2021-08-02', 3, 80), scene('2021-08-03', 20)];

		expect(pickBestScene(candidates, '2021-08-01')!.acquiredAt).toBe('2021-08-03');
		expect(pickBestScene([scene('2021-08-01', 25)], '2021-08-01')).toBeNull();
		expect(pickBestScene([], '2021-08-01')).toBeNull();
	});
});

describe('bandas guardadas em disco', () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	const chip: ChipSpec = { id: 'pos-1', kind: 'positive', split: 'train', stratum: '6-10 ha', year: 2021, imageDate: '2021-08-17', center: [-60.1, -12.7], sideM: 600, utmSrid: 31980, labelId: 'x' };
	const bands = (offset: number) => ({
		red: Float32Array.from([0.1 + offset, 0.2, 0.3, 0.4]),
		nir: Float32Array.from([0.5, 0.6 + offset, 0.7, 0.8]),
		scl: Uint8Array.from([4, 4, 9, offset > 0 ? 5 : 4]),
	});

	it('grava e relê as seis bandas e a descrição das cenas, sem perder valores', async () => {
		const work = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(work);
		const meta = { chip, t0: scene('2020-08-01', 1), t1: scene('2021-08-20', 2), pixelCount: 4 };

		await saveChip(work, meta, bands(0), bands(0.5));
		const loaded = (await loadChip(work, 'pos-1'))!;

		expect(loaded.meta).toEqual(meta);
		expect([...loaded.t0.red]).toEqual([...bands(0).red]);
		expect([...loaded.t1.nir]).toEqual([...bands(0.5).nir]);
		expect([...loaded.t1.scl]).toEqual([4, 4, 9, 5]);
		// Guardado só com vermelho, infravermelho e SCL: sem azul nem verde
		expect(loaded.t0.blue).toBeUndefined();
		expect(loaded.t0.green).toBeUndefined();
		expect(loaded.t0.swir1).toBeUndefined();
	});

	it('guarda e relê também o SWIR (B11 e B12), quando existe', async () => {
		const work = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(work);
		const meta = { chip, t0: scene('2020-08-01', 1), t1: scene('2021-08-20', 2), pixelCount: 4 };
		const withSwir = (offset: number) => ({ ...bands(offset), swir1: Float32Array.from([0.2, 0.21, 0.22, 0.23]), swir2: Float32Array.from([0.1, 0.11, 0.12, 0.13]) });

		await saveChip(work, meta, withSwir(0), withSwir(0.5));
		const loaded = (await loadChip(work, 'pos-1'))!;

		expect([...loaded.t0.swir1!]).toEqual([...withSwir(0).swir1]);
		expect([...loaded.t1.swir2!]).toEqual([...withSwir(0).swir2]);
		expect(loaded.t0.blue).toBeUndefined();
	});

	it('guarda e relê também o azul e o verde, quando existem', async () => {
		const work = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(work);
		const meta = { chip, t0: scene('2020-08-01', 1), t1: scene('2021-08-20', 2), pixelCount: 4 };
		const colored = (offset: number) => ({ ...bands(offset), blue: Float32Array.from([0.01, 0.02, 0.03, 0.04]), green: Float32Array.from([0.11, 0.12, 0.13, 0.14]) });

		await saveChip(work, meta, colored(0), colored(0.5));
		const loaded = (await loadChip(work, 'pos-1'))!;

		expect([...loaded.t0.blue!]).toEqual([...colored(0).blue]);
		expect([...loaded.t1.green!]).toEqual([...colored(0).green]);
	});

	it('recorte que ainda não foi guardado devolve nulo, e a pasta é a esperada', async () => {
		const work = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(work);

		expect(await loadChip(work, 'nao-existe')).toBeNull();
		expect(chipDir(work, 'a')).toBe(path.join(work, 'cache', 'a'));
	});
});

describe('caixa do polígono', () => {
	it('devolve oeste, sul, leste e norte do anel externo', () => {
		expect(bboxOfPolygon({ coordinates: [[[-60.2, -12.8], [-60.1, -12.8], [-60.1, -12.7], [-60.2, -12.7], [-60.2, -12.8]]] })).toEqual([-60.2, -12.8, -60.1, -12.7]);
	});
});

describe('recorte guardado igual ao pedido', () => {
	const base: ChipSpec = { id: 'pos-1', kind: 'positive', split: 'train', stratum: '6-10 ha', year: 2021, imageDate: '2021-08-17', center: [-60.1, -12.7], sideM: 600, utmSrid: 31980, labelId: 'x' };

	it('só vale quando o id, o tamanho, a data e o centro batem', () => {
		expect(sameChip(base, { ...base })).toBe(true);
		expect(sameChip(base, { ...base, id: 'outro' })).toBe(false);
		expect(sameChip(base, { ...base, sideM: 800 })).toBe(false);
		expect(sameChip(base, { ...base, imageDate: '2022-08-17' })).toBe(false);
		expect(sameChip(base, { ...base, center: [-60.2, -12.7] })).toBe(false);
		expect(sameChip(base, { ...base, center: [-60.1, -12.8] })).toBe(false);
	});
});
