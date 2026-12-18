// Tipos compartilhados pelos passos de montagem do pacote da série.
import type { CartographyRunBundle } from '../../repository/cartographyRepository.js';
import type seriesRepository from '../../repository/seriesRepository.js';

type SeriesDetail = NonNullable<Awaited<ReturnType<typeof seriesRepository.findDetailById>>>;
export type SeriesRow = SeriesDetail['series'];
export type EpochRow = SeriesDetail['epochs'][number];
export type RunRow = SeriesDetail['runs'][number];

// Caixa em UTM: [oeste, sul, leste, norte]
export type Bbox = [number, number, number, number];
// Anéis de polígono em graus (lon, lat)
export type Rings = ReadonlyArray<ReadonlyArray<[number, number]>>;

// Um arquivo que vai para dentro do .zip
export interface PackageFile {
	path: string;
	buffer: Buffer;
	mimeType: string;
}

// Uma comparação entre dois anos da série, com a execução e seus dados carregados
export interface Comparison {
	run: RunRow;
	bundle: CartographyRunBundle;
	from: EpochRow;
	to: EpochRow;
}

// Tudo que se lê do banco e do armazenamento antes de desenhar qualquer coisa
export interface LoadedSeries {
	seriesId: string;
	series: SeriesRow;
	epochs: EpochRow[];
	epochByYear: Map<number, EpochRow>;
	// Primeira execução: a AOI, o município e o estado são os mesmos em todas
	first: CartographyRunBundle;
	// Anos com raster RGB, do mais antigo para o mais recente
	years: number[];
	rasterByYear: Map<number, Buffer>;
	comparisons: Comparison[];
}

// Uma prancha do PDF; pngPath nulo = a prancha não vira PNG avulso
export interface Sheet {
	html: string;
	pngPath: string | null;
}
