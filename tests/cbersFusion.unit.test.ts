import { describe, expect, it } from 'vitest';
import { estimateCloudPct, estimateCloudPctFromDn, fuseDetailInjection, NO_DATA_RGB, percentileOfPositive, stretchContrast } from '../src/utils/geo/cbersFusion.js';

// Grade 4 x 1: cada lista tem um valor por pixel
function grid(values: number[]) {
	return values;
}

describe('percentual entre os valores positivos', () => {
	it('ignora zeros e negativos e escolhe pela posição', () => {
		expect(percentileOfPositive([0, -5, 10, 20, 30, 40, 50], 0)).toBe(10);
		expect(percentileOfPositive([0, 10, 20, 30, 40, 50], 1)).toBe(50);
		expect(percentileOfPositive([50, 10, 30], 0.5)).toBe(30);
	});

	it('sem nenhum valor positivo devolve zero', () => {
		expect(percentileOfPositive([0, 0], 0.5)).toBe(0);
		expect(percentileOfPositive([], 0.5)).toBe(0);
	});
});

describe('fusão injeção de detalhe da pancromática com as cores', () => {
	it('o detalhe vem da pancromática: pixels da mesma cor ficam com brilhos diferentes', () => {
		// Os pixels 5 a 8 têm a mesma cor (200); a pancromática alterna escuro e claro entre eles
		const color = grid([100, 120, 140, 160, 180, 200, 200, 200, 200, 260, 280, 300]);
		const result = fuseDetailInjection({
			width: 12,
			height: 1,
			pan: grid([100, 100, 100, 100, 100, 100, 400, 100, 400, 400, 400, 400]),
			red: color,
			green: color,
			blue: color,
		});

		const brightness = (pixel: number) => result.rgb[pixel * 3]!;
		expect(brightness(6)).toBeGreaterThan(brightness(5));
		expect(brightness(8)).toBeGreaterThan(brightness(7));
		expect(result.validPixels).toBe(12);
	});

	it('o tom vem das cores: um pixel avermelhado continua avermelhado', () => {
		const result = fuseDetailInjection({
			width: 2,
			height: 1,
			pan: grid([300, 300]),
			red: grid([400, 100]),
			green: grid([100, 400]),
			blue: grid([100, 100]),
		});

		expect(result.rgb[0]).toBeGreaterThan(result.rgb[1]!);
		expect(result.rgb[4]).toBeGreaterThan(result.rgb[3]!);
	});

	it('pixel sem dado em qualquer banda vira cinza claro e não conta como válido', () => {
		const result = fuseDetailInjection({
			width: 5,
			height: 1,
			pan: grid([0, 300, 300, 300, 300]),
			red: grid([200, 0, 200, 200, 200]),
			green: grid([200, 200, 0, 200, 200]),
			blue: grid([200, 200, 200, 0, 200]),
		});

		for (const pixel of [0, 1, 2, 3]) {
			expect([...result.rgb.subarray(pixel * 3, pixel * 3 + 3)]).toEqual([...NO_DATA_RGB]);
		}
		expect(result.validPixels).toBe(1);
	});

	it('pancromática muito mais clara ou escura que as cores nunca passa de 0 a 255', () => {
		const result = fuseDetailInjection({
			width: 3,
			height: 1,
			pan: grid([1, 500, 1000]),
			red: grid([300, 300, 300]),
			green: grid([300, 300, 300]),
			blue: grid([300, 300, 300]),
		});

		expect([...result.rgb].every((value) => value >= 0 && value <= 255)).toBe(true);
	});

	it('uma cena toda sem dado devolve tudo cinza, sem erro', () => {
		const result = fuseDetailInjection({ width: 2, height: 1, pan: grid([0, 0]), red: grid([0, 0]), green: grid([0, 0]), blue: grid([0, 0]) });

		expect(result.validPixels).toBe(0);
		expect([...result.rgb.subarray(0, 3)]).toEqual([...NO_DATA_RGB]);
	});
});

describe('estimativa de nuvem', () => {
	const white = [240, 240, 240];
	const forest = [20, 80, 30];

	it('conta pixels claros e quase sem cor entre os que têm dado', () => {
		const rgb = Buffer.from([...white, ...forest, ...forest, ...forest]);

		expect(estimateCloudPct(rgb)).toBeCloseTo(25, 5);
	});

	it('pixel claro mas colorido (telhado, solo) não é nuvem', () => {
		const roof = [240, 150, 100];

		expect(estimateCloudPct(Buffer.from([...roof, ...forest]))).toBe(0);
	});

	it('ignora o cinza de "sem dado" e devolve zero quando não há nada válido', () => {
		const noData = [...NO_DATA_RGB];

		expect(estimateCloudPct(Buffer.from([...noData, ...white]))).toBe(100);
		expect(estimateCloudPct(Buffer.from([...noData, ...noData]))).toBe(0);
		expect(estimateCloudPct(Buffer.alloc(0))).toBe(0);
	});
});

describe('estimativa de nuvem pelos números digitais', () => {
	it('nuvem é clara e sem cor; mata, solo e telhado colorido não', () => {
		// Pixels: nuvem (900, 880, 910), mata (80, 150, 60), solo (300, 250, 200), telhado claro e colorido (700, 400, 300)
		const red = [900, 80, 300, 700];
		const green = [880, 150, 250, 400];
		const blue = [910, 60, 200, 300];

		expect(estimateCloudPctFromDn(red, green, blue)).toBe(25);
	});

	it('pixel com banda sem dado fica de fora da conta e sem nenhum válido devolve zero', () => {
		expect(estimateCloudPctFromDn([900, 0], [900, 500], [900, 500])).toBe(100);
		expect(estimateCloudPctFromDn([0], [500], [500])).toBe(0);
		expect(estimateCloudPctFromDn([], [], [])).toBe(0);
	});
});

describe('contraste da imagem pronta', () => {
	const NO_DATA = [...NO_DATA_RGB];
	// Um pixel sem dado seguido de duas metades iguais, uma de cada cor
	const halves = (first: number[], second: number[]) =>
		Buffer.from([NO_DATA, ...Array<number[]>(500).fill(first), ...Array<number[]>(500).fill(second)].flat());
	const at = (rgb: Buffer, pixel: number) => [...rgb.subarray(pixel * 3, pixel * 3 + 3)];

	it('estica cada cor até a escala inteira e não mexe no que está sem dado', () => {
		const rgb = halves([100, 140, 180], [120, 150, 195]);

		expect(stretchContrast(rgb)).toBe(true);

		expect([at(rgb, 0), at(rgb, 1), at(rgb, 1000)]).toEqual([NO_DATA, [0, 0, 0], [255, 255, 255]]);
	});

	it('imagem apagada demais fica como está, para não inventar cores', () => {
		const rgb = halves([100, 140, 180], [120, 149, 195]);
		const original = Buffer.from(rgb);

		expect(stretchContrast(rgb)).toBe(false);

		expect(rgb.equals(original)).toBe(true);
	});
});
