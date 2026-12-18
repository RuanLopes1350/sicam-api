import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/config/dbConfig.js';
import { buildAccuracyReport, formatSummary, parseDirArg, reportBySplit } from '../src/scripts/accuracyReport.js';
import { measureCase, summarizeAccuracy, type ReferenceCase } from '../src/utils/geo/accuracyMetrics.js';

// Quadrado fictício de `size` graus
function square(west: number, size: number) {
	const south = -5.7;
	return {
		type: 'Polygon',
		coordinates: [[[west, south], [west + size, south], [west + size, south + size], [west, south + size], [west, south]]],
	};
}

const BASE: ReferenceCase = {
	id: 'a',
	split: 'train',
	referenceYear: 2021,
	predictedYear: 2021,
	reference: square(-50.2, 0.01),
	predicted: square(-50.2, 0.01),
};

describe('métricas de precisão', () => {
	afterAll(closeDb);

	it('previsão igual à referência dá 100% em tudo e acerta o ano', async () => {
		const result = await measureCase(BASE);

		expect(result.iou).toBeCloseTo(1, 5);
		expect(result.precision).toBeCloseTo(1, 5);
		expect(result.recall).toBeCloseTo(1, 5);
		expect(result.areaErrorPct).toBeCloseTo(0, 3);
		expect(result.yearHit).toBe(true);
		expect(result.referenceHa).toBeGreaterThan(100);
	});

	it('referência e previsão sem área (polígono achatado) dão zero em tudo, sem dividir por zero', async () => {
		const flat = { type: 'Polygon', coordinates: [[[-50.2, -5.7], [-50.19, -5.7], [-50.18, -5.7], [-50.2, -5.7]]] };

		const result = await measureCase({ ...BASE, reference: flat, predicted: flat });

		expect(result).toMatchObject({ iou: 0, precision: 0, recall: 0, areaErrorPct: 0 });
	});

	it('previsão com o dobro do lado acha tudo, mas erra área, precisão e IoU', async () => {
		const result = await measureCase({ ...BASE, predicted: square(-50.2, 0.02), predictedYear: 2022 });

		expect(result.recall).toBeCloseTo(1, 3);
		expect(result.precision).toBeCloseTo(0.25, 2);
		expect(result.iou).toBeCloseTo(0.25, 2);
		expect(result.areaErrorPct).toBeCloseTo(300, 0);
		expect(result.yearHit).toBe(false);
	});

	it('previsão fora da referência dá zero, e sem anos o acerto é desconhecido', async () => {
		const result = await measureCase({ ...BASE, predicted: square(-49.0, 0.01), predictedYear: null });

		expect(result.iou).toBe(0);
		expect(result.recall).toBe(0);
		expect(result.yearHit).toBeNull();
	});

	it('resume por grupo e escreve o relatório de treino e de teste', async () => {
		const exact = await measureCase(BASE);
		const wrong = await measureCase({ ...BASE, id: 'b', split: 'test', predicted: square(-49.0, 0.01), predictedYear: 2020 });

		expect(summarizeAccuracy([])).toMatchObject({ cases: 0, meanIou: 0, yearHitPct: null });
		expect(summarizeAccuracy([exact, wrong])).toMatchObject({ cases: 2, yearHitPct: 50 });

		const report = reportBySplit([exact, wrong]);
		expect(report).toContain('Treino (1 áreas)');
		expect(report).toContain('Teste final (1 áreas)');
		expect(report).toContain('- IoU médio: 100.0%');
		expect(formatSummary('Vazio', summarizeAccuracy([]))).toContain('sem anos informados');
	});

	it('lê a pasta do argumento da linha de comando', () => {
		expect(parseDirArg(['--dir=/tmp/x'])).toBe('/tmp/x');
		expect(parseDirArg(['--outro'])).toBeNull();
	});
});

describe('relatório a partir de uma pasta', () => {
	afterAll(closeDb);

	it('lê só os arquivos .json, mede cada caso e separa treino e teste', async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'sicam-acuracia-'));
		try {
			await writeFile(path.join(dir, 'b-teste.json'), JSON.stringify({ ...BASE, id: 'b', split: 'test' }));
			await writeFile(path.join(dir, 'a-treino.json'), JSON.stringify(BASE));
			await writeFile(path.join(dir, 'ignorado.txt'), 'não é caso');

			const report = await buildAccuracyReport(dir);

			expect(report).toContain('Treino (1 áreas)');
			expect(report).toContain('Teste final (1 áreas)');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
