// Geometria de anéis (listas de pontos [x, y] fechadas) usada pela vetorização.
// Todas as funções trabalham em metros (UTM) e não dependem de banco ou de projeção.

export type Pt = [number, number];

// Área com sinal pela fórmula do cadarço: positiva num sentido e negativa no outro
export function shoelaceSignedArea(ring: ReadonlyArray<Pt>): number {
	let sum = 0;
	const n = ring.length;
	for (let i = 0; i < n; i++) {
		const [x1, y1] = ring[i]!;
		const [x2, y2] = ring[(i + 1) % n]!;
		sum += x1 * y2 - x2 * y1;
	}
	return 0.5 * sum;
}

// Diz se o ponto está dentro do anel (traça uma reta e conta quantas arestas ela cruza)
export function pointInRing(pt: Pt, ring: ReadonlyArray<Pt>): boolean {
	const [px, py] = pt;
	let inside = false;
	const n = ring.length;
	for (let i = 0, j = n - 1; i < n; j = i++) {
		const [xi, yi] = ring[i]!;
		const [xj, yj] = ring[j]!;
		const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
		if (intersects) {
			inside = !inside;
		}
	}
	return inside;
}

// Tira os vértices que estão em linha reta com os vizinhos (não mudam a forma)
export function removeCollinearClosed(ring: ReadonlyArray<Pt>, epsilon = 1e-6): Pt[] {
	if (ring.length <= 3) {
		return ring.map(([x, y]) => [x, y]);
	}

	let pts: Pt[] = ring.map(([x, y]) => [x, y]);
	let changed = true;

	while (changed && pts.length > 3) {
		changed = false;
		const next: Pt[] = [];
		const n = pts.length;
		for (let i = 0; i < n; i++) {
			const prev = pts[(i - 1 + n) % n]!;
			const curr = pts[i]!;
			const after = pts[(i + 1) % n]!;
			const cross = Math.abs(
				(curr[0] - prev[0]) * (after[1] - prev[1]) - (curr[1] - prev[1]) * (after[0] - prev[0]),
			);
			const dot =
				(curr[0] - prev[0]) * (after[0] - curr[0]) + (curr[1] - prev[1]) * (after[1] - curr[1]);
			if (cross <= epsilon && dot >= -epsilon) {
				changed = true;
			} else {
				next.push(curr);
			}
		}
		pts = next;
	}

	return pts;
}

// Distância do ponto até a reta que passa por lineStart e lineEnd
function perpendicularDistance(pt: Pt, lineStart: Pt, lineEnd: Pt): number {
	const dx = lineEnd[0] - lineStart[0];
	const dy = lineEnd[1] - lineStart[1];
	// Início e fim de uma cadeia nunca são o mesmo ponto (a divisão por zero não acontece)
	const lenSq = dx * dx + dy * dy;
	const num = Math.abs(dy * pt[0] - dx * pt[1] + lineEnd[0] * lineStart[1] - lineEnd[1] * lineStart[0]);
	return num / Math.sqrt(lenSq);
}

// Douglas-Peucker: simplifica uma linha aberta mantendo só os pontos que desviam mais que a tolerância
function douglasPeuckerOpenChain(pts: ReadonlyArray<Pt>, tolerance: number): Pt[] {
	if (pts.length <= 2) {
		return pts.map(([x, y]) => [x, y]);
	}

	const start = pts[0]!;
	const end = pts[pts.length - 1]!;
	let maxDist = -1;
	let maxIdx = -1;

	for (let i = 1; i < pts.length - 1; i++) {
		const d = perpendicularDistance(pts[i]!, start, end);
		if (d > maxDist) {
			maxDist = d;
			maxIdx = i;
		}
	}

	if (maxDist > tolerance && maxIdx > 0) {
		const left = douglasPeuckerOpenChain(pts.slice(0, maxIdx + 1), tolerance);
		const right = douglasPeuckerOpenChain(pts.slice(maxIdx), tolerance);
		return [...left.slice(0, -1), ...right];
	}

	return [start, end];
}

// Simplifica um anel fechado: divide em duas linhas (do ponto mais a sudoeste ao mais distante) e simplifica cada uma
export function simplifyClosedRingUtm(ring: ReadonlyArray<Pt>, toleranceM: number): Pt[] {
	const clean = removeCollinearClosed(ring);
	if (toleranceM <= 0 || clean.length <= 4) {
		return clean;
	}

	// Ancora determinística no vértice mais sudoeste
	let anchorIdx = 0;
	for (let i = 1; i < clean.length; i++) {
		const cur = clean[i]!;
		const anc = clean[anchorIdx]!;
		if (cur[0] < anc[0] || (cur[0] === anc[0] && cur[1] < anc[1])) {
			anchorIdx = i;
		}
	}

	const rotated = [...clean.slice(anchorIdx), ...clean.slice(0, anchorIdx)];
	let oppIdx = 1;
	let maxDistSq = -1;
	const a = rotated[0]!;
	for (let i = 1; i < rotated.length; i++) {
		const p = rotated[i]!;
		const dSq = (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
		if (dSq > maxDistSq) {
			maxDistSq = dSq;
			oppIdx = i;
		}
	}

	const chain1 = douglasPeuckerOpenChain(rotated.slice(0, oppIdx + 1), toleranceM);
	const chain2 = douglasPeuckerOpenChain([...rotated.slice(oppIdx), rotated[0]!], toleranceM);
	const combined = [...chain1.slice(0, -1), ...chain2.slice(0, -1)];
	return removeCollinearClosed(combined);
}

// Lado em que c está da reta a->b: 1 esquerda, -1 direita, 0 em cima da reta
function orientationSign(a: Pt, b: Pt, c: Pt): number {
	const val = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
	if (Math.abs(val) <= 1e-9) return 0;
	return val > 0 ? 1 : -1;
}

// Diz se o ponto p está dentro da caixa do segmento a-b (usado quando os três pontos estão alinhados)
function onSegment(a: Pt, b: Pt, p: Pt): boolean {
	return (
		p[0] >= Math.min(a[0], b[0]) - 1e-9 &&
		p[0] <= Math.max(a[0], b[0]) + 1e-9 &&
		p[1] >= Math.min(a[1], b[1]) - 1e-9 &&
		p[1] <= Math.max(a[1], b[1]) + 1e-9
	);
}

// Diz se dois segmentos se cruzam ou se encostam
export function segmentsIntersectOrTouch(a1: Pt, a2: Pt, b1: Pt, b2: Pt): boolean {
	if (
		Math.max(a1[0], a2[0]) < Math.min(b1[0], b2[0]) - 1e-9 ||
		Math.max(b1[0], b2[0]) < Math.min(a1[0], a2[0]) - 1e-9 ||
		Math.max(a1[1], a2[1]) < Math.min(b1[1], b2[1]) - 1e-9 ||
		Math.max(b1[1], b2[1]) < Math.min(a1[1], a2[1]) - 1e-9
	) {
		return false;
	}

	const o1 = orientationSign(a1, a2, b1);
	const o2 = orientationSign(a1, a2, b2);
	const o3 = orientationSign(b1, b2, a1);
	const o4 = orientationSign(b1, b2, a2);

	if (o1 !== o2 && o3 !== o4) return true;
	if (o1 === 0 && onSegment(a1, a2, b1)) return true;
	if (o2 === 0 && onSegment(a1, a2, b2)) return true;
	// Segmento a inteiro dentro de b (as pontas de b não estão em a, mas a ponta a1 está em b)
	if (o3 === 0 && onSegment(b1, b2, a1)) return true;
	return false;
}

// Anel simples: com área mínima e sem arestas que se cruzem ou encostem
export function isSimpleRing(ring: ReadonlyArray<Pt>): boolean {
	const n = ring.length;
	if (n < 3 || Math.abs(shoelaceSignedArea(ring)) < 25) {
		return false;
	}
	for (let i = 0; i < n; i++) {
		const a1 = ring[i]!;
		const a2 = ring[(i + 1) % n]!;
		for (let j = i + 2; j < n; j++) {
			if (i === 0 && j === n - 1) continue;
			const b1 = ring[j]!;
			const b2 = ring[(j + 1) % n]!;
			if (segmentsIntersectOrTouch(a1, a2, b1, b2)) {
				return false;
			}
		}
	}
	return true;
}

// Diz se algum segmento de um anel cruza ou encosta em algum segmento do outro
export function ringsIntersect(ringA: ReadonlyArray<Pt>, ringB: ReadonlyArray<Pt>): boolean {
	const na = ringA.length;
	const nb = ringB.length;
	for (let i = 0; i < na; i++) {
		const a1 = ringA[i]!;
		const a2 = ringA[(i + 1) % na]!;
		for (let j = 0; j < nb; j++) {
			const b1 = ringB[j]!;
			const b2 = ringB[(j + 1) % nb]!;
			if (segmentsIntersectOrTouch(a1, a2, b1, b2)) {
				return true;
			}
		}
	}
	return false;
}
