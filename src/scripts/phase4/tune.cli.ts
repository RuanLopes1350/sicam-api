// Uso: corepack pnpm exec tsx src/scripts/phase4/tune.cli.ts [--dir=PASTA] [--cap=1]
// Testa a grade de limiares só no grupo de TREINO e grava PASTA/tune_top.json (as 10 melhores) e PASTA/melhores_parametros.json
// (a primeira), para usar depois em: predict.cli.ts --split=test --params=PASTA/melhores_parametros.json
import path from 'node:path';
import { closeDb } from '../../config/dbConfig.js';
import { loadSample } from './loadChips.js';
import { DEFAULT_TUNE_GRID, gridCombinations, tuneParams } from './tune.js';
import { parseWorkDirArg, writeJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const cap = Number(argv.find((item) => item.startsWith('--cap='))?.slice('--cap='.length) ?? 1);

const sample = await loadSample(dir, 'train');
const combos = gridCombinations(DEFAULT_TUNE_GRID);
console.log(`treino: ${sample.chips.length} recortes; ${combos.length} combinações; teto de falso alarme ${cap} ha por 100 ha`);

const results = await tuneParams(sample.chips, combos, cap, (done, total) => {
	if (done % 5 === 0 || done === total) console.log(`  ${done}/${total}`);
});
await writeJson(path.join(dir, 'tune_top.json'), results.slice(0, 10));
await writeJson(path.join(dir, 'melhores_parametros.json'), results[0]!.params);

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
for (const [index, item] of results.slice(0, 5).entries()) {
	const p = item.params;
	console.log(
		`${index + 1}. mata>=${p.ndviForestMin} limpo<=${p.ndviClearedMax} delta<=${p.deforestationDeltaMax} unidade ${p.minMappingUnitHa} ha: IoU ${percent(item.summary.meanIou)}, revocação ${percent(item.summary.meanRecall)}, falso alarme ${item.summary.falseAlarmHaPer100Ha?.toFixed(2) ?? '-'} ha/100 ha, pontuação ${item.score.toFixed(3)}`,
	);
}
await closeDb();
process.exit(0);
