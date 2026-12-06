import type { SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import { isEquivalentUtmZone } from '../projRegistry.js';
import { LANDSAT_WHITELISTED_HOSTS, type LandsatScene, signLandsatHref } from '../landsatClient.js';
import { type CanonicalGrid, colToCenterE, rowToCenterN } from './canonicalGrid.js';
import { readBandWindow, sampleNearestValue } from './cogBandReader.js';
import type { ForestCoverResult } from './forestCover.js';
import { createLatticeRowProjector } from './gridProjector.js';

// Landsat Collection 2 Level-2: reflectância de superfície = DN * 0,0000275 - 0,2
const SR_SCALE = 0.0000275;
const SR_OFFSET = -0.2;

export function landsatReflectance(dn: number): number {
	if (!Number.isFinite(dn) || dn <= 0) return Number.NaN;
	const v = dn * SR_SCALE + SR_OFFSET;
	return v > 0 && v <= 1.2 ? v : Number.NaN;
}

// QA_PIXEL: bit0 fill, bit1 nuvem dilatada, bit2 cirrus, bit3 nuvem, bit4 sombra de nuvem, bit5 neve
export function isLandsatQaClean(qa: number): boolean {
	if (!Number.isFinite(qa) || qa === 0) return false;
	const q = Math.trunc(qa);
	const BAD = 0b111111; // fill | dilated | cirrus | cloud | shadow | snow
	return (q & BAD) === 0;
}

// Máscara de mata (mesma convenção do Sentinel: 0 inválido, 1 sem mata, 2 mata) na grade canônica de 10 m,
// amostrando o Landsat de 30 m por vizinho mais próximo. Mesmo critério de NDVI (`ndviForestMin`).
export type LandsatForestResult = ForestCoverResult & {
	// Cor verdadeira na grade canônica (width*height*3, RGB), apenas quando `renderRgb`
	rgb?: Uint8Array;
};

// Estiramento fixo e determinístico da reflectância visível (floresta ~0,03; solo exposto/urbano ~0,15-0,25)
const RGB_LOW = 0.01;
const RGB_HIGH = 0.2;
const RGB_INV_GAMMA = 1 / 1.8;
function reflectanceToByte(refl: number): number {
	if (Number.isNaN(refl)) return 0;
	const n = Math.min(1, Math.max(0, (refl - RGB_LOW) / (RGB_HIGH - RGB_LOW)));
	return Math.round(255 * n ** RGB_INV_GAMMA);
}

export async function readLandsatForest(params: {
	grid: CanonicalGrid;
	aoiMask: Uint8Array;
	scene: LandsatScene;
	token: string;
	ndviForestMin: number;
	renderRgb?: boolean;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<LandsatForestResult> {
	const { grid, aoiMask, scene, token, ndviForestMin } = params;
	const safeFetchOptions: SafeFetchOptions = {
		timeoutMs: 25_000,
		...params.safeFetchOptions,
		allowedHosts: LANDSAT_WHITELISTED_HOSTS,
	};
	const utmCrs = `EPSG:${grid.utmSrid}`;
	const eMid = (grid.e0 + grid.e1) / 2;
	const nMid = (grid.n0 + grid.n1) / 2;
	const boundaryPointsUtm: ReadonlyArray<[number, number]> = [
		[grid.e0, grid.n0], [grid.e1, grid.n0], [grid.e1, grid.n1], [grid.e0, grid.n1],
		[eMid, grid.n0], [grid.e1, nMid], [eMid, grid.n1], [grid.e0, nMid],
	];
	// O item raw só é usado como contexto de CRS quando o GeoTIFF não traz GeoKeys
	const item = { id: scene.id, properties: { 'proj:epsg': scene.epsg } } as never;
	const read = (href: string, fallback: string) =>
		readBandWindow({
			href: signLandsatHref(href, token),
			utmCrs,
			tileCrsFallback: fallback,
			sirgasUtmSrid: grid.utmSrid,
			boundaryPointsUtm,
			item,
			provider: 'aws_earth_search',
			safeFetchOptions,
		});

	const fallbackCrs = scene.epsg ? `EPSG:${scene.epsg}` : 'EPSG:4326';
	const qaRead = await read(scene.qaHref, fallbackCrs);
	const forestMask = new Uint8Array(grid.pixelCount);
	if (!qaRead) {
		return { aoiTotalPixels: countAoi(aoiMask), validPixels: 0, forestPixels: 0, forestCoverPct: 0, validPct: 0, forestMask };
	}
	const [redRead, nirRead] = await Promise.all([read(scene.redHref, qaRead.tileCrs), read(scene.nirHref, qaRead.tileCrs)]);
	if (!redRead || !nirRead) {
		throw new Error(`Bandas ópticas Landsat ilegíveis para ${scene.id}.`);
	}

	const sameUtm = isEquivalentUtmZone(grid.utmSrid, redRead.tileCrs);
	const rowProjector = sameUtm ? null : createLatticeRowProjector(grid, utmCrs, redRead.tileCrs);
	const txRow = new Float64Array(grid.width);
	const tyRow = new Float64Array(grid.width);

	let aoiTotal = 0;
	let valid = 0;
	let forest = 0;
	for (let r = 0; r < grid.height; r++) {
		const nCenter = rowToCenterN(grid, r);
		rowProjector?.fillRow(r, txRow, tyRow);
		for (let c = 0; c < grid.width; c++) {
			const idx = r * grid.width + c;
			if (aoiMask[idx] !== 1) continue;
			aoiTotal++;
			const tx = rowProjector ? txRow[c]! : colToCenterE(grid, c);
			const ty = rowProjector ? tyRow[c]! : nCenter;
			if (!isLandsatQaClean(sampleNearestValue(qaRead.sampled, tx, ty))) continue;
			const red = landsatReflectance(sampleNearestValue(redRead.sampled, tx, ty));
			const nir = landsatReflectance(sampleNearestValue(nirRead.sampled, tx, ty));
			if (Number.isNaN(red) || Number.isNaN(nir)) continue;
			valid++;
			if ((nir - red) / (nir + red + 1e-6) >= ndviForestMin) {
				forest++;
				forestMask[idx] = 2;
			} else {
				forestMask[idx] = 1;
			}
		}
	}
	let rgb: Uint8Array | undefined;
	if (params.renderRgb && scene.greenHref && scene.blueHref) {
		try {
			const [greenRead, blueRead] = await Promise.all([read(scene.greenHref, qaRead.tileCrs), read(scene.blueHref, qaRead.tileCrs)]);
			if (greenRead && blueRead) {
				rgb = new Uint8Array(grid.pixelCount * 3);
				for (let r = 0; r < grid.height; r++) {
					const nCenter = rowToCenterN(grid, r);
					rowProjector?.fillRow(r, txRow, tyRow);
					for (let c = 0; c < grid.width; c++) {
						const tx = rowProjector ? txRow[c]! : colToCenterE(grid, c);
						const ty = rowProjector ? tyRow[c]! : nCenter;
						const o = (r * grid.width + c) * 3;
						rgb[o] = reflectanceToByte(landsatReflectance(sampleNearestValue(redRead.sampled, tx, ty)));
						rgb[o + 1] = reflectanceToByte(landsatReflectance(sampleNearestValue(greenRead.sampled, tx, ty)));
						rgb[o + 2] = reflectanceToByte(landsatReflectance(sampleNearestValue(blueRead.sampled, tx, ty)));
					}
				}
			}
		} catch {
			rgb = undefined; // miniatura é opcional; a medição de mata segue valendo
		}
	}
	const round2 = (v: number) => Number(v.toFixed(2));
	return {
		rgb,
		aoiTotalPixels: aoiTotal,
		validPixels: valid,
		forestPixels: forest,
		forestCoverPct: valid > 0 ? round2((forest / valid) * 100) : 0,
		validPct: aoiTotal > 0 ? round2((valid / aoiTotal) * 100) : 0,
		forestMask,
	};
}

function countAoi(mask: Uint8Array): number {
	let n = 0;
	for (let i = 0; i < mask.length; i++) if (mask[i] === 1) n++;
	return n;
}
