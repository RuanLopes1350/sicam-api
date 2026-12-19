// Uso: corepack pnpm exec tsx src/scripts/phase4/fetchLabels.cli.ts [--dir=PASTA] [--years=2018,2019,...]
// Baixa os polígonos do PRODES em Rondônia e guarda um arquivo por ano em PASTA/labels.
import path from 'node:path';
import { fetchProdesYear } from './prodesLabels.js';
import { parseWorkDirArg, writeJson } from './workDir.js';

const dir = parseWorkDirArg(process.argv.slice(2));
const yearsArg = process.argv.find((item) => item.startsWith('--years='));
const years = yearsArg ? yearsArg.slice('--years='.length).split(',').map(Number) : [2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];

for (const year of years) {
	const labels = await fetchProdesYear(year);
	await writeJson(path.join(dir, 'labels', `prodes_ro_${year}.json`), labels);
	console.log(`${year}: ${labels.length} polígonos`);
}
