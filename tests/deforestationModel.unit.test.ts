import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	buildModelValidMask,
	clearLoadedModelsForTests,
	loadDeforestationModel,
	loadDeforestationModelCached,
	MODEL_FILE_NAME,
	MODEL_META_FILE_NAME,
	modelDeforestationMask,
	predictDeforestationProbability,
	toModelScene,
} from '../src/utils/geo/core/deforestationModel.js';

// Modelo mínimo de teste (ml/gerar_modelo_de_teste.py): probabilidade = sigmoide(-40 * queda do infravermelho próximo - 5)
const FIXTURE_DIR = path.join(import.meta.dirname, 'fixtures', 'modelo-minimo');
const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));
const expectedProbability = (nirBefore: number, nirAfter: number) => sigmoid(-40 * (nirAfter - nirBefore) - 5);

const tempDirs: string[] = [];
afterEach(async () => {
	clearLoadedModelsForTests();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// Copia o modelo de teste para uma pasta temporária, deixando trocar o arquivo ou o texto de metadados
async function copyFixture(changes: { meta?: (meta: Record<string, unknown>) => void; breakModelFile?: boolean } = {}) {
	const dir = await mkdtemp(path.join(tmpdir(), 'modelo-'));
	tempDirs.push(dir);
	const modelBytes = await readFile(path.join(FIXTURE_DIR, MODEL_FILE_NAME));
	const meta = JSON.parse(await readFile(path.join(FIXTURE_DIR, MODEL_META_FILE_NAME), 'utf8')) as Record<string, unknown>;
	changes.meta?.(meta);
	await writeFile(path.join(dir, MODEL_FILE_NAME), changes.breakModelFile ? Buffer.concat([modelBytes, Buffer.from([0])]) : modelBytes);
	await writeFile(path.join(dir, MODEL_META_FILE_NAME), JSON.stringify(meta));
	return dir;
}

// Cena de mentira: reflectância constante por banda; o NIR pode variar por pixel
function makeScene(length: number, nir: (index: number) => number, scl: (index: number) => number = () => 4) {
	const constant = (value: number) => new Float32Array(length).fill(value);
	return {
		blue: constant(0.05),
		green: constant(0.08),
		red: constant(0.06),
		nir: Float32Array.from({ length }, (_, index) => nir(index)),
		swir1: constant(0.2),
		swir2: constant(0.1),
		scl: Uint8Array.from({ length }, (_, index) => scl(index)),
		radiometryAudit: [],
		tileReports: [],
	};
}

describe('carregamento do modelo de desmatamento', () => {
	it('carrega o modelo, confere o SHA-256 e lê limiar e normalização', async () => {
		const model = await loadDeforestationModel(FIXTURE_DIR);

		expect(model.meta.threshold).toBe(0.5);
		expect(model.meta.normalization.mean).toHaveLength(18);
		expect(model.meta.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it('recusa o modelo quando o arquivo não confere com o SHA-256 registrado', async () => {
		const dir = await copyFixture({ breakModelFile: true });

		await expect(loadDeforestationModel(dir)).rejects.toThrow(/não confere com o SHA-256/);
	});

	it('recusa metadados com número de canais ou de médias diferente do esperado', async () => {
		const wrongChannels = await copyFixture({ meta: (meta) => { meta.canais_de_entrada = 12; } });
		const wrongStatistics = await copyFixture({ meta: (meta) => { meta.normalizacao = { mean: [0], std: [1] }; } });

		await expect(loadDeforestationModel(wrongChannels)).rejects.toThrow(/19 canais/);
		await expect(loadDeforestationModel(wrongStatistics)).rejects.toThrow(/19 canais/);
	});

	it('o carregamento com cache devolve o mesmo modelo e não guarda falha', async () => {
		const first = loadDeforestationModelCached(FIXTURE_DIR);
		const second = loadDeforestationModelCached(FIXTURE_DIR);
		expect(second).toBe(first);

		const missing = path.join(tmpdir(), 'pasta-que-nao-existe-modelo');
		await expect(loadDeforestationModelCached(missing)).rejects.toThrow();
		// A falha saiu do cache: uma nova tentativa é uma nova promessa
		const retry = loadDeforestationModelCached(missing);
		await expect(retry).rejects.toThrow();
	});
});

describe('entrada do modelo', () => {
	it('pixel com nuvem ou sem valor em alguma banda não é válido', () => {
		const t0 = makeScene(4, () => 0.4);
		const t1 = makeScene(4, () => 0.4, (index) => (index === 1 ? 9 : 4));
		t0.swir2[2] = Number.NaN;
		t1.scl[3] = 0;

		expect(Array.from(buildModelValidMask(t0, t1))).toEqual([1, 0, 0, 0]);
	});

	it('a cena sem SWIR não serve ao modelo', () => {
		const withoutSwir = { ...makeScene(2, () => 0.4), swir1: undefined, swir2: undefined };
		const onlySwir1 = { ...makeScene(2, () => 0.4), swir2: undefined };

		expect(() => toModelScene(withoutSwir)).toThrow(/infravermelho de ondas curtas/);
		expect(() => toModelScene(onlySwir1)).toThrow(/infravermelho de ondas curtas/);
		expect(toModelScene(makeScene(2, () => 0.4)).swir1).toHaveLength(2);
	});
});

describe('probabilidade de desmatamento', () => {
	it('bate com a conta feita à mão, inclusive nas emendas dos blocos e no último bloco, que é menor', async () => {
		const model = await loadDeforestationModel(FIXTURE_DIR);
		// 600 x 530 pixels: dois blocos de 512 na horizontal e na vertical, o segundo menor e com tamanho que não é múltiplo de 8
		const width = 600;
		const height = 530;
		const length = width * height;
		// O infravermelho próximo cai de 0,45 para 0,15 na metade direita da imagem
		const nirBefore = () => 0.45;
		const nirAfter = (index: number) => (index % width >= 300 ? 0.15 : 0.45);
		const t0 = makeScene(length, nirBefore);
		const t1 = makeScene(length, nirAfter);
		const valid = buildModelValidMask(t0, t1);

		const probability = await predictDeforestationProbability({ model, width, height, t0, t1, valid });

		const at = (x: number, y: number) => probability[y * width + x]!;
		const noChange = expectedProbability(0.45, 0.45);
		const clearing = expectedProbability(0.45, 0.15);
		// Lado esquerdo (x menor que 300): sem mudança, inclusive na emenda horizontal dos blocos (linhas 511 e 512)
		for (const [x, y] of [[0, 0], [299, 10], [200, 511], [200, 512], [100, 529], [299, 529]] as const) {
			expect(at(x, y)).toBeCloseTo(noChange, 5);
		}
		// Lado direito: desmatado, inclusive na emenda vertical (colunas 511 e 512) e no canto do último bloco
		for (const [x, y] of [[300, 0], [511, 300], [512, 300], [511, 511], [512, 512], [599, 529], [550, 520]] as const) {
			expect(at(x, y)).toBeCloseTo(clearing, 5);
		}
		expect(noChange).toBeLessThan(0.01);
		expect(clearing).toBeGreaterThan(0.99);
	});

	it('pixel inválido recebe a probabilidade de "sem mudança" e nunca vira desmatamento', async () => {
		const model = await loadDeforestationModel(FIXTURE_DIR);
		const t0 = makeScene(64, () => 0.45);
		const t1 = makeScene(64, () => 0.1, (index) => (index === 10 ? 9 : 4));
		const valid = buildModelValidMask(t0, t1);

		const probability = await predictDeforestationProbability({ model, width: 8, height: 8, t0, t1, valid });
		const mask = modelDeforestationMask(probability, valid, model.meta.threshold);

		expect(probability[10]).toBeCloseTo(sigmoid(-5), 5);
		expect(mask[10]).toBe(0);
		expect(mask[11]).toBe(1);
		expect(Array.from(mask).reduce((sum, value) => sum + value, 0)).toBe(63);
	});
});
