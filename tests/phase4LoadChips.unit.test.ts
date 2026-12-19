import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveChip } from '../src/scripts/phase4/chipCache.js';
import { chipPolygon4674 } from '../src/scripts/phase4/chips.js';
import type { ChipSpec, LabelPolygon } from '../src/scripts/phase4/labelTypes.js';
import { excludedByReview, loadReferences, loadSample, STABLE_FOREST_MIN_NDVI } from '../src/scripts/phase4/loadChips.js';
import { writeJson } from '../src/scripts/phase4/workDir.js';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

const grid = createCanonicalGrid(chipPolygon4674([-60.1, -12.7], 600, 31980) as never, 31980);
const spec = (id: string, kind: 'positive' | 'negative', split: 'train' | 'test', labelId: string | null): ChipSpec => ({
	id, kind, split, stratum: kind === 'positive' ? '6-10 ha' : null, year: 2023, imageDate: '2023-08-01', center: [-60.1, -12.7], sideM: 600, utmSrid: 31980, labelId,
});
const scene = { provider: 'inpe_bdc', collection: 'S2_L2A-1', itemIds: ['i'], acquiredAt: '2023-08-05', aoiCloudPct: 0, aoiCoveragePct: 100 };
const bands = (red: number, nir: number) => ({
	red: new Float32Array(grid.pixelCount).fill(red),
	nir: new Float32Array(grid.pixelCount).fill(nir),
	scl: new Uint8Array(grid.pixelCount).fill(4),
});
const polygon = { type: 'Polygon' as const, coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
const label = (id: string): LabelPolygon => ({ id, year: 2023, imageDate: '2023-08-01', areaHa: 8, geometry: polygon });

describe('carga da amostra da pasta de trabalho', () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	async function workDir() {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(dir);
		await writeJson(path.join(dir, 'labels', 'prodes_ro_2023.json'), [label('a'), label('b'), label('fora')]);
		const chips = [
			spec('pos-ok', 'positive', 'train', 'a'),
			spec('pos-sem-imagem', 'positive', 'train', 'b'),
			spec('pos-sem-rotulo', 'positive', 'test', 'inexistente'),
			spec('neg-mata', 'negative', 'test', null),
			spec('neg-limpo', 'negative', 'train', null),
		];
		await writeJson(path.join(dir, 'chips.json'), chips);
		const forest = bands(0.05, 0.5);
		const cleared = bands(0.2, 0.25);
		for (const [id, kind, t1] of [['pos-ok', 'positive', cleared], ['pos-sem-rotulo', 'positive', cleared], ['neg-mata', 'negative', forest], ['neg-limpo', 'negative', cleared]] as const) {
			await saveChip(dir, { chip: chips.find((chip) => chip.id === id)!, t0: scene, t1: scene, pixelCount: grid.pixelCount }, forest, t1);
			expect(kind).toBeTruthy();
		}
		return dir;
	}

	it('lê só as referências pedidas das bases guardadas', async () => {
		const dir = await workDir();

		const found = await loadReferences(dir, new Set(['a', 'fora']));

		expect([...found.keys()].sort()).toEqual(['a', 'fora']);
		expect(found.get('a')).toEqual(polygon);
	});

	it('separa o que tem imagem e referência, o que falta e os negativos que não eram mata estável', async () => {
		const dir = await workDir();

		const sample = await loadSample(dir);

		expect(sample.chips.map((chip) => chip.meta.chip.id).sort()).toEqual(['neg-mata', 'pos-ok']);
		expect(sample.chips.find((chip) => chip.meta.chip.id === 'pos-ok')!.reference).toEqual(polygon);
		expect(sample.chips.find((chip) => chip.meta.chip.id === 'neg-mata')!.reference).toBeNull();
		expect(sample.missing.sort()).toEqual(['pos-sem-imagem', 'pos-sem-rotulo']);
		expect(sample.notStable).toEqual(['neg-limpo']);
		expect(STABLE_FOREST_MIN_NDVI).toBe(0.65);
	});

	it('pode carregar só o grupo de treino ou só o de teste', async () => {
		const dir = await workDir();

		expect((await loadSample(dir, 'train')).chips.map((chip) => chip.meta.chip.id)).toEqual(['pos-ok']);
		expect((await loadSample(dir, 'test')).chips.map((chip) => chip.meta.chip.id)).toEqual(['neg-mata']);
	});
});

describe('conferência humana', () => {
	it('tira da medição só o que foi marcado como errado ou dúvida', () => {
		const excluded = excludedByReview({ a: 'certo', b: 'errado', c: 'duvida', d: 'sem resposta' });

		expect([...excluded].sort()).toEqual(['b', 'c']);
		expect(excludedByReview({})).toEqual(new Set());
	});
});
