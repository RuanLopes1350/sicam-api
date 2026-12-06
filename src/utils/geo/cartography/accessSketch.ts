import { projectCoords } from '../projRegistry.js';
import type { OsmRoad, RoadClass } from '../osmRoadsClient.js';

// Croqui de acesso: vias do OSM em torno da AOI (UTM da AOI), AOI destacada, escala e norte.
// Retorna SVG autônomo (viewBox em unidades de ~0,1 mm) para uso no PDF e para exportar em PNG.

const STYLE: Record<RoadClass, { color: string; width: number }> = {
	major: { color: '#B45309', width: 2.4 },
	secondary: { color: '#475569', width: 1.6 },
	local: { color: '#94A3B8', width: 1.0 },
	track: { color: '#B6BDC8', width: 0.8 },
};
const ORDER: RoadClass[] = ['track', 'local', 'secondary', 'major'];
const SCALE_STEPS_M = [500, 1000, 2000, 2500, 5000, 10000];
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Meia-largura do croqui: 6× a maior dimensão da AOI, entre 3 e 8 km
export function accessSketchHalfSizeM(aoiBoundsUtm: [number, number, number, number]): number {
	const dim = Math.max(aoiBoundsUtm[2] - aoiBoundsUtm[0], aoiBoundsUtm[3] - aoiBoundsUtm[1]);
	return Math.min(8000, Math.max(3000, dim * 6));
}

export function accessSketchBboxUtm(aoiBoundsUtm: [number, number, number, number]): [number, number, number, number] {
	const h = accessSketchHalfSizeM(aoiBoundsUtm);
	const cE = (aoiBoundsUtm[0] + aoiBoundsUtm[2]) / 2;
	const cN = (aoiBoundsUtm[1] + aoiBoundsUtm[3]) / 2;
	return [cE - h, cN - h, cE + h, cN + h];
}

export function renderAccessSketchSvg(input: {
	roads: readonly OsmRoad[] | null;
	bboxUtm: [number, number, number, number];
	utmSrid: number;
	aoiRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>;
	widthMm: number;
	heightMm: number;
}): string {
	const { widthMm: Wm, heightMm: Hm } = input;
	const S = 10; // unidades por mm
	const W = Wm * S;
	const H = Hm * S;
	const [e0, n0, e1, n1] = input.bboxUtm;
	const crs = `EPSG:${input.utmSrid}`;
	// quadrado centrado dentro do retângulo disponível
	const side = Math.min(W, H);
	const ox = (W - side) / 2;
	const oy = (H - side) / 2;
	const toXY = (lon: number, lat: number): [number, number] => {
		const [e, n] = projectCoords('EPSG:4674', crs, lon, lat);
		return [ox + ((e - e0) / (e1 - e0)) * side, oy + ((n1 - n) / (n1 - n0)) * side];
	};

	let roadsSvg = '';
	const labels: string[] = [];
	if (input.roads) {
		const seenRef = new Set<string>();
		for (const cls of ORDER) {
			const st = STYLE[cls];
			const d = input.roads
				.filter((r) => r.cls === cls)
				.map((r) => r.coords.map(([lon, lat], i) => { const [x, y] = toXY(lon, lat); return `${i === 0 ? 'M' : 'L'}${x.toFixed(0)} ${y.toFixed(0)}`; }).join(' '))
				.join(' ');
			if (d) roadsSvg += `<path d="${d}" fill="none" stroke="${st.color}" stroke-width="${st.width * S * 0.18}" stroke-linecap="round" stroke-linejoin="round"/>`;
		}
		for (const r of input.roads) {
			if (!r.ref || r.cls === 'track' || seenRef.has(r.ref)) continue;
			const mid = r.coords[Math.floor(r.coords.length / 2)]!;
			const [x, y] = toXY(mid[0], mid[1]);
			if (x < ox + 40 || x > ox + side - 40 || y < oy + 40 || y > oy + side - 40) continue;
			seenRef.add(r.ref);
			labels.push(`<text x="${x.toFixed(0)}" y="${y.toFixed(0)}" font-size="${S * 2.1}" text-anchor="middle" fill="#7C2D12" paint-order="stroke" stroke="#fff" stroke-width="${S * 0.5}" font-weight="700">${esc(r.ref)}</text>`);
			if (labels.length >= 8) break;
		}
	}

	const aoiPath = input.aoiRings4674
		.map((ring) => ring.map(([lon, lat], i) => { const [x, y] = toXY(lon, lat); return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`; }).join(' ') + ' Z')
		.join(' ');
	const cx = ox + side / 2;
	const cy = oy + side / 2;

	const widthM = e1 - e0;
	const barM = [...SCALE_STEPS_M].reverse().find((s) => s <= widthM * 0.3) ?? SCALE_STEPS_M[0]!;
	const barPx = (barM / widthM) * side;
	const bx = ox + S * 2.5;
	const by = oy + side - S * 5;
	const barLabel = barM >= 1000 ? `${barM / 1000} km` : `${barM} m`;
	const unavailable = input.roads === null
		? `<text x="${W / 2}" y="${H / 2}" font-size="${S * 2.6}" text-anchor="middle" fill="#64748B">Base viária (OpenStreetMap) indisponível no momento.</text>`
		: input.roads.length === 0
			? `<text x="${W / 2}" y="${H / 2 + S * 8}" font-size="${S * 2.4}" text-anchor="middle" fill="#64748B">Sem vias mapeadas no OpenStreetMap nesta área.</text>`
			: '';

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${Wm}mm" height="${Hm}mm" style="font-family:'Liberation Sans',Arial,sans-serif;display:block">` +
		`<rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/><rect x="${ox}" y="${oy}" width="${side}" height="${side}" fill="#F8FAFC" stroke="#94A3B8" stroke-width="${S * 0.15}"/>` +
		`<clipPath id="cq"><rect x="${ox}" y="${oy}" width="${side}" height="${side}"/></clipPath><g clip-path="url(#cq)">${roadsSvg}${labels.join('')}` +
		`<path d="${aoiPath}" fill="#E11D48" fill-opacity=".55" stroke="#BE123C" stroke-width="${S * 0.3}"/><circle cx="${cx}" cy="${cy}" r="${S * 2.6}" fill="none" stroke="#BE123C" stroke-width="${S * 0.3}"/></g>` +
		unavailable +
		`<rect x="${bx}" y="${by}" width="${barPx / 2}" height="${S * 0.9}" fill="#000"/><rect x="${bx + barPx / 2}" y="${by}" width="${barPx / 2}" height="${S * 0.9}" fill="#fff" stroke="#000" stroke-width="${S * 0.12}"/>` +
		`<text x="${bx}" y="${by - S * 0.5}" font-size="${S * 1.9}">0</text><text x="${bx + barPx}" y="${by - S * 0.5}" font-size="${S * 1.9}" text-anchor="end">${barLabel}</text>` +
		`<path d="M${ox + side - S * 4} ${oy + S * 2} l${S * 1.3} ${S * 3.6} l${-S * 1.3} ${-S * 1} l${-S * 1.3} ${S * 1} Z" fill="#0F172A"/><text x="${ox + side - S * 4}" y="${oy + S * 7.6}" font-size="${S * 2}" text-anchor="middle" font-weight="700">N</text>` +
		`<text x="${ox + side - S * 1}" y="${oy + side - S * 1.2}" font-size="${S * 1.6}" text-anchor="end" fill="#475569">© Colaboradores do OpenStreetMap (ODbL)</text></svg>`;
}
