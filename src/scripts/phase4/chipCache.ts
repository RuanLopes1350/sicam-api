// Guarda em disco as bandas (vermelho, infravermelho, SCL e, quando pedidas, azul, verde e SWIR) de T0 e T1 de cada recorte, para a classificação e o
// ajuste dos limiares rodarem sem rede. Uma pasta por recorte, com meta.json e arquivos binários.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChipSpec } from './labelTypes.js';

export interface SceneBandsLite {
	red: Float32Array;
	nir: Float32Array;
	scl: Uint8Array;
	// Só para as folhas de conferência (imagem em cores); a classificação não usa
	blue?: Float32Array;
	green?: Float32Array;
	// Infravermelho de ondas curtas (B11 e B12), usado no treino do modelo; só existe nos recortes baixados com `--swir`
	swir1?: Float32Array;
	swir2?: Float32Array;
}

export interface ChosenScene {
	provider: string;
	collection: string;
	itemIds: string[];
	acquiredAt: string;
	aoiCloudPct: number;
	aoiCoveragePct: number;
}

export interface ChipMeta {
	chip: ChipSpec;
	t0: ChosenScene;
	t1: ChosenScene;
	// Tamanho da grade (pixels de 10 m), para conferir ao recarregar
	pixelCount: number;
}

// Cena candidata como vem da busca (só os campos usados aqui)
export interface CandidateScene extends ChosenScene {
	candidateKey?: string;
}

export const MAX_CHIP_CLOUD_PCT = 20;
export const MIN_CHIP_COVERAGE_PCT = 95;

// Entre as cenas com pouca nuvem e boa cobertura do recorte, a mais limpa; empate vai para a de data mais próxima
export function pickBestScene(candidates: readonly CandidateScene[], targetDate: string): CandidateScene | null {
	const usable = candidates.filter(
		(scene) => scene.aoiCloudPct <= MAX_CHIP_CLOUD_PCT && scene.aoiCoveragePct >= MIN_CHIP_COVERAGE_PCT,
	);
	const distance = (scene: CandidateScene) => Math.abs(Date.parse(scene.acquiredAt) - Date.parse(targetDate));
	usable.sort((a, b) => a.aoiCloudPct - b.aoiCloudPct || distance(a) - distance(b));
	return usable[0] ?? null;
}

// O recorte guardado é o mesmo do pedido (mesmo centro, tamanho e data de imagem)?
export function sameChip(saved: ChipSpec, wanted: ChipSpec): boolean {
	return (
		saved.id === wanted.id &&
		saved.sideM === wanted.sideM &&
		saved.imageDate === wanted.imageDate &&
		saved.center[0] === wanted.center[0] &&
		saved.center[1] === wanted.center[1]
	);
}

export function chipDir(workDir: string, chipId: string): string {
	return path.join(workDir, 'cache', chipId);
}

function toBuffer(array: Float32Array | Uint8Array): Buffer {
	return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

export async function saveChip(workDir: string, meta: ChipMeta, t0: SceneBandsLite, t1: SceneBandsLite): Promise<void> {
	const dir = chipDir(workDir, meta.chip.id);
	await mkdir(dir, { recursive: true });
	for (const [label, bands] of [['t0', t0], ['t1', t1]] as const) {
		await writeFile(path.join(dir, `${label}_red.f32`), toBuffer(bands.red));
		await writeFile(path.join(dir, `${label}_nir.f32`), toBuffer(bands.nir));
		await writeFile(path.join(dir, `${label}_scl.u8`), toBuffer(bands.scl));
		if (bands.blue && bands.green) {
			await writeFile(path.join(dir, `${label}_blue.f32`), toBuffer(bands.blue));
			await writeFile(path.join(dir, `${label}_green.f32`), toBuffer(bands.green));
		}
		if (bands.swir1 && bands.swir2) {
			await writeFile(path.join(dir, `${label}_swir1.f32`), toBuffer(bands.swir1));
			await writeFile(path.join(dir, `${label}_swir2.f32`), toBuffer(bands.swir2));
		}
	}
	// O meta.json é gravado por último: só existe quando o recorte inteiro foi guardado
	await writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
}

async function loadFloats(file: string): Promise<Float32Array> {
	const bytes = await readFile(file);
	return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

async function loadBytes(file: string): Promise<Uint8Array> {
	const bytes = await readFile(file);
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// null quando o recorte ainda não foi guardado por inteiro
export async function loadChip(workDir: string, chipId: string): Promise<{ meta: ChipMeta; t0: SceneBandsLite; t1: SceneBandsLite } | null> {
	const dir = chipDir(workDir, chipId);
	let meta: ChipMeta;
	try {
		meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8')) as ChipMeta;
	} catch {
		return null;
	}
	const read = async (label: 't0' | 't1'): Promise<SceneBandsLite> => {
		const bands: SceneBandsLite = {
			red: await loadFloats(path.join(dir, `${label}_red.f32`)),
			nir: await loadFloats(path.join(dir, `${label}_nir.f32`)),
			scl: await loadBytes(path.join(dir, `${label}_scl.u8`)),
		};
		// Azul e verde existem só nos recortes guardados com as quatro bandas
		try {
			bands.blue = await loadFloats(path.join(dir, `${label}_blue.f32`));
			bands.green = await loadFloats(path.join(dir, `${label}_green.f32`));
		} catch {
			// recorte guardado só com vermelho, infravermelho e SCL
		}
		// SWIR existe só nos recortes baixados com `--swir`
		try {
			bands.swir1 = await loadFloats(path.join(dir, `${label}_swir1.f32`));
			bands.swir2 = await loadFloats(path.join(dir, `${label}_swir2.f32`));
		} catch {
			// recorte guardado sem SWIR
		}
		return bands;
	};
	return { meta, t0: await read('t0'), t1: await read('t1') };
}

// Caixa [oeste, sul, leste, norte] de um polígono GeoJSON (anel externo)
export function bboxOfPolygon(polygon: { coordinates: number[][][] }): [number, number, number, number] {
	const ring = polygon.coordinates[0]!;
	const lons = ring.map(([lon]) => lon!);
	const lats = ring.map(([, lat]) => lat!);
	return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
}
