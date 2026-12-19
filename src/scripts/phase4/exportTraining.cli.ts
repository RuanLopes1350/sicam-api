// Uso: corepack pnpm exec tsx src/scripts/phase4/exportTraining.cli.ts [--dir=PASTA] [--params=arquivo.json] [--seed=2026]
// Para cada recorte guardado com SWIR em PASTA/cache/<id>, grava ao lado das bandas:
//   rotulo.u8          0 sem mudança, 1 desmatamento do ano do recorte, 255 ignorar (ver trainingExport.ts)
//   ndvi_ajustado.u8   o que o NDVI com os limiares ajustados (Fase 4) aponta, para comparar com o modelo na mesma régua
//   forma.json         largura e altura do recorte em pixels
// E grava PASTA/particao.json com a divisão treino, validação e teste de cada recorte.
import { readdir } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closeDb } from '../../config/dbConfig.js';
import type { AlgorithmParams } from '../../config/presets.js';
import { createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { chipDir, loadChip } from './chipCache.js';
import { geometryMask } from './chipStats.js';
import { chipPolygon4674 } from './chips.js';
import type { ChipSpec, LabelPolygon } from './labelTypes.js';
import { predictChip } from './predict.js';
import { buildTrainingLabel, labelsNearChip, trainingPartitionOf, withBoxes } from './trainingExport.js';
import { parseWorkDirArg, readJson, writeJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const value = (name: string) => argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const seed = Number(value('seed') ?? 2026);
const paramsFile = value('params') ?? path.join(os.homedir(), 'referencia-fase4', 'melhores_parametros.json');
const params = await readJson<AlgorithmParams>(paramsFile);

const chips = await readJson<ChipSpec[]>(path.join(dir, 'chips.json'));
const labelFiles = (await readdir(path.join(dir, 'labels'))).filter((name) => name.endsWith('.json'));
const labels: LabelPolygon[] = [];
for (const name of labelFiles) {
	labels.push(...(await readJson<LabelPolygon[]>(path.join(dir, 'labels', name))));
}
const labelBoxes = withBoxes(labels);

const partition: Record<string, string> = {};
let exported = 0;
let withoutSwir = 0;
let missing = 0;
for (const chip of chips) {
	const saved = await loadChip(dir, chip.id);
	if (!saved) {
		missing++;
		continue;
	}
	if (!saved.t0.swir1 || !saved.t1.swir1) {
		withoutSwir++;
		continue;
	}
	const grid = createCanonicalGrid(chipPolygon4674(chip.center, chip.sideM, chip.utmSrid) as never, chip.utmSrid);
	const label = buildTrainingLabel(grid, chip.year, labelsNearChip(labelBoxes, chip.center, chip.sideM));
	const prediction = await predictChip(saved.meta, saved.t0, saved.t1, params);
	const ndviMask = geometryMask(prediction.predicted, grid);

	const folder = chipDir(dir, chip.id);
	await writeFile(path.join(folder, 'rotulo.u8'), label);
	await writeFile(path.join(folder, 'ndvi_ajustado.u8'), ndviMask);
	await writeJson(path.join(folder, 'forma.json'), { width: grid.width, height: grid.height });
	partition[chip.id] = trainingPartitionOf(chip, seed);
	exported++;
}
await writeJson(path.join(dir, 'particao.json'), partition);

const counts = (name: string) => Object.values(partition).filter((item) => item === name).length;
console.log(`exportados: ${exported} (treino ${counts('train')}, validação ${counts('val')}, teste ${counts('test')})`);
console.log(`sem imagens guardadas: ${missing}; guardados sem SWIR: ${withoutSwir}`);
await closeDb();
process.exit(0);
