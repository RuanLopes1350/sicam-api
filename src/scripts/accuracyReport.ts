// Cada arquivo .json da pasta é um ReferenceCase (ver accuracyMetrics.ts).
// Mostra as métricas do grupo de treino e do grupo de teste separadas.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
	type MeasureOptions,
	measureCase,
	summarizeAccuracy,
	summarizeByStratum,
	type AccuracySummary,
	type CaseAccuracy,
	type ReferenceCase,
} from '../utils/geo/accuracyMetrics.js';

export function parseDirArg(argv: readonly string[]): string | null {
	const arg = argv.find((item) => item.startsWith('--dir='));
	return arg ? arg.slice('--dir='.length) : null;
}

export function parseYearToleranceArg(argv: readonly string[]): number {
	const arg = argv.find((item) => item.startsWith('--year-tolerance='));
	return arg ? Number(arg.slice('--year-tolerance='.length)) : 0;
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
	const lines = [
		`${title} (${summary.cases} áreas)`,
		`- IoU médio: ${percent(summary.meanIou)}`,
		`- Precisão média: ${percent(summary.meanPrecision)}`,
		`- Revocação média: ${percent(summary.meanRecall)}`,
		`- Erro médio de área: ${summary.meanAbsAreaErrorPct.toFixed(1)}%`,
		`- Erro da área total: ${summary.pooledAreaErrorPct === null ? 'sem referência' : `${summary.pooledAreaErrorPct.toFixed(1)}%`}`,
		`- Acerto do ano: ${years}`,
	];
	if (summary.negatives > 0) {
		const chips = summary.falseAlarmChipPct === null ? 'sem dado' : `${summary.falseAlarmChipPct.toFixed(1)}%`;
		const perHundred = summary.falseAlarmHaPer100Ha === null ? 'sem área' : `${summary.falseAlarmHaPer100Ha.toFixed(2)} ha por 100 ha`;
		lines.push(`- Controles negativos: ${summary.negatives}, com falso alarme em ${chips} deles (${perHundred})`);
	}
	return lines.join('\n');
}

// Linhas "faixa: IoU e erro de área" do grupo de teste, uma por faixa de tamanho que tenha casos
function strataLines(test: readonly CaseAccuracy[]): string[] {
	const byStratum = summarizeByStratum(test);
	return Object.entries(byStratum).map(
		([stratum, summary]) =>
			`- ${stratum} (${summary.cases} áreas): IoU ${(summary.meanIou * 100).toFixed(1)}%, revocação ${(summary.meanRecall * 100).toFixed(1)}%, erro de área ${summary.meanAbsAreaErrorPct.toFixed(1)}%`,
	);
}

export function reportBySplit(measured: readonly CaseAccuracy[]): string {
	const train = measured.filter((item) => item.split === 'train');
	const test = measured.filter((item) => item.split === 'test');
	const sections = [formatSummary('Treino', summarizeAccuracy(train)), formatSummary('Teste final', summarizeAccuracy(test))];
	const strata = strataLines(test);
	if (strata.length > 0) {
		sections.push(['Teste final por tamanho', ...strata].join('\n'));
	}
	return sections.join('\n\n');
}

// Mede todos os casos da pasta e devolve o texto do relatório
export async function buildAccuracyReport(dir: string, options: MeasureOptions = {}): Promise<string> {
	const measured: CaseAccuracy[] = [];
	for (const item of await loadCases(dir)) {
		measured.push(await measureCase(item, options));
	}
	return reportBySplit(measured);
}
