// Regras comuns para anéis de polígono digitados ou desenhados pelo analista.

// Retângulo que envolve o Brasil (com as ilhas oceânicas), para pegar coordenadas trocadas ou de outro país
const BRAZIL_BOUNDS = { minLon: -74.5, maxLon: -28.0, minLat: -34.0, maxLat: 5.5 };

export function isInsideBrazil(point: [number, number]): boolean {
	const [lon, lat] = point;
	if (lon < BRAZIL_BOUNDS.minLon || lon > BRAZIL_BOUNDS.maxLon) {
		return false;
	}
	return lat >= BRAZIL_BOUNDS.minLat && lat <= BRAZIL_BOUNDS.maxLat;
}

export type RingProblem = 'RING_NOT_CLOSED' | 'OUTSIDE_BRAZIL_BOUNDS';

// Um anel fechado repete o primeiro ponto no final; por isso o mínimo são 4 posições (3 vértices).
export function findRingProblem(ring: [number, number][]): RingProblem | null {
	if (ring.length < 4) {
		return 'RING_NOT_CLOSED';
	}

	const first = ring[0]!;
	const last = ring[ring.length - 1]!;
	if (first[0] !== last[0] || first[1] !== last[1]) {
		return 'RING_NOT_CLOSED';
	}

	for (const point of ring) {
		if (!isInsideBrazil(point)) {
			return 'OUTSIDE_BRAZIL_BOUNDS';
		}
	}

	return null;
}
