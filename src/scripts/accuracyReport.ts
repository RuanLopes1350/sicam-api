// Cada arquivo .json da pasta é um ReferenceCase (ver accuracyMetrics.ts).
// Mostra as métricas do grupo de treino e do grupo de teste separadas.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
	measureCase,
	summarizeAccuracy,
	type AccuracySummary,
	type CaseAccuracy,
	type ReferenceCase,
} from '../utils/geo/accuracyMetrics.js';

export function parseDirArg(argv: readonly string[]): string | null {
	const arg = argv.find((item) => item.startsWith('--dir='));
	return arg ? arg.slice('--dir='.length) : null;
}

export async function loadCases(dir: string): Promise<ReferenceCase[]> {
	const names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
	const cases: ReferenceCase[] = [];
	for (const name of names) {
		cases.push(JSON.parse(await readFile(path.join(dir, name), 'utf8')) as ReferenceCase);
	}
	return cases;
}

export function formatSummary(title: string, summary: AccuracySummary): string {
	const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
	const years = summary.yearHitPct === null ? 'sem anos informados' : `${summary.yearHitPct.toFixed(1)}%`;
	return [
		`${title} (${summary.cases} áreas)`,
		`- IoU médio: ${percent(summary.meanIou)}`,
		`- Precisão média: ${percent(summary.meanPrecision)}`,
		`- Revocação média: ${percent(summary.meanRecall)}`,
		`- Erro médio de área: ${summary.meanAbsAreaErrorPct.toFixed(1)}%`,
		`- Acerto do ano: ${years}`,
	].join('\n');
}

export function reportBySplit(measured: readonly CaseAccuracy[]): string {
	const train = measured.filter((item) => item.split === 'train');
	const test = measured.filter((item) => item.split === 'test');
	return [formatSummary('Treino', summarizeAccuracy(train)), formatSummary('Teste final', summarizeAccuracy(test))].join('\n\n');
}

// Mede todos os casos da pasta e devolve o texto do relatório
export async function buildAccuracyReport(dir: string): Promise<string> {
	const measured: CaseAccuracy[] = [];
	for (const item of await loadCases(dir)) {
		measured.push(await measureCase(item));
	}
	return reportBySplit(measured);
}
