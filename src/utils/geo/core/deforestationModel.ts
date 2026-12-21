import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type * as OrtTypes from 'onnxruntime-node';
import { DomainError } from '../../helpers/domainError.js';
import { classifySclPixel } from '../sclAnalyzer.js';
import type { CanonicalSceneBands } from './cogBandReader.js';

// Rede neural que aponta, pixel a pixel, a chance de ter havido desmatamento entre T0 e T1.
// Treinada em Python (pasta ml do repositório), exportada para ONNX e executada aqui em CPU, sem GPU.
// A entrada é montada EXATAMENTE como no treino (ml/sicam_ml/tensores.py): se mudar lá, mude aqui.

// O ONNX Runtime só é carregado quando um modelo é de fato usado. Com o modelo desligado (o padrão), a biblioteca
// nativa nem entra na memória, e o worker sobe mesmo numa máquina onde ela não carregue.
let onnxRuntime: Promise<typeof OrtTypes> | null = null;
export function loadOnnxRuntime(): Promise<typeof OrtTypes> {
	onnxRuntime ??= import('onnxruntime-node');
	return onnxRuntime;
}

export const MODEL_FILE_NAME = 'modelo_rede.onnx';
export const MODEL_META_FILE_NAME = 'modelo_rede_meta.json';

// Seis bandas por data, na mesma ordem do treino
const BAND_COUNT = 6;
// 6 bandas de T0, 6 de T1, 6 diferenças (T1 menos T0) e a máscara de pixel válido
const INPUT_CHANNELS = BAND_COUNT * 3 + 1;
// A rede reduz o tamanho três vezes pela metade: altura e largura precisam ser múltiplos de 8
const SIZE_MULTIPLE = 8;
// Lado do bloco processado por vez (limita a memória).
const TILE_SIZE = 512;
// Faixa de contexto lida a mais em volta de cada bloco. A rede enxerga cerca de 89 pixels (44 para cada lado),
// então 48 faz o resultado em blocos ser praticamente igual ao do recorte inteiro. Menos que isso deixa marcas nas emendas.
const TILE_OVERLAP = 48;

export interface DeforestationModelMeta {
	sha256: string;
	threshold: number;
	normalization: { mean: number[]; std: number[] };
}

export interface LoadedDeforestationModel {
	session: OrtTypes.InferenceSession;
	meta: DeforestationModelMeta;
}

export interface ModelRunSummary {
	modelSha256: string;
	threshold: number;
}

type ModelSceneBands = Pick<CanonicalSceneBands, 'blue' | 'green' | 'red' | 'nir' | 'scl'> & {
	swir1: Float32Array;
	swir2: Float32Array;
};

function sha256OfBytes(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function parseMeta(rawText: string): DeforestationModelMeta {
	const parsed = JSON.parse(rawText) as {
		sha256: string;
		limiar: number;
		canais_de_entrada: number;
		normalizacao: { mean: number[]; std: number[] };
	};
	const { mean, std } = parsed.normalizacao;
	if (parsed.canais_de_entrada !== INPUT_CHANNELS || mean.length !== BAND_COUNT * 3 || std.length !== BAND_COUNT * 3) {
		throw new DomainError(
			'ERR_INTERNAL_SERVER_ERROR',
			'O modelo de desmatamento não tem o formato esperado de entrada (19 canais, 18 normalizados).',
		);
	}
	return { sha256: parsed.sha256, threshold: parsed.limiar, normalization: { mean, std } };
}

// Lê o modelo da pasta e confere o SHA-256 do arquivo contra o registrado ao exportar.
// Arquivo trocado ou corrompido derruba o carregamento: uma análise nunca roda com um modelo que ninguém conferiu.
export async function loadDeforestationModel(modelDir: string): Promise<LoadedDeforestationModel> {
	const [modelBytes, metaText] = await Promise.all([
		readFile(path.join(modelDir, MODEL_FILE_NAME)),
		readFile(path.join(modelDir, MODEL_META_FILE_NAME), 'utf8'),
	]);
	const meta = parseMeta(metaText);
	const actualSha256 = sha256OfBytes(modelBytes);
	if (actualSha256 !== meta.sha256) {
		throw new DomainError(
			'ERR_INTERNAL_SERVER_ERROR',
			'O arquivo do modelo de desmatamento não confere com o SHA-256 registrado (arquivo trocado ou corrompido).',
		);
	}
	const ort = await loadOnnxRuntime();
	const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['cpu'] });
	return { session, meta };
}

// Um modelo carregado por pasta: carregar de novo a cada análise gastaria tempo à toa
const loadedModels = new Map<string, Promise<LoadedDeforestationModel>>();

export function loadDeforestationModelCached(modelDir: string): Promise<LoadedDeforestationModel> {
	let loading = loadedModels.get(modelDir);
	if (!loading) {
		loading = loadDeforestationModel(modelDir);
		// Falha de carregamento não fica guardada: a próxima análise tenta de novo
		loading.catch(() => loadedModels.delete(modelDir));
		loadedModels.set(modelDir, loading);
	}
	return loading;
}

export function clearLoadedModelsForTests(): void {
	loadedModels.clear();
}

// A cena lida com SWIR vira a cena que o modelo exige. Sem SWIR (a leitura não pediu) o modelo não pode rodar.
export function toModelScene(scene: CanonicalSceneBands): ModelSceneBands {
	if (!scene.swir1 || !scene.swir2) {
		throw new DomainError(
			'ERR_INTERNAL_SERVER_ERROR',
			'O modelo de desmatamento precisa do infravermelho de ondas curtas (SWIR), que a leitura da cena não trouxe.',
		);
	}
	return { ...scene, swir1: scene.swir1, swir2: scene.swir2 };
}

function bandsOf(scene: ModelSceneBands): Float32Array[] {
	return [scene.blue, scene.green, scene.red, scene.nir, scene.swir1, scene.swir2];
}

// Pixel que a rede pode usar: imagem limpa nas duas datas e todas as bandas com valor
export function buildModelValidMask(t0: ModelSceneBands, t1: ModelSceneBands): Uint8Array {
	const length = t0.scl.length;
	const bands = [...bandsOf(t0), ...bandsOf(t1)];
	const valid = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		let usable = classifySclPixel(t0.scl[i]!) === 'clean' && classifySclPixel(t1.scl[i]!) === 'clean';
		for (let band = 0; usable && band < bands.length; band++) {
			usable = Number.isFinite(bands[band]![i]!);
		}
		valid[i] = usable ? 1 : 0;
	}
	return valid;
}

function clampReflectance(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function roundUpToMultiple(value: number): number {
	return Math.ceil(value / SIZE_MULTIPLE) * SIZE_MULTIPLE;
}

interface TileWindow {
	x0: number;
	y0: number;
	width: number;
	height: number;
}

// Monta a entrada da rede para uma janela: (19, altura, largura), com zeros à direita e embaixo até o tamanho ser múltiplo de 8
function buildTileInput(
	window: TileWindow,
	gridWidth: number,
	t0Bands: Float32Array[],
	t1Bands: Float32Array[],
	valid: Uint8Array,
	normalization: DeforestationModelMeta['normalization'],
): { data: Float32Array; paddedHeight: number; paddedWidth: number } {
	const paddedHeight = roundUpToMultiple(window.height);
	const paddedWidth = roundUpToMultiple(window.width);
	const planeSize = paddedHeight * paddedWidth;
	const data = new Float32Array(INPUT_CHANNELS * planeSize);
	const { mean, std } = normalization;

	for (let row = 0; row < window.height; row++) {
		for (let column = 0; column < window.width; column++) {
			const source = (window.y0 + row) * gridWidth + (window.x0 + column);
			if (valid[source] !== 1) {
				// Pixel inválido fica com zero em todos os canais, inclusive na máscara
				continue;
			}
			const target = row * paddedWidth + column;
			for (let band = 0; band < BAND_COUNT; band++) {
				const before = clampReflectance(t0Bands[band]![source]!);
				const after = clampReflectance(t1Bands[band]![source]!);
				data[band * planeSize + target] = (before - mean[band]!) / std[band]!;
				data[(BAND_COUNT + band) * planeSize + target] = (after - mean[BAND_COUNT + band]!) / std[BAND_COUNT + band]!;
				data[(2 * BAND_COUNT + band) * planeSize + target] =
					(after - before - mean[2 * BAND_COUNT + band]!) / std[2 * BAND_COUNT + band]!;
			}
			data[(INPUT_CHANNELS - 1) * planeSize + target] = 1;
		}
	}
	return { data, paddedHeight, paddedWidth };
}

// Janelas de bloco TILE_SIZE com TILE_OVERLAP de contexto em volta (cortado nas bordas da grade)
function listTiles(width: number, height: number): Array<{ core: TileWindow; read: TileWindow }> {
	const tiles: Array<{ core: TileWindow; read: TileWindow }> = [];
	for (let y0 = 0; y0 < height; y0 += TILE_SIZE) {
		for (let x0 = 0; x0 < width; x0 += TILE_SIZE) {
			const core = { x0, y0, width: Math.min(TILE_SIZE, width - x0), height: Math.min(TILE_SIZE, height - y0) };
			const readX0 = Math.max(0, x0 - TILE_OVERLAP);
			const readY0 = Math.max(0, y0 - TILE_OVERLAP);
			const readX1 = Math.min(width, x0 + core.width + TILE_OVERLAP);
			const readY1 = Math.min(height, y0 + core.height + TILE_OVERLAP);
			tiles.push({ core, read: { x0: readX0, y0: readY0, width: readX1 - readX0, height: readY1 - readY0 } });
		}
	}
	return tiles;
}

// Probabilidade de desmatamento (0 a 1) de cada pixel da grade. Roda em blocos para não estourar a memória
// em áreas grandes; só a parte central de cada bloco vale, a faixa de contexto em volta é descartada.
export async function predictDeforestationProbability(params: {
	model: LoadedDeforestationModel;
	width: number;
	height: number;
	t0: ModelSceneBands;
	t1: ModelSceneBands;
	valid: Uint8Array;
}): Promise<Float32Array> {
	const { model, width, height, t0, t1, valid } = params;
	const probability = new Float32Array(width * height);
	const t0Bands = bandsOf(t0);
	const t1Bands = bandsOf(t1);

	const ort = await loadOnnxRuntime();
	for (const tile of listTiles(width, height)) {
		const { data, paddedHeight, paddedWidth } = buildTileInput(
			tile.read,
			width,
			t0Bands,
			t1Bands,
			valid,
			model.meta.normalization,
		);
		const output = await model.session.run({
			entrada: new ort.Tensor('float32', data, [1, INPUT_CHANNELS, paddedHeight, paddedWidth]),
		});
		const tileProbability = output.probabilidade!.data as Float32Array;

		for (let row = 0; row < tile.core.height; row++) {
			const readRow = tile.core.y0 - tile.read.y0 + row;
			for (let column = 0; column < tile.core.width; column++) {
				const readColumn = tile.core.x0 - tile.read.x0 + column;
				probability[(tile.core.y0 + row) * width + tile.core.x0 + column] =
					tileProbability[readRow * paddedWidth + readColumn]!;
			}
		}
	}
	return probability;
}

// Pixels que o modelo aponta como desmatamento: probabilidade no limiar ou acima, em pixel válido
export function modelDeforestationMask(probability: Float32Array, valid: Uint8Array, threshold: number): Uint8Array {
	const mask = new Uint8Array(probability.length);
	for (let i = 0; i < probability.length; i++) {
		mask[i] = valid[i] === 1 && probability[i]! >= threshold ? 1 : 0;
	}
	return mask;
}
