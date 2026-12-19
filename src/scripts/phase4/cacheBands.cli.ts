// Uso: corepack pnpm exec tsx src/scripts/phase4/cacheBands.cli.ts [--dir=PASTA] [--limit=N] [--only=id1,id2] [--with-aws] [--swir] [--concurrency=2]
// Para cada recorte de PASTA/chips.json: escolhe a melhor cena de T0 e de T1 (INPE primeiro), lê as bandas e as guarda em PASTA/cache.
// Retomável: recorte já guardado é pulado. Recorte sem cena utilizável vai para PASTA/cache_falhas.jsonl com o motivo,
// gravado na hora (se o programa for interrompido, nada se perde).
// Com --swir também guarda as bandas B11 e B12 (infravermelho de ondas curtas), usadas no treino do modelo.
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb } from '../../config/dbConfig.js';
import runService from '../../service/runService.js';
import sceneService from '../../service/sceneService.js';
import { createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { readCanonicalSceneBands } from '../../utils/geo/core/cogBandReader.js';
import { bboxOfPolygon, type CandidateScene, chipDir, loadChip, pickBestScene, sameChip, saveChip } from './chipCache.js';
import { chipPolygon4674, sceneWindowsFor, type SceneWindow } from './chips.js';
import type { ChipSpec } from './labelTypes.js';
import { parseWorkDirArg, readJson } from './workDir.js';

const argv = process.argv.slice(2);
const dir = parseWorkDirArg(argv);
const flag = (name: string) => argv.some((item) => item === `--${name}`);
const value = (name: string) => argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const providers = flag('with-aws') ? (['inpe_bdc', 'aws_earth_search'] as const) : (['inpe_bdc'] as const);
const concurrency = Number(value('concurrency') ?? 2);
const withSwir = flag('swir');

const FAKE_CASE_ID = '00000000-0000-4000-8000-000000000000';

async function chooseScene(chip: ChipSpec, aoi: ReturnType<typeof chipPolygon4674>, window: SceneWindow, targetDate: string) {
	const found = await sceneService.searchWindow({
		caseId: FAKE_CASE_ID,
		envelope: { aoiGeoJson: aoi as never, utmSrid: chip.utmSrid },
		window,
		providers: [...providers],
		maxGlobalCloudPct: 60,
		limit: 4,
	});
	const candidates: CandidateScene[] = found.candidates.map((candidate) => ({
		provider: candidate.provider,
		collection: candidate.collection,
		itemIds: candidate.itemIds,
		acquiredAt: candidate.acquiredAt,
		aoiCloudPct: candidate.aoiCloudPct,
		aoiCoveragePct: candidate.aoiCoveragePct,
	}));
	return { best: pickBestScene(candidates, targetDate), providerWarnings: found.providerWarnings.length };
}

async function processChip(chip: ChipSpec): Promise<string> {
	const saved = await loadChip(dir, chip.id);
	if (saved && sameChip(saved.meta.chip, chip)) return 'já guardado';
	const aoi = chipPolygon4674(chip.center, chip.sideM, chip.utmSrid);
	const windows = sceneWindowsFor(chip.imageDate!);

	const t1 = await chooseScene(chip, aoi, windows.t1, chip.imageDate!);
	if (!t1.best) return 'sem cena T1 utilizável';
	const t0 = await chooseScene(chip, aoi, windows.t0, windows.t0.to);
	if (!t0.best) return 'sem cena T0 utilizável';

	const grid = createCanonicalGrid(aoi as never, chip.utmSrid);
	const aoiBbox = bboxOfPolygon(aoi);
	const readScene = async (scene: CandidateScene, field: 't0' | 't1') => {
		const meta = await runService.verifySceneSelectionOnProvider({
			selection: { provider: scene.provider as never, collection: scene.collection, itemIds: scene.itemIds },
			field,
			aoiGeoJson: aoi as never,
			aoiBbox,
			utmSrid: chip.utmSrid,
		});
		return readCanonicalSceneBands({
			grid,
			provider: scene.provider as never,
			items: meta.items.map((item) => item.raw),
			opticalBands: 'all',
			withSwir,
		});
	};
	const [bands0, bands1] = await Promise.all([readScene(t0.best, 't0'), readScene(t1.best, 't1')]);
	await saveChip(dir, { chip, t0: t0.best, t1: t1.best, pixelCount: grid.pixelCount }, bands0, bands1);
	return `ok T0 ${t0.best.acquiredAt} T1 ${t1.best.acquiredAt} (${chipDir(dir, chip.id)})`;
}

const all = await readJson<ChipSpec[]>(path.join(dir, 'chips.json'));
const only = value('only')?.split(',');
const limit = value('limit') ? Number(value('limit')) : Infinity;
const queue = all.filter((chip) => !only || only.includes(chip.id)).slice(0, limit);
let failureCount = 0;
let done = 0;

async function worker(): Promise<void> {
	for (let chip = queue.shift(); chip; chip = queue.shift()) {
		const started = Date.now();
		let message: string;
		try {
			message = await processChip(chip);
		} catch (error) {
			message = `ERRO ${(error as Error).message.slice(0, 160)}`;
		}
		if (!message.startsWith('ok') && message !== 'já guardado') {
			failureCount++;
			await appendFile(path.join(dir, 'cache_falhas.jsonl'), `${JSON.stringify({ id: chip.id, reason: message })}\n`);
		}
		done++;
		const line = `${new Date().toISOString().slice(11, 19)} #${done} ${chip.id} ${message} (${((Date.now() - started) / 1000).toFixed(0)} s)`;
		console.log(line);
		await appendFile(path.join(dir, 'cache.log'), `${line}\n`);
	}
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));
const finalLine = `${new Date().toISOString().slice(11, 19)} TERMINADO: ${done} processados, ${failureCount} sem imagem utilizável ou com erro`;
console.log(finalLine);
await appendFile(path.join(dir, 'cache.log'), `${finalLine}\n`);
await closeDb();
process.exit(0);
