// Amostragem da Fase 4: escolhe, com semente fixa, os polígonos de referência e os controles de mata estável.
// A divisão treino/teste é decidida pela célula de 5 km do centro, antes de qualquer resultado, para áreas
// vizinhas não ficarem uma no treino e outra no teste (vazamento).
import type { ChipSpec, GeoJsonGeometry, LabelPolygon, SampleSplit, SizeStratum } from './labelTypes.js';
import { utmSridForLon } from './chips.js';

const METERS_PER_DEGREE = 111_320;
// Um terço das células vai para o teste final
const TEST_FRACTION = 1 / 3;

// Gerador pseudoaleatório com semente: o mesmo número de semente dá sempre a mesma sequência de valores entre 0 e 1.
// É o algoritmo conhecido como "mulberry32" (poucas linhas de contas com deslocamento de bits, que só embaralham o número).
// Não troque o algoritmo: a amostra da Fase 4 já foi medida com ele, e outro algoritmo sortearia outras áreas.
export function createRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

// Embaralha uma cópia (Fisher-Yates)
export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[copy[i], copy[j]] = [copy[j]!, copy[i]!];
	}
	return copy;
}

export function stratumOf(areaHa: number): SizeStratum {
	if (areaHa < 10) return '6-10 ha';
	if (areaHa < 20) return '10-20 ha';
	if (areaHa < 50) return '20-50 ha';
	return '50 ha ou mais';
}

export interface LabelBox {
	west: number;
	south: number;
	east: number;
	north: number;
}

// Menor caixa que contém todos os pontos da geometria
export function boundsOf(geometry: GeoJsonGeometry): LabelBox {
	const box: LabelBox = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
	const visit = (node: unknown): void => {
		if (Array.isArray(node) && typeof node[0] === 'number') {
			const [lon, lat] = node as [number, number];
			box.west = Math.min(box.west, lon);
			box.east = Math.max(box.east, lon);
			box.south = Math.min(box.south, lat);
			box.north = Math.max(box.north, lat);
			return;
		}
		for (const child of node as unknown[]) {
			visit(child);
		}
	};
	visit(geometry.coordinates);
	return box;
}

// Centro da caixa que contém a geometria, [lon, lat]
export function centerOf(geometry: GeoJsonGeometry): [number, number] {
	const box = boundsOf(geometry);
	return [(box.west + box.east) / 2, (box.south + box.north) / 2];
}

const MIN_CHIP_SIDE_M = 600;
const MAX_CHIP_SIDE_M = 2000;
const SIDE_STEP_M = 100;
// Folga em volta do polígono inteiro
const CHIP_MARGIN = 1.25;

// Partes (polígonos) de uma geometria, cada uma como geometria própria
function partsOf(geometry: GeoJsonGeometry): GeoJsonGeometry[] {
	return geometry.type === 'Polygon'
		? [geometry]
		: (geometry.coordinates as unknown[]).map((part) => ({ type: 'Polygon' as const, coordinates: part }));
}

// Extensão da caixa em metros (largura e altura), em projeção plana local
function extentM(box: LabelBox): number {
	const midLat = (box.south + box.north) / 2;
	const widthM = (box.east - box.west) * METERS_PER_DEGREE * Math.cos((midLat * Math.PI) / 180);
	const heightM = (box.north - box.south) * METERS_PER_DEGREE;
	return Math.max(widthM, heightM);
}

// Centro e lado do recorte de um polígono de referência. Se o polígono inteiro cabe em 2 km, o recorte o contém todo
// (com folga). Se não cabe (polígono grande ou de várias partes espalhadas), o recorte vai na maior parte, com 2 km.
export function chipFrameFor(geometry: GeoJsonGeometry): { center: [number, number]; sideM: number } {
	const whole = boundsOf(geometry);
	const wanted = Math.ceil((extentM(whole) * CHIP_MARGIN) / SIDE_STEP_M) * SIDE_STEP_M;
	if (wanted <= MAX_CHIP_SIDE_M) {
		return { center: [(whole.west + whole.east) / 2, (whole.south + whole.north) / 2], sideM: Math.max(MIN_CHIP_SIDE_M, wanted) };
	}
	const largest = partsOf(geometry)
		.map((part) => boundsOf(part))
		.sort((a, b) => extentM(b) - extentM(a))[0]!;
	return { center: [(largest.west + largest.east) / 2, (largest.south + largest.north) / 2], sideM: MAX_CHIP_SIDE_M };
}

// Célula de grade aproximada de `cellKm` quilômetros (em graus, corrigida pela latitude)
export function cellKey(center: [number, number], cellKm: number): string {
	const [lon, lat] = center;
	const latStep = (cellKm * 1000) / METERS_PER_DEGREE;
	const lonStep = latStep / Math.max(0.1, Math.cos((lat * Math.PI) / 180));
	return `${Math.floor(lon / lonStep)}_${Math.floor(lat / latStep)}`;
}

// Transforma um texto e a semente num número entre 0 e 1, sempre o mesmo para o mesmo texto (algoritmo FNV-1a:
// para cada letra, mistura o código dela no número e multiplica por um primo). Serve para decidir treino ou teste.
// Como no sorteio acima, não troque o algoritmo: a divisão treino e teste já medida depende dele.
function hash01(text: string, seed: number): number {
	let hash = 2_166_136_261 ^ seed;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16_777_619) >>> 0;
	}
	return hash / 4_294_967_296;
}

export function splitOfCell(key: string, seed: number): SampleSplit {
	return hash01(key, seed) < TEST_FRACTION ? 'test' : 'train';
}

export interface SampleOptions {
	years: readonly number[];
	// Máximo de polígonos por faixa de tamanho
	perStratum: number;
	seed: number;
	cellKm: number;
}

// Positivos: sorteia por faixa de tamanho, no máximo um por célula e sem deixar um ano dominar a faixa
export function sampleLabels(labels: readonly LabelPolygon[], options: SampleOptions): ChipSpec[] {
	const rng = createRng(options.seed);
	const usable = labels.filter((label) => label.imageDate !== null && options.years.includes(label.year));
	const perYearCap = Math.max(1, Math.ceil((options.perStratum / options.years.length) * 2));
	const chips: ChipSpec[] = [];
	const usedCells = new Set<string>();

	const strata: SizeStratum[] = ['6-10 ha', '10-20 ha', '20-50 ha', '50 ha ou mais'];
	for (const stratum of strata) {
		const candidates = shuffled(
			usable.filter((label) => stratumOf(label.areaHa) === stratum),
			rng,
		);
		const perYear = new Map<number, number>();
		let picked = 0;
		for (const label of candidates) {
			if (picked >= options.perStratum) break;
			const { center, sideM } = chipFrameFor(label.geometry);
			const cell = cellKey(center, options.cellKm);
			if (usedCells.has(cell) || (perYear.get(label.year) ?? 0) >= perYearCap) continue;

			usedCells.add(cell);
			perYear.set(label.year, (perYear.get(label.year) ?? 0) + 1);
			picked++;
			chips.push({
				id: `pos-${label.id.slice(0, 8)}`,
				kind: 'positive',
				split: splitOfCell(cell, options.seed),
				stratum,
				year: label.year,
				imageDate: label.imageDate,
				center,
				sideM,
				utmSrid: utmSridForLon(center[0]),
				labelId: label.id,
			});
		}
	}
	return chips;
}

// Distância em metros do ponto até a caixa (0 se estiver dentro), em projeção plana local
function distanceToBoxM(point: [number, number], box: LabelBox): number {
	const [lon, lat] = point;
	const metersPerLon = METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
	const dx = Math.max(box.west - lon, 0, lon - box.east) * metersPerLon;
	const dy = Math.max(box.south - lat, 0, lat - box.north) * METERS_PER_DEGREE;
	return Math.hypot(dx, dy);
}

export interface NegativeOptions {
	count: number;
	seed: number;
	cellKm: number;
	// Distância mínima, em metros, entre a borda do recorte e qualquer polígono de desmatamento
	minGapM: number;
	sideM: number;
	// Faixa de distância do positivo de onde sai o sorteio, em metros
	minOffsetM: number;
	maxOffsetM: number;
}

// Negativos: pontos a alguns quilômetros de um positivo, longe de qualquer desmatamento conhecido.
// Depois de baixar as imagens, só ficam os que realmente eram mata nas duas datas.
export function sampleNegatives(positives: readonly ChipSpec[], labels: readonly LabelPolygon[], options: NegativeOptions): ChipSpec[] {
	const rng = createRng(options.seed + 1);
	const boxes = labels.map((label) => boundsOf(label.geometry));
	const negatives: ChipSpec[] = [];
	const usedCells = new Set(positives.map((chip) => cellKey(chip.center, options.cellKm)));
	const need = options.sideM / 2 + options.minGapM;

	for (const anchor of shuffled(positives, rng)) {
		if (negatives.length >= options.count) break;
		// Algumas tentativas por âncora: o ponto sorteado pode cair perto de desmatamento
		for (let attempt = 0; attempt < 12; attempt++) {
			const angle = rng() * 2 * Math.PI;
			const distance = options.minOffsetM + rng() * (options.maxOffsetM - options.minOffsetM);
			const lat = anchor.center[1] + (Math.sin(angle) * distance) / METERS_PER_DEGREE;
			const lon = anchor.center[0] + (Math.cos(angle) * distance) / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180));
			const center: [number, number] = [lon, lat];
			const cell = cellKey(center, options.cellKm);
			if (usedCells.has(cell) || boxes.some((box) => distanceToBoxM(center, box) < need)) continue;

			usedCells.add(cell);
			negatives.push({
				// O id vem da posição: uma nova amostra não reaproveita por engano as imagens guardadas de outro ponto
				id: `neg-${lon.toFixed(4)}_${lat.toFixed(4)}`,
				kind: 'negative',
				split: splitOfCell(cell, options.seed),
				stratum: null,
				year: anchor.year,
				imageDate: anchor.imageDate,
				center,
				sideM: options.sideM,
				utmSrid: utmSridForLon(lon),
				labelId: null,
			});
			break;
		}
	}
	return negatives;
}
