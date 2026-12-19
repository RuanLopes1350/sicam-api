// Carrega da pasta de trabalho os recortes com as bandas guardadas e a geometria de referência de cada um.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { loadChip } from './chipCache.js';
import { isStableForest, meanNdviInAoi } from './chipStats.js';
import { chipPolygon4674 } from './chips.js';
import type { ChipSpec, LabelPolygon } from './labelTypes.js';
import type { LoadedChip } from './tune.js';
import { readJson } from './workDir.js';

// NDVI médio mínimo, nas duas datas, para um controle negativo valer como mata estável
export const STABLE_FOREST_MIN_NDVI = 0.65;

export interface LoadedSample {
	chips: LoadedChip[];
	// Recortes da amostra sem imagens guardadas (sem cena utilizável ou erro na leitura)
	missing: string[];
	// Controles negativos que não eram mata estável (NDVI baixo) e por isso saíram
	notStable: string[];
}

// Polígonos de referência por id, lendo só o que a amostra pede
export async function loadReferences(dir: string, wantedIds: ReadonlySet<string>): Promise<Map<string, LabelPolygon['geometry']>> {
	const found = new Map<string, LabelPolygon['geometry']>();
	const files = (await readdir(path.join(dir, 'labels'))).filter((name) => name.endsWith('.json'));
	for (const name of files) {
		for (const label of await readJson<LabelPolygon[]>(path.join(dir, 'labels', name))) {
			if (wantedIds.has(label.id)) {
				found.set(label.id, label.geometry);
			}
		}
	}
	return found;
}

export async function loadSample(dir: string, split?: 'train' | 'test'): Promise<LoadedSample> {
	const specs = (await readJson<ChipSpec[]>(path.join(dir, 'chips.json'))).filter((chip) => !split || chip.split === split);
	const references = await loadReferences(dir, new Set(specs.flatMap((chip) => (chip.labelId ? [chip.labelId] : []))));
	const result: LoadedSample = { chips: [], missing: [], notStable: [] };

	for (const spec of specs) {
		const saved = await loadChip(dir, spec.id);
		const reference = spec.labelId ? (references.get(spec.labelId) ?? null) : null;
		if (!saved || (spec.kind === 'positive' && !reference)) {
			result.missing.push(spec.id);
			continue;
		}
		if (spec.kind === 'negative') {
			const grid = createCanonicalGrid(chipPolygon4674(spec.center, spec.sideM, spec.utmSrid) as never, spec.utmSrid);
			const mask = buildCanonicalAoiMask(grid);
			if (!isStableForest(meanNdviInAoi(saved.t0, mask), meanNdviInAoi(saved.t1, mask), STABLE_FOREST_MIN_NDVI)) {
				result.notStable.push(spec.id);
				continue;
			}
		}
		result.chips.push({ meta: saved.meta, t0: saved.t0, t1: saved.t1, reference });
	}
	return result;
}

export type ReviewVerdict = 'certo' | 'errado' | 'duvida' | 'sem resposta';

// Recortes que a conferência marcou como "errado" ou "dúvida": ficam fora da medição "só com rótulos conferidos"
export function excludedByReview(verdicts: Readonly<Record<string, ReviewVerdict>>): Set<string> {
	return new Set(Object.entries(verdicts).filter(([, verdict]) => verdict === 'errado' || verdict === 'duvida').map(([id]) => id));
}
