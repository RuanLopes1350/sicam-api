import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/config/dbConfig.js';
import { buildAccuracyReport, formatSummary, parseDirArg, parseYearToleranceArg, reportBySplit } from '../src/scripts/accuracyReport.js';
import { measureCase, summarizeAccuracy, summarizeByStratum, type ReferenceCase } from '../src/utils/geo/accuracyMetrics.js';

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

describe('medição com recorte, controles negativos e tolerância de ano', () => {
	afterAll(closeDb);

	it('corta a referência e a previsão no recorte e informa a área do recorte', async () => {
		// Referência e previsão enormes (0,04 grau); o recorte pega só uma ponta (0,01 grau) delas
		const result = await measureCase({
			...BASE,
			reference: square(-50.2, 0.04),
			predicted: square(-50.2, 0.04),
			clip: square(-50.2, 0.01),
		});

		expect(result.iou).toBeCloseTo(1, 4);
		expect(result.referenceHa).toBeCloseTo(result.chipHa!, 1);
		expect(result.chipHa).toBeGreaterThan(100);
		expect(result.falseAlarmHa).toBeCloseTo(0, 3);
	});

	it('previsão nula vale como nada apontado', async () => {
		const result = await measureCase({ ...BASE, predicted: null });

		expect(result).toMatchObject({ predictedHa: 0, recall: 0 });
		expect(result.falseAlarmHa).toBe(0);
	});

	it('recorte nulo vale como sem recorte: nada é cortado e a área do recorte fica desconhecida', async () => {
		const result = await measureCase({ ...BASE, clip: null });

		expect(result.chipHa).toBeNull();
		expect(result.iou).toBeCloseTo(1, 5);
	});

	it('controle negativo: referência vazia, tudo o que o método aponta é falso alarme', async () => {
		const clip = square(-50.2, 0.01);

		const quiet = await measureCase({ ...BASE, kind: 'negative', reference: null, predicted: { type: 'MultiPolygon', coordinates: [] }, referenceYear: null, predictedYear: null, clip });
		const alarm = await measureCase({ ...BASE, kind: 'negative', reference: null, predicted: square(-50.2, 0.005), referenceYear: null, predictedYear: null, clip });

		expect(quiet).toMatchObject({ kind: 'negative', referenceHa: 0, predictedHa: 0, areaErrorPct: 0, yearHit: null });
		expect(quiet.falseAlarmHa).toBe(0);
		expect(alarm.falseAlarmHa).toBeGreaterThan(20);
		expect(alarm.chipHa).toBeGreaterThan(100);
	});

	it('no positivo, falso alarme é o que o método apontou fora da referência', async () => {
		const result = await measureCase({ ...BASE, predicted: square(-50.2, 0.02) });

		// A previsão tem o dobro do lado: três quartos dela estão fora da referência
		expect(result.falseAlarmHa).toBeCloseTo(result.predictedHa * 0.75, 0);
	});

	it('o ano só conta como acerto dentro da tolerância', async () => {
		const off = { ...BASE, predictedYear: 2022 };

		expect((await measureCase(off)).yearHit).toBe(false);
		expect((await measureCase(off, { yearTolerance: 1 })).yearHit).toBe(true);
		expect((await measureCase({ ...BASE, predictedYear: 2024 }, { yearTolerance: 1 })).yearHit).toBe(false);
	});

	it('resume os positivos e os negativos em separado e por faixa de tamanho', async () => {
		const clip = square(-50.2, 0.01);
		const small = await measureCase({ ...BASE, id: 's', stratum: '6-10 ha', clip });
		const big = await measureCase({ ...BASE, id: 'b', stratum: '50 ha ou mais', predicted: square(-49.0, 0.01), clip });
		const quiet = await measureCase({ ...BASE, id: 'n1', kind: 'negative', reference: null, predicted: { type: 'MultiPolygon', coordinates: [] }, referenceYear: null, predictedYear: null, clip });
		const alarm = await measureCase({ ...BASE, id: 'n2', kind: 'negative', reference: null, predicted: square(-50.2, 0.005), referenceYear: null, predictedYear: null, clip });

		const summary = summarizeAccuracy([small, big, quiet, alarm]);

		expect(summary).toMatchObject({ cases: 2, negatives: 2, falseAlarmChipPct: 50 });
		// Erro da área total: o primeiro acerta a área toda; no segundo a previsão cai fora do recorte e some. Sobra metade
		expect(summary.pooledAreaErrorPct).toBeCloseTo(-50, 1);
		expect(summarizeAccuracy([]).pooledAreaErrorPct).toBeNull();
		expect(summary.falseAlarmHaPer100Ha).toBeGreaterThan(5);
		const byStratum = summarizeByStratum([small, big, quiet]);
		expect(Object.keys(byStratum)).toEqual(['50 ha ou mais', '6-10 ha']);
		expect(byStratum['6-10 ha']!.meanIou).toBeCloseTo(1, 4);
		expect(byStratum['50 ha ou mais']!.meanIou).toBe(0);
		// Só negativos sem área de recorte: a taxa por hectare fica sem dado
		const noArea = summarizeAccuracy([{ ...quiet, chipHa: null }]);
		expect(noArea).toMatchObject({ negatives: 1, falseAlarmChipPct: 0, falseAlarmHaPer100Ha: null });
	});

	it('o relatório mostra os controles negativos, o resultado por tamanho e a tolerância do argumento', async () => {
		const clip = square(-50.2, 0.01);
		const cases = [
			await measureCase({ ...BASE, id: 'p', split: 'test', stratum: '10-20 ha', clip }),
			await measureCase({ ...BASE, id: 'n', split: 'test', kind: 'negative', reference: null, predicted: square(-50.2, 0.005), referenceYear: null, predictedYear: null, clip }),
		];

		const report = reportBySplit(cases);

		expect(report).toContain('Teste final (1 áreas)');
		expect(report).toContain('- Erro da área total: 0.0%');
		expect(report).toMatch(/Controles negativos: 1, com falso alarme em 100\.0% deles \(\d+\.\d+ ha por 100 ha\)/);
		expect(report).toContain('Teste final por tamanho');
		expect(report).toContain('- 10-20 ha (1 áreas): IoU 100.0%, revocação 100.0%, erro de área 0.0%');
		expect(formatSummary('Sem área', summarizeAccuracy([{ ...cases[1]!, chipHa: null }]))).toContain('falso alarme em 100.0% deles (sem área)');
		expect(formatSummary('Sem negativos', summarizeAccuracy([cases[0]!]))).not.toContain('Controles negativos');
		expect(formatSummary('Sem positivos', summarizeAccuracy([cases[1]!]))).toContain('- Erro da área total: sem referência');
		expect(formatSummary('Só negativos', { ...summarizeAccuracy([cases[1]!]), falseAlarmChipPct: null })).toContain('sem dado');
		expect(parseYearToleranceArg(['--year-tolerance=1'])).toBe(1);
		expect(parseYearToleranceArg([])).toBe(0);
	});

	it('lê o recorte e o tipo dos arquivos da pasta e aplica a tolerância do ano', async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'sicam-acuracia-'));
		try {
			await writeFile(path.join(dir, 'a.json'), JSON.stringify({ ...BASE, split: 'test', predictedYear: 2022, clip: square(-50.2, 0.01) }));

			expect(await buildAccuracyReport(dir)).toContain('Acerto do ano: 0.0%');
			expect(await buildAccuracyReport(dir, { yearTolerance: 1 })).toContain('Acerto do ano: 100.0%');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
