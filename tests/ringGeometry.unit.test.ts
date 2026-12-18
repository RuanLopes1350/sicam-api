import { describe, expect, it } from 'vitest';
import {
	isSimpleRing,
	pointInRing,
	removeCollinearClosed,
	ringsIntersect,
	segmentsIntersectOrTouch,
	shoelaceSignedArea,
	simplifyClosedRingUtm,
	type Pt,
} from '../src/utils/geo/core/ringGeometry.js';

// Quadrado de 10 m de lado com o canto inferior esquerdo em (x, y), anti-horário
function square(x: number, y: number, side = 10): Pt[] {
	return [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];
}

describe('área e ponto dentro do anel', () => {
	it('área com sinal muda com o sentido do anel', () => {
		expect(shoelaceSignedArea(square(0, 0))).toBe(100);
		expect(shoelaceSignedArea([...square(0, 0)].reverse())).toBe(-100);
	});

	it('diz se o ponto está dentro ou fora', () => {
		expect(pointInRing([5, 5], square(0, 0))).toBe(true);
		expect(pointInRing([15, 5], square(0, 0))).toBe(false);
	});
});

describe('remoção de vértices em linha reta', () => {
	it('anéis de até 3 pontos voltam como estão', () => {
		expect(removeCollinearClosed([[0, 0], [5, 0], [0, 5]])).toEqual([[0, 0], [5, 0], [0, 5]]);
	});

	it('tira os pontos do meio dos lados', () => {
		expect(removeCollinearClosed([[0, 0], [5, 0], [10, 0], [10, 10], [0, 10]])).toEqual(square(0, 0));
	});

	it('mantém ponta de agulha (volta pelo mesmo caminho) e para quando não há o que tirar', () => {
		const spike: Pt[] = [[0, 0], [10, 0], [20, 0], [10, 0], [10, 10]];
		expect(removeCollinearClosed(spike).length).toBeGreaterThanOrEqual(3);
	});
});

describe('simplificação Douglas-Peucker do anel', () => {
	it('sem tolerância ou com poucos pontos devolve o anel limpo', () => {
		expect(simplifyClosedRingUtm(square(0, 0), 5)).toEqual(square(0, 0));
		expect(simplifyClosedRingUtm(square(0, 0), 0)).toEqual(square(0, 0));
	});

	it('remove a escadinha quando ela desvia menos que a tolerância', () => {
		const stairs: Pt[] = [[0, 0], [10, 0], [10, 2], [20, 2], [20, 4], [30, 4], [30, 30], [0, 30]];

		const simplified = simplifyClosedRingUtm(stairs, 5);

		expect(simplified.length).toBeLessThan(stairs.length);
	});

	it('tolerância gigante reduz o anel a poucos pontos', () => {
		const octagon: Pt[] = [[10, 0], [20, 0], [30, 10], [30, 20], [20, 30], [10, 30], [0, 20], [0, 10]];

		expect(simplifyClosedRingUtm(octagon, 1000).length).toBeLessThanOrEqual(4);
	});
});

describe('cruzamentos e anel simples', () => {
	it('segmentos que se cruzam, se encostam ou se separam', () => {
		expect(segmentsIntersectOrTouch([0, 0], [10, 10], [0, 10], [10, 0])).toBe(true);
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [20, 0], [30, 0])).toBe(false);
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [0, 5], [10, 5])).toBe(false);
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [20, 5], [30, 5])).toBe(false);
	});

	it('encostar com a ponta de um segmento na linha do outro conta como cruzar, nas quatro posições', () => {
		// Ponta de b em cima de a
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [5, 0], [5, 8])).toBe(true);
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [5, 8], [5, 0])).toBe(true);
		// Ponta de a em cima de b
		expect(segmentsIntersectOrTouch([5, 0], [5, 8], [0, 0], [10, 0])).toBe(true);
		expect(segmentsIntersectOrTouch([5, 8], [5, 0], [0, 0], [10, 0])).toBe(true);
		// Alinhados: a inteiro dentro de b, e só uma parte em comum
		expect(segmentsIntersectOrTouch([5, 0], [8, 0], [0, 0], [10, 0])).toBe(true);
		expect(segmentsIntersectOrTouch([8, 0], [5, 0], [0, 0], [10, 0])).toBe(true);
		expect(segmentsIntersectOrTouch([0, 0], [10, 0], [5, 0], [15, 0])).toBe(true);
	});

	it('ponta alinhada com o outro segmento, mas fora dele, não conta como encostar', () => {
		const diagonal: [Pt, Pt] = [[0, 0], [10, 10]];
		const outsideLine: [Pt, Pt] = [[12, 12], [5, 0]];

		for (const [first, second] of [[diagonal, outsideLine], [outsideLine, diagonal]]) {
			expect(segmentsIntersectOrTouch(first![0], first![1], second![0], second![1])).toBe(false);
			expect(segmentsIntersectOrTouch(first![1], first![0], second![1], second![0])).toBe(false);
			expect(segmentsIntersectOrTouch(first![0], first![1], second![1], second![0])).toBe(false);
			expect(segmentsIntersectOrTouch(first![1], first![0], second![0], second![1])).toBe(false);
		}
	});

	it('anel simples exige área mínima e nenhum cruzamento', () => {
		expect(isSimpleRing(square(0, 0))).toBe(true);
		expect(isSimpleRing(square(0, 0, 3))).toBe(false);
		expect(isSimpleRing([[0, 0], [10, 0]])).toBe(false);
		const bowTie: Pt[] = [[0, 0], [10, 10], [10, 0], [0, 10]];
		expect(isSimpleRing(bowTie)).toBe(false);
	});

	it('dois anéis se tocam quando algum lado cruza ou encosta no outro', () => {
		expect(ringsIntersect(square(0, 0), square(5, 5))).toBe(true);
		expect(ringsIntersect(square(0, 0), square(10, 0))).toBe(true);
		expect(ringsIntersect(square(0, 0), square(50, 50))).toBe(false);
	});
});
