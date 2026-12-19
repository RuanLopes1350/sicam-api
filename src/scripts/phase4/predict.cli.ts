// Uso: corepack pnpm exec tsx src/scripts/phase4/predict.cli.ts --split=train (ou test) [--dir=PASTA] [--params=arquivo.json] [--also-preset] [--conferencia=arquivo.json] [--force]
// Classifica os recortes guardados com os limiares dados (padrão: preset TECHNICAL_STANDARD) e grava um ReferenceCase por
// recorte em PASTA/casos_<split>, pronto para: corepack pnpm accuracy:report --dir=PASTA/casos_<split> --year-tolerance=1
// O grupo de teste só pode ser lido UMA vez (depois de congelar os limiares): a segunda leitura exige --force.
// --also-preset grava também, na mesma leitura, o resultado do preset padrão (casos_<split>_preset) para comparar.
// --conferencia=arquivo.json grava ainda casos_<split>_conferidos, sem as áreas marcadas como errado ou dúvida.
import { access } from 'node:fs/promises';
import path from 'node:path';
import { closeDb } from '../../config/dbConfig.js';
import { type AlgorithmParams, ANALYSIS_PRESETS } from '../../config/presets.js';
import { excludedByReview, loadSample, type ReviewVerdict } from './loadChips.js';
import { predictChip } from './predict.js';
import { toReferenceCase } from './tune.js';
import { parseWorkDirArg, readJson, writeJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const split = argv.find((item) => item.startsWith('--split='))?.slice('--split='.length);
if (split !== 'train' && split !== 'test') {
	console.error('Informe --split=train ou --split=test');
	process.exit(2);
}
const paramsFile = argv.find((item) => item.startsWith('--params='))?.slice('--params='.length);
const params = paramsFile ? await readJson<AlgorithmParams>(paramsFile) : ANALYSIS_PRESETS.TECHNICAL_STANDARD;

const seenMarker = path.join(dir, 'teste_ja_visto.json');
if (split === 'test' && !argv.includes('--force')) {
	const alreadySeen = await access(seenMarker).then(() => true, () => false);
	if (alreadySeen) {
		console.error('O grupo de teste já foi lido. Só leia de novo com --force (e anote por quê).');
		process.exit(3);
	}
}

const sample = await loadSample(dir, split);
const reviewFile = argv.find((item) => item.startsWith('--conferencia='))?.slice('--conferencia='.length);
const excluded = reviewFile ? excludedByReview(await readJson<Record<string, ReviewVerdict>>(reviewFile)) : new Set<string>();

const variants: Array<{ suffix: string; params: AlgorithmParams }> = [{ suffix: '', params }];
if (argv.includes('--also-preset')) variants.push({ suffix: '_preset', params: ANALYSIS_PRESETS.TECHNICAL_STANDARD });

for (const chip of sample.chips) {
	for (const variant of variants) {
		const prediction = await predictChip(chip.meta, chip.t0, chip.t1, variant.params);
		const item = toReferenceCase(chip, prediction.predicted, prediction.predictedYear);
		await writeJson(path.join(dir, `casos_${split}${variant.suffix}`, `${chip.meta.chip.id}.json`), item);
		if (reviewFile && !excluded.has(chip.meta.chip.id)) {
			await writeJson(path.join(dir, `casos_${split}${variant.suffix}_conferidos`, `${chip.meta.chip.id}.json`), item);
		}
	}
}
if (split === 'test') {
	await writeJson(seenMarker, { lidoEm: new Date().toISOString(), params, tambemPreset: argv.includes('--also-preset') });
}
console.log(`${split}: ${sample.chips.length} recortes classificados (${variants.map((variant) => `casos_${split}${variant.suffix}`).join(', ')})`);
console.log(`sem imagens ou sem referência: ${sample.missing.length}; negativos descartados por não serem mata estável: ${sample.notStable.length}; marcados errado ou dúvida na conferência: ${[...excluded].filter((id) => sample.chips.some((chip) => chip.meta.chip.id === id)).length}`);
await closeDb();
process.exit(0);
