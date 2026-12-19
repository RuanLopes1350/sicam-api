import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { SceneBandsLite } from '../src/scripts/phase4/chipCache.js';
import { chipPolygon4674 } from '../src/scripts/phase4/chips.js';
import {
	buildReviewHtml,
	chipWindow,
	DROP_THRESHOLD,
	dropShareInside,
	ndviChangeOfWindow,
	outlinePath,
	renderChipSheet,
	rgbOfWindow,
} from '../src/scripts/phase4/reviewSheet.js';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

const center: [number, number] = [-60.1, -12.7];
const grid = createCanonicalGrid(chipPolygon4674(center, 600, 31980) as never, 31980);
const window = chipWindow(grid);

function bands(red: number, nir: number, scl = 4, colored = true): SceneBandsLite {
	const filled = (value: number) => new Float32Array(grid.pixelCount).fill(value);
	return {
		red: filled(red),
		nir: filled(nir),
		scl: new Uint8Array(grid.pixelCount).fill(scl),
		...(colored ? { blue: filled(0.03), green: filled(0.08) } : {}),
	};
}

describe('janela do recorte na grade', () => {
	it('cobre o recorte de 600 m com uma folga e fica dentro da grade', () => {
		// 600 m são 60 pixels de 10 m; mais a folga de 6 pixels de cada lado
		expect(window.width).toBeGreaterThanOrEqual(72);
		expect(window.width).toBeLessThan(80);
		expect(window.x0).toBeGreaterThanOrEqual(0);
		expect(window.x0 + window.width).toBeLessThanOrEqual(grid.width);
		expect(window.y0 + window.height).toBeLessThanOrEqual(grid.height);
	});

	it('a folga não passa das bordas da grade', () => {
		const huge = chipWindow(grid, 100_000);

		expect(huge).toEqual({ x0: 0, y0: 0, width: grid.width, height: grid.height });
	});
});

describe('imagens da janela', () => {
	it('imagem em cores: vermelho, verde e azul nos canais certos', () => {
		const rgb = rgbOfWindow(bands(0.2, 0.4), grid, window);

		expect(rgb.length).toBe(window.width * window.height * 3);
		expect(rgb[0]!).toBeGreaterThan(rgb[1]!);
		expect(rgb[1]!).toBeGreaterThan(rgb[2]!);
	});

	it('sem azul e verde guardados, cai para a falsa-cor (infravermelho no vermelho)', () => {
		const rgb = rgbOfWindow(bands(0.05, 0.4, 4, false), grid, window);

		expect(rgb[0]!).toBeGreaterThan(rgb[1]!);
		expect(rgb[1]).toBe(rgb[2]);
		// Só o azul guardado, sem o verde: também cai para a falsa-cor
		const onlyBlue = { ...bands(0.05, 0.4, 4, false), blue: new Float32Array(grid.pixelCount).fill(0.03) };
		expect([...rgbOfWindow(onlyBlue, grid, window).subarray(0, 3)]).toEqual([...rgb.subarray(0, 3)]);
	});

	it('mapa de mudança: vermelho na queda forte, amarelo na moderada, verde no ganho, cinza sem mudança, preto sem dado', () => {
		const forest = bands(0.05, 0.5);
		const at = (t1: SceneBandsLite) => [...ndviChangeOfWindow(forest, t1, grid, window).subarray(0, 3)];

		expect(at(bands(0.2, 0.25))).toEqual([214, 39, 40]);
		// NDVI de 0,82 para 0,6: queda de 0,22 (entre -0,1 e o limite)
		expect(at(bands(0.1, 0.4))).toEqual([255, 198, 60]);
		expect(at(forest)).toEqual([150, 150, 150]);
		expect(at(bands(0.05, 0.5, 9))).toEqual([0, 0, 0]);
		// Reflectância zero nas duas bandas não dá NDVI: fica sem dado
		expect(at(bands(0, 0))).toEqual([0, 0, 0]);
		const poor = bands(0.2, 0.25);
		expect([...ndviChangeOfWindow(poor, forest, grid, window).subarray(0, 3)]).toEqual([60, 160, 80]);
		expect(DROP_THRESHOLD).toBe(-0.25);
	});

	it('percentual da referência com queda forte; nulo quando não há pixel útil na referência', () => {
		const forest = bands(0.05, 0.5);
		const cleared = bands(0.2, 0.25);
		const half = new Uint8Array(grid.pixelCount);
		for (let i = 0; i < half.length; i += 2) half[i] = 1;

		const mixed = { ...cleared, nir: cleared.nir.map((value, i) => (i % 4 === 0 ? 0.5 : value)), red: cleared.red.map((value, i) => (i % 4 === 0 ? 0.05 : value)) };

		expect(dropShareInside(forest, cleared, half)).toBeCloseTo(100, 5);
		expect(dropShareInside(forest, mixed, half)).toBeCloseTo(50, 1);
		expect(dropShareInside(forest, cleared, new Uint8Array(grid.pixelCount))).toBeNull();
		expect(dropShareInside(forest, bands(0.05, 0.5, 9), half)).toBeNull();
	});
});

describe('contornos', () => {
	it('desenha polígonos e multipolígonos nas coordenadas da janela', () => {
		const polygon = chipPolygon4674(center, 300, 31980);
		const multi = { type: 'MultiPolygon', coordinates: [polygon.coordinates, polygon.coordinates] };

		const single = outlinePath(polygon, grid, window, 2);
		const double = outlinePath(multi, grid, window, 2);

		expect(single.startsWith('M')).toBe(true);
		expect(single.endsWith('Z')).toBe(true);
		expect(single.match(/M/g)).toHaveLength(1);
		expect(double.match(/M/g)).toHaveLength(2);
	});
});

describe('folha de conferência', () => {
	const baseInput = {
		title: 'pos-1 · PRODES 2023',
		subtitle: 'referência 9,4 ha & "texto" <x>',
		grid,
		t0: bands(0.05, 0.5),
		t1: bands(0.2, 0.25),
		t0Label: 'T0 2022-07-17',
		t1Label: 'T1 2023-08-01',
	};

	it('gera um JPEG com os três painéis, com referência e previsão desenhadas', async () => {
		const reference = chipPolygon4674(center, 300, 31980);
		const predicted = { type: 'MultiPolygon' as const, coordinates: [chipPolygon4674(center, 200, 31980).coordinates] };

		const jpeg = await renderChipSheet({ ...baseInput, reference, predicted });
		const meta = await sharp(jpeg).metadata();

		expect(meta.format).toBe('jpeg');
		expect(meta.width!).toBeGreaterThan(900);
		expect(meta.height!).toBeGreaterThan(300);
	});

	it('controle negativo (sem referência) e previsão vazia também geram a folha', async () => {
		const jpeg = await renderChipSheet({ ...baseInput, reference: null, predicted: { type: 'MultiPolygon', coordinates: [] } });

		expect((await sharp(jpeg).metadata()).format).toBe('jpeg');
	});

	it('página HTML: uma linha por área, três opções e o botão que gera o resultado', () => {
		const html = buildReviewHtml([{ id: 'a<1>', jpegBase64: 'AAAA' }, { id: 'b', jpegBase64: 'BBBB' }]);

		expect(html).toContain('Conferência dos rótulos públicos (2 áreas)');
		expect(html).toContain('data:image/jpeg;base64,AAAA');
		expect(html).toContain('data-id="a&lt;1&gt;"');
		expect(html.match(/type="radio"/g)).toHaveLength(6);
		expect(html).toContain('dúvida');
		expect(html).toContain('onclick="exportar()"');
		// Regras do servidor de páginas: título, descrição, id em cada opção e o botão que copia
		expect(html).toContain('<title>Conferência dos rótulos</title>');
		expect(html).toContain('name="claude:search"');
		expect(html).toContain('id="b-duvida"');
		expect(html).toContain('navigator.clipboard.writeText');
		expect(html).toContain('self.claude?.hot');
	});
});
