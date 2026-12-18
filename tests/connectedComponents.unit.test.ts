import { describe, expect, it } from 'vitest';
import { extractApprovedComponents8Conn } from '../src/utils/geo/core/connectedComponents.js';

// Cada linha do desenho vira uma linha da máscara: "#" é pixel marcado e "." é vazio
function run(rows: string[], minMappingUnitHa = 0.01, spectral: { t0?: number; t1?: number; delta?: number } = {}) {
	const height = rows.length;
	const width = rows[0]!.length;
	const mask = Uint8Array.from(rows.join('').split('').map((char) => (char === '#' ? 1 : 0)));
	const fill = (value: number) => new Float32Array(mask.length).fill(value);
	return extractApprovedComponents8Conn({
		binaryMask: mask, width, height, featureClass: 'deforestation', minMappingUnitHa,
		ndviT0: fill(spectral.t0 ?? 0.8), ndviT1: fill(spectral.t1 ?? 0.2), deltaNdvi: fill(spectral.delta ?? -0.6),
	});
}

describe('componentes conectados (8 vizinhos)', () => {
	it('recusa máscaras e dimensões inconsistentes', () => {
		const base = { binaryMask: new Uint8Array(4), width: 2, height: 2, featureClass: 'deforestation' as const, minMappingUnitHa: 0.01, ndviT0: new Float32Array(4), ndviT1: new Float32Array(4), deltaNdvi: new Float32Array(4) };

		expect(() => extractApprovedComponents8Conn({ ...base, width: 0 })).toThrow('Dimensões inconsistentes');
		expect(() => extractApprovedComponents8Conn({ ...base, height: -1 })).toThrow('Dimensões inconsistentes');
		expect(() => extractApprovedComponents8Conn({ ...base, binaryMask: new Uint8Array(3) })).toThrow('Dimensões inconsistentes');
		expect(() => extractApprovedComponents8Conn({ ...base, ndviT0: new Float32Array(3) })).toThrow('Dimensões inconsistentes');
		expect(() => extractApprovedComponents8Conn({ ...base, ndviT1: new Float32Array(3) })).toThrow('Dimensões inconsistentes');
		expect(() => extractApprovedComponents8Conn({ ...base, deltaNdvi: new Float32Array(3) })).toThrow('Dimensões inconsistentes');
	});

	it('máscara vazia não tem componentes', () => {
		const result = run(['...', '...']);

		expect(result.components).toEqual([]);
		expect(result.approvedMask.every((value) => value === 0)).toBe(true);
	});

	it('junta pixels vizinhos nas diagonais e nos quatro lados, formando um só componente', () => {
		// Os dois braços do "U" só se encontram na linha de baixo; a diagonal liga o último pixel
		const result = run(['#.#..', '#.#..', '###..', '....#', '...#.'].map((row) => row));

		expect(result.components).toHaveLength(2);
		expect(result.components[0]).toMatchObject({ pixelCount: 7, bboxPx: [0, 0, 2, 2] });
		expect(result.components[1]).toMatchObject({ pixelCount: 2 });
	});

	it('descarta componentes menores que a unidade mínima e conta quantos e quantos pixels', () => {
		// 0,05 ha = 5 pixels de 10 m; o bloco de 6 passa e os dois isolados caem
		const result = run(['###..#', '###...', '......', '.#....'], 0.05);

		expect(result.minPixelsRequired).toBe(5);
		expect(result.components).toHaveLength(1);
		expect(result.components[0]!.pixelCount).toBe(6);
		expect(result.discardedMmuComponents).toBe(2);
		expect(result.discardedMmuPixels).toBe(2);
		expect(result.approvedMask.reduce((sum, value) => sum + value, 0)).toBe(6);
	});

	it('quando todos os componentes são descartados, devolve lista vazia com a contagem', () => {
		const result = run(['#..#', '....'], 1);

		expect(result).toMatchObject({ components: [], discardedMmuComponents: 2, discardedMmuPixels: 2 });
	});

	it('ordena do maior para o menor e, em empate, de cima para baixo e da esquerda para a direita', () => {
		const result = run(['##..##', '......', '##....', '......', '..##..'].map((row) => row));

		expect(result.components.map((component) => component.bboxPx.slice(0, 2))).toEqual([[0, 0], [4, 0], [0, 2], [2, 4]]);
		expect(result.components.map((component) => component.componentId)).toEqual([1, 2, 3, 4]);
	});

	it('calcula as médias espectrais e ignora valores inválidos', () => {
		const ok = run(['##'], 0.01, { t0: 0.8, t1: 0.2, delta: -0.6 });
		expect(ok.components[0]).toMatchObject({ meanNdviT0: 0.8, meanDeltaNdvi: expect.closeTo(-0.6, 5) });

		const invalid = run(['##'], 0.01, { t0: Number.NaN });
		expect(invalid.components[0]).toMatchObject({ meanNdviT0: 0, meanNdviT1: 0, meanDeltaNdvi: 0 });
	});
});
