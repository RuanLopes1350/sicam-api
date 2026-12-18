// Passo 1: lê a série, as execuções e os rasters RGB de cada ano, e confere se o pacote está completo.
import type { CartographyRunBundle } from '../../repository/cartographyRepository.js';
import cartographyRepository from '../../repository/cartographyRepository.js';
import seriesRepository from '../../repository/seriesRepository.js';
import { storageRepository } from '../../repository/storageRepository.js';
import { DomainError } from '../../utils/helpers/domainError.js';
import { sha256 } from '../seriesPackageFormat.js';
import type { Comparison, LoadedSeries } from './packageTypes.js';

// Só comparações revisáveis ou já emitidas entram no pacote
const COMPARABLE_RUN_STATUS = new Set(['ready_for_review', 'exporting', 'frozen']);

// Baixa o raster RGB de uma execução e confere o hash guardado
async function downloadRaster(bundle: CartographyRunBundle, type: 't0_rgb' | 't1_rgb'): Promise<Buffer | null> {
	const meta = bundle.rastersByType[type];
	if (!meta) return null;
	const object = await storageRepository.getPrivateObjectBytes(meta.storageKey, meta.storageBucket);
	if (sha256(object.buffer) !== meta.sha256) {
		throw new DomainError('ERR_INTERNAL_SERVER_ERROR', `Divergência de integridade no raster ${type}.`);
	}
	return object.buffer;
}

export async function loadSeriesData(
	seriesId: string,
	progress: (pct: number, step: string) => Promise<void>,
): Promise<LoadedSeries> {
	const detail = await seriesRepository.findDetailById(seriesId);
	if (!detail) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série multitemporal não encontrada.');
	const { series, epochs, runs } = detail;
	const epochById = new Map(epochs.map((epoch) => [epoch.id, epoch]));

	const usableRuns = runs.filter((run) => COMPARABLE_RUN_STATUS.has(run.status) && run.fromEpochId && run.toEpochId);
	if (usableRuns.length === 0) {
		throw new DomainError('ERR_RUN_NOT_REVIEWABLE', 'A série ainda não tem comparações concluídas para exportar.');
	}

	await progress(10, 'Carregando comparações, rasters e feições');
	const bundles = new Map<string, CartographyRunBundle>();
	for (const run of usableRuns) {
		const bundle = await cartographyRepository.findCartographyRunBundle(run.runId);
		if (bundle) bundles.set(run.runId, bundle);
	}
	// O pacote precisa de todas as comparações: uma execução sem dados carregados interrompe a exportação
	if (bundles.size < usableRuns.length) {
		throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execuções da série indisponíveis.');
	}

	// Raster RGB por ano (T0 do par "de" e T1 do par "para"; o mesmo ano em dois pares só é baixado uma vez)
	const rasterByYear = new Map<number, Buffer>();
	for (const run of usableRuns) {
		const bundle = bundles.get(run.runId)!;
		const from = epochById.get(run.fromEpochId!)!;
		const to = epochById.get(run.toEpochId!)!;
		if (!rasterByYear.has(from.year)) {
			const raster = await downloadRaster(bundle, 't0_rgb');
			if (raster) rasterByYear.set(from.year, raster);
		}
		if (!rasterByYear.has(to.year)) {
			const raster = await downloadRaster(bundle, 't1_rgb');
			if (raster) rasterByYear.set(to.year, raster);
		}
	}
	const years = [...rasterByYear.keys()].sort((a, b) => a - b);

	// Trava de integridade: o pacote precisa cobrir TODAS as comparações e TODOS os anos do plano
	if (usableRuns.length < runs.length) {
		throw new DomainError(
			'ERR_RUN_NOT_REVIEWABLE',
			`Exportação interrompida: só ${usableRuns.length} de ${runs.length} comparações da série estão concluídas.`,
		);
	}
	const plannedYears = series.planSummary?.years ?? [];
	const missingYears = plannedYears.filter((year) => !years.includes(year));
	if (missingYears.length > 0) {
		throw new DomainError(
			'ERR_RUN_NOT_REVIEWABLE',
			`Exportação interrompida: faltam imagens dos anos ${missingYears.join(', ')} previstos no plano.`,
		);
	}

	const comparisons: Comparison[] = usableRuns
		.map((run) => ({ run, bundle: bundles.get(run.runId)!, from: epochById.get(run.fromEpochId!)!, to: epochById.get(run.toEpochId!)! }))
		.filter((comparison) => rasterByYear.has(comparison.to.year))
		.sort((a, b) => a.from.year - b.from.year || a.to.year - b.to.year);

	return {
		seriesId,
		series,
		epochs,
		epochByYear: new Map(epochs.map((epoch) => [epoch.year, epoch])),
		first: [...bundles.values()][0]!,
		years,
		rasterByYear,
		comparisons,
	};
}
