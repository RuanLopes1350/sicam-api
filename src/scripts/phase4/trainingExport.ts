// Prepara os dados do treino do modelo (Fase 5): para cada recorte guardado, o rótulo pixel a pixel e a divisão
// treino, validação e teste. Aqui fica só a lógica; a leitura e a gravação em disco ficam em exportTraining.cli.ts.
import type { CanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { geometryMask } from './chipStats.js';
import type { ChipSpec, LabelPolygon } from './labelTypes.js';
import { boundsOf, cellKey, type LabelBox, splitOfCell } from './sampling.js';

// Valores do rótulo gravado em cada pixel
export const LABEL_NO_CHANGE = 0;
export const LABEL_CLEARED = 1;
// Pixel que o treino e a medição devem ignorar (desmatamento de um ano vizinho, cuja data é ambígua)
export const LABEL_IGNORE = 255;

const METERS_PER_DEGREE = 111_320;
// Folga em volta do recorte ao procurar polígonos vizinhos, em graus (cerca de 220 m)
const NEARBY_MARGIN_DEG = 0.002;

export interface LabelWithBox {
	label: LabelPolygon;
	box: LabelBox;
}

// Calcula uma vez a caixa de cada polígono, para achar depressa os que caem perto de um recorte
export function withBoxes(labels: readonly LabelPolygon[]): LabelWithBox[] {
	return labels.map((label) => ({ label, box: boundsOf(label.geometry) }));
}

// Polígonos cuja caixa encosta no recorte (a caixa do recorte é calculada em graus a partir do centro e do lado)
export function labelsNearChip(items: readonly LabelWithBox[], center: [number, number], sideM: number): LabelPolygon[] {
	const [lon, lat] = center;
	const halfLat = sideM / 2 / METERS_PER_DEGREE + NEARBY_MARGIN_DEG;
	const halfLon = sideM / 2 / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180)) + NEARBY_MARGIN_DEG;
	return items
		.filter(({ box }) => box.east >= lon - halfLon && box.west <= lon + halfLon && box.north >= lat - halfLat && box.south <= lat + halfLat)
		.map(({ label }) => label);
}

// Rótulo de cada pixel do recorte:
// - desmatamento do mesmo ano do recorte: LABEL_CLEARED;
// - desmatamento do ano anterior ou do seguinte: LABEL_IGNORE (a data do PRODES é a da detecção, então ele pode
//   ter acontecido dentro ou fora do intervalo entre as duas imagens);
// - todo o resto: LABEL_NO_CHANGE (inclusive desmatamento de outros anos, que não mudou entre as duas imagens).
export function buildTrainingLabel(grid: CanonicalGrid, chipYear: number | null, nearby: readonly LabelPolygon[]): Uint8Array {
	const label = new Uint8Array(grid.pixelCount).fill(LABEL_NO_CHANGE);
	if (chipYear === null) {
		return label;
	}

	// Primeiro os vizinhos (ignorar); depois o ano do recorte, que vence onde os dois se sobrepõem
	for (const polygon of nearby.filter((item) => Math.abs(item.year - chipYear) === 1)) {
		const mask = geometryMask(polygon.geometry, grid);
		for (let i = 0; i < mask.length; i++) {
			if (mask[i] === 1) label[i] = LABEL_IGNORE;
		}
	}
	for (const polygon of nearby.filter((item) => item.year === chipYear)) {
		const mask = geometryMask(polygon.geometry, grid);
		for (let i = 0; i < mask.length; i++) {
			if (mask[i] === 1) label[i] = LABEL_CLEARED;
		}
	}
	return label;
}

export type TrainingPartition = 'train' | 'val' | 'test';

// Treino, validação ou teste. O teste é o mesmo da Fase 4 (mesma semente e mesma célula de 5 km). A validação sai do
// treino, também por célula (com outra semente), para escolher o limiar sem olhar o teste.
export function trainingPartitionOf(chip: ChipSpec, seed: number, cellKm = 5): TrainingPartition {
	if (chip.split === 'test') {
		return 'test';
	}
	return splitOfCell(cellKey(chip.center, cellKm), seed + 1) === 'test' ? 'val' : 'train';
}
