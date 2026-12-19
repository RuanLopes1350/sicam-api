import { describe, expect, it } from 'vitest';
import { chipPolygon4674 } from '../src/scripts/phase4/chips.js';
import type { ChipSpec, LabelPolygon } from '../src/scripts/phase4/labelTypes.js';
import {
	buildTrainingLabel,
	LABEL_CLEARED,
	LABEL_IGNORE,
	LABEL_NO_CHANGE,
	labelsNearChip,
	trainingPartitionOf,
	withBoxes,
} from '../src/scripts/phase4/trainingExport.js';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

const CENTER: [number, number] = [-60.1, -12.7];
const grid = createCanonicalGrid(chipPolygon4674(CENTER, 600, 31980) as never, 31980);

// Polígono quadrado de `sideM` metros, com o centro deslocado `offsetM` metros para leste do centro do recorte
function squareLabel(id: string, year: number, sideM: number, offsetM = 0): LabelPolygon {
	const square = chipPolygon4674([CENTER[0] + offsetM / 111_320, CENTER[1]], sideM, 31980);
	return { id, year, imageDate: `${year}-07-20`, areaHa: (sideM * sideM) / 10_000, geometry: square };
}

const count = (label: Uint8Array, value: number) => label.reduce((total, item) => total + (item === value ? 1 : 0), 0);

describe('rótulo pixel a pixel para o treino', () => {
	it('desmatamento do mesmo ano vira 1, e o resto do recorte fica sem mudança', () => {
		const label = buildTrainingLabel(grid, 2024, [squareLabel('a', 2024, 200)]);

		// Quadrado de 200 m na grade de 10 m: cerca de 20 x 20 pixels
		expect(count(label, LABEL_CLEARED)).toBeGreaterThan(300);
		expect(count(label, LABEL_CLEARED)).toBeLessThan(500);
		expect(count(label, LABEL_IGNORE)).toBe(0);
		expect(count(label, LABEL_NO_CHANGE)).toBe(grid.pixelCount - count(label, LABEL_CLEARED));
	});

	it('desmatamento do ano anterior ou do seguinte é ignorado; de outros anos conta como sem mudança', () => {
		const nearby = [squareLabel('antes', 2023, 100), squareLabel('depois', 2025, 100, 200), squareLabel('longe', 2019, 100, -200)];

		const label = buildTrainingLabel(grid, 2024, nearby);

		expect(count(label, LABEL_IGNORE)).toBeGreaterThan(150);
		expect(count(label, LABEL_CLEARED)).toBe(0);
		// O polígono de 2019 não deixa marca nenhuma: o recorte inteiro, menos os dois ignorados, é "sem mudança"
		expect(count(label, LABEL_NO_CHANGE) + count(label, LABEL_IGNORE)).toBe(grid.pixelCount);
	});

	it('onde o ano do recorte e um ano vizinho se sobrepõem, vence o ano do recorte', () => {
		const label = buildTrainingLabel(grid, 2024, [squareLabel('vizinho', 2023, 300), squareLabel('mesmo', 2024, 100)]);

		expect(count(label, LABEL_CLEARED)).toBeGreaterThan(80);
		expect(count(label, LABEL_IGNORE)).toBeGreaterThan(count(label, LABEL_CLEARED));
	});

	it('recorte sem ano (nenhum evento) fica todo sem mudança, mesmo com polígonos por perto', () => {
		const label = buildTrainingLabel(grid, null, [squareLabel('a', 2024, 200)]);

		expect(count(label, LABEL_NO_CHANGE)).toBe(grid.pixelCount);
	});
});

describe('polígonos perto de um recorte', () => {
	const items = withBoxes([squareLabel('dentro', 2024, 100), squareLabel('perto', 2024, 100, 450), squareLabel('longe', 2024, 100, 20_000)]);

	it('acha os que encostam no recorte (com folga) e deixa os distantes de fora', () => {
		const near = labelsNearChip(items, CENTER, 600).map((label) => label.id);

		expect(near).toEqual(['dentro', 'perto']);
	});

	it('com um recorte maior, o polígono mais distante entra também', () => {
		expect(labelsNearChip(items, CENTER, 2000).map((label) => label.id)).toEqual(['dentro', 'perto']);
		expect(labelsNearChip(items, CENTER, 60_000).map((label) => label.id)).toEqual(['dentro', 'perto', 'longe']);
	});
});

describe('divisão treino, validação e teste', () => {
	const chipAt = (lon: number, split: 'train' | 'test'): ChipSpec => ({
		id: `c-${lon}`, kind: 'positive', split, stratum: '6-10 ha', year: 2024, imageDate: '2024-08-01', center: [lon, -12.7], sideM: 600, utmSrid: 31980, labelId: 'x',
	});

	it('o teste da Fase 4 continua sendo teste', () => {
		expect(trainingPartitionOf(chipAt(-60.1, 'test'), 2026)).toBe('test');
	});

	it('o que era treino se divide em treino e validação por célula, sempre do mesmo jeito', () => {
		const results = Array.from({ length: 60 }, (_, i) => trainingPartitionOf(chipAt(-63 + i * 0.1, 'train'), 2026));

		expect(new Set(results)).toEqual(new Set(['train', 'val']));
		expect(results.filter((item) => item === 'val').length).toBeGreaterThan(5);
		expect(results).toEqual(Array.from({ length: 60 }, (_, i) => trainingPartitionOf(chipAt(-63 + i * 0.1, 'train'), 2026)));
	});
});
