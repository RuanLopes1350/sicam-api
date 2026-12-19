// Uso: corepack pnpm exec tsx src/scripts/phase4/review.cli.ts [--dir=PASTA] [--positives=36] [--negatives=6] [--seed=7]
// Gera PASTA/conferencia/conferencia.html (uma página com as imagens dentro) e PASTA/conferencia/info.csv.
// A pessoa que confere marca, para cada área, se o rótulo público confere com o que se vê. A folha NÃO mostra o que o
// método de NDVI apontou, para a conferência do rótulo não depender do método.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chipPolygon4674 } from './chips.js';
import { createRng, shuffled } from './sampling.js';
import { geometryMask } from './chipStats.js';
import { loadSample } from './loadChips.js';
import { buildReviewHtml, dropShareInside, renderChipSheet } from './reviewSheet.js';
import { createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import type { LabelPolygon } from './labelTypes.js';
import { parseWorkDirArg, readJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const numberArg = (name: string, fallback: number) => {
	const found = argv.find((item) => item.startsWith(`--${name}=`));
	return found ? Number(found.slice(name.length + 3)) : fallback;
};
const positives = numberArg('positives', 36);
const negatives = numberArg('negatives', 6);
const rng = createRng(numberArg('seed', 7));

const sample = await loadSample(dir);
// Área de cada rótulo (só para o texto da folha)
const areaById = new Map<string, number>();
for (const name of (await readdir(path.join(dir, 'labels'))).filter((file) => file.endsWith('.json'))) {
	for (const label of await readJson<LabelPolygon[]>(path.join(dir, 'labels', name))) areaById.set(label.id, label.areaHa);
}

// Metade de cada faixa de tamanho: sorteia dentro de cada faixa para o conjunto conferido ficar equilibrado
const byStratum = new Map<string, typeof sample.chips>();
for (const chip of sample.chips.filter((item) => item.meta.chip.kind === 'positive')) {
	const key = chip.meta.chip.stratum!;
	byStratum.set(key, [...(byStratum.get(key) ?? []), chip]);
}
const perStratum = Math.ceil(positives / Math.max(1, byStratum.size));
const chosen = [
	...[...byStratum.values()].flatMap((chips) => shuffled(chips, rng).slice(0, perStratum)),
	...shuffled(sample.chips.filter((item) => item.meta.chip.kind === 'negative'), rng).slice(0, negatives),
].slice(0, positives + negatives);

const items: Array<{ id: string; jpegBase64: string }> = [];
const csv = ['id,tipo,faixa,grupo,ano_prodes,data_imagem,area_ha,queda_ndvi_na_referencia_pct'];
for (const chip of shuffled(chosen, rng)) {
	const spec = chip.meta.chip;
	const grid = createCanonicalGrid(chipPolygon4674(spec.center, spec.sideM, spec.utmSrid) as never, spec.utmSrid);
	const drop = chip.reference ? dropShareInside(chip.t0, chip.t1, geometryMask(chip.reference, grid)) : null;
	const areaHa = spec.labelId ? (areaById.get(spec.labelId) ?? 0) : 0;
	const jpeg = await renderChipSheet({
		title: `${spec.id.slice(0, 12)} · ${spec.kind === 'positive' ? 'PRODES ' + spec.year : 'controle de mata'}`,
		subtitle: spec.kind === 'positive' ? `rótulo de ${areaHa.toFixed(1)} ha, detectado em ${spec.imageDate}` : 'área sem desmatamento conhecido',
		grid,
		t0: chip.t0,
		t1: chip.t1,
		t0Label: `Antes: ${chip.meta.t0.acquiredAt.slice(0, 10)}`,
		t1Label: `Depois: ${chip.meta.t1.acquiredAt.slice(0, 10)}`,
		reference: chip.reference,
		predicted: { type: 'MultiPolygon', coordinates: [] },
	});
	items.push({ id: spec.id, jpegBase64: jpeg.toString('base64') });
	csv.push([spec.id, spec.kind, spec.stratum ?? '', spec.split, spec.year ?? '', spec.imageDate ?? '', areaHa.toFixed(2), drop === null ? '' : drop.toFixed(0)].join(','));
}
// Quanto da referência mostra queda de NDVI, para todos os positivos (análise posterior, fora das folhas)
const support = ['id,grupo,faixa,ano_prodes,queda_ndvi_na_referencia_pct'];
for (const chip of sample.chips.filter((item) => item.meta.chip.kind === 'positive')) {
	const spec = chip.meta.chip;
	const grid = createCanonicalGrid(chipPolygon4674(spec.center, spec.sideM, spec.utmSrid) as never, spec.utmSrid);
	const drop = dropShareInside(chip.t0, chip.t1, geometryMask(chip.reference!, grid));
	support.push([spec.id, spec.split, spec.stratum ?? '', spec.year ?? '', drop === null ? '' : drop.toFixed(0)].join(','));
}
const outDir = path.join(dir, 'conferencia');
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'conferencia.html'), buildReviewHtml(items));
await writeFile(path.join(outDir, 'info.csv'), csv.join('\n') + '\n');
await writeFile(path.join(dir, 'suporte_ndvi.csv'), support.join('\n') + '\n');
console.log(`${items.length} áreas na conferência (${sample.chips.length} recortes disponíveis; ${sample.missing.length} sem imagem; ${sample.notStable.length} negativos que não eram mata estável)`);
