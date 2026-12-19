// Uso: corepack pnpm exec tsx src/scripts/phase4/sample.cli.ts [--dir=PASTA] [--seed=2026] [--per-stratum=20] [--negatives=28]
// Lê PASTA/labels e grava PASTA/chips.json: a amostra de positivos e de negativos, já com a divisão treino e teste.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { ChipSpec, LabelPolygon } from './labelTypes.js';
import { sampleLabels, sampleNegatives } from './sampling.js';
import { parseWorkDirArg, readJson, writeJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const numberArg = (name: string, fallback: number) => {
	const found = argv.find((item) => item.startsWith(`--${name}=`));
	return found ? Number(found.slice(name.length + 3)) : fallback;
};
const seed = numberArg('seed', 2026);
const perStratum = numberArg('per-stratum', 20);
const negativeCount = numberArg('negatives', 28);
// Anos do evento. O catálogo do INPE só tem Sentinel-2 a partir de 2022 em Rondônia (conferido: eventos de 2018 a 2022
// ficam sem cena), então o padrão é 2023 a 2025; a AWS cobre os anos anteriores, mas está muito lenta nesta rede.
const yearsArg = argv.find((item) => item.startsWith('--years='));
const years = yearsArg ? yearsArg.slice('--years='.length).split(',').map(Number) : [2023, 2024, 2025];

const labelFiles = (await readdir(path.join(dir, 'labels'))).filter((name) => name.endsWith('.json'));
const labels: LabelPolygon[] = [];
for (const name of labelFiles) {
	labels.push(...(await readJson<LabelPolygon[]>(path.join(dir, 'labels', name))));
}

const positives = sampleLabels(labels, { years, perStratum, seed, cellKm: 5 });
const negatives = sampleNegatives(positives, labels, { count: negativeCount, seed, cellKm: 5, minGapM: 1000, sideM: 600, minOffsetM: 2000, maxOffsetM: 6000 });
const chips: ChipSpec[] = [...positives, ...negatives];
await writeJson(path.join(dir, 'chips.json'), chips);

const count = (predicate: (chip: ChipSpec) => boolean) => chips.filter(predicate).length;
console.log(`rótulos lidos: ${labels.length}`);
console.log(`positivos: ${positives.length} (treino ${count((c) => c.kind === 'positive' && c.split === 'train')}, teste ${count((c) => c.kind === 'positive' && c.split === 'test')})`);
console.log(`negativos candidatos: ${negatives.length} (treino ${count((c) => c.kind === 'negative' && c.split === 'train')}, teste ${count((c) => c.kind === 'negative' && c.split === 'test')})`);
