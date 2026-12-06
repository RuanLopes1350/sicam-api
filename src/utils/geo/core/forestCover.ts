import { classifySclPixel } from '../sclAnalyzer.js';
import type { CanonicalSceneBands } from './cogBandReader.js';

export interface ForestCoverResult {
	aoiTotalPixels: number;
	validPixels: number;
	forestPixels: number;
	// % de pixels válidos (sem nuvem/NoData) com NDVI >= ndviForestMin
	forestCoverPct: number;
	// % da AOI efetivamente observada (válida) - evita concluir "sem mata" com 80% de nuvem
	validPct: number;
	// Máscara por pixel da grade canônica: 0 = fora da AOI/inválido (nuvem, NoData), 1 = válido sem mata, 2 = mata
	forestMask: Uint8Array;
}

// Mesma fórmula e limiar de mata (`ndviForestMin`) do classificador multitemporal (RN-03),
// para que "tinha mata" e "desmatamento" usem exatamente o mesmo critério.
export function computeForestCover(params: {
	scene: Pick<CanonicalSceneBands, 'red' | 'nir' | 'scl'>;
	aoiMask: Uint8Array;
	ndviForestMin: number;
}): ForestCoverResult {
	const { scene, aoiMask, ndviForestMin } = params;
	let aoiTotalPixels = 0;
	let validPixels = 0;
	let forestPixels = 0;
	const forestMask = new Uint8Array(aoiMask.length);

	for (let i = 0; i < aoiMask.length; i++) {
		if (aoiMask[i] !== 1) continue;
		aoiTotalPixels++;
		if (classifySclPixel(scene.scl[i]!) !== 'clean') continue;
		const red = scene.red[i]!;
		const nir = scene.nir[i]!;
		if (Number.isNaN(red) || Number.isNaN(nir)) continue;
		validPixels++;
		if ((nir - red) / (nir + red + 1e-6) >= ndviForestMin) {
			forestPixels++;
			forestMask[i] = 2;
		} else {
			forestMask[i] = 1;
		}
	}

	const round2 = (v: number) => Number(v.toFixed(2));
	return {
		aoiTotalPixels,
		validPixels,
		forestPixels,
		forestCoverPct: validPixels > 0 ? round2((forestPixels / validPixels) * 100) : 0,
		validPct: aoiTotalPixels > 0 ? round2((validPixels / aoiTotalPixels) * 100) : 0,
		forestMask,
	};
}

// Pixels sem mata na referência (C) e, deles, quantos eram mata no ano analisado.
export function clearedAreaPixels(referenceMask: Uint8Array): number {
	let n = 0;
	for (let i = 0; i < referenceMask.length; i++) if (referenceMask[i] === 1) n++;
	return n;
}

export function forestInClearedPixels(referenceMask: Uint8Array, yearMask: Uint8Array): number {
	let n = 0;
	for (let i = 0; i < referenceMask.length; i++) if (referenceMask[i] === 1 && yearMask[i] === 2) n++;
	return n;
}
