// Simula o INPE nos testes: um catálogo STAC e um GeoTIFF colorido servido em pedaços (Range).
import { writeArrayBuffer } from 'geotiff';
import type { SafeFetchOptions } from '../../src/utils/helpers/antiSsrfHttp.js';

export const FAKE_TCI_HREF = 'https://data.inpe.br/bdc/data/teste/cena.tif';

export interface FakeImage {
	originX: number;
	originY: number;
	pixelSizeM: number;
	width: number;
	height: number;
	epsg: number;
	// Cor de cada pixel; [0, 0, 0] significa "sem dado"
	color: (column: number, row: number) => [number, number, number];
}

export function buildFakeGeoTiff(image: FakeImage): ArrayBuffer {
	const values = new Uint8Array(image.width * image.height * 3);
	for (let row = 0; row < image.height; row++) {
		for (let column = 0; column < image.width; column++) {
			values.set(image.color(column, row), (row * image.width + column) * 3);
		}
	}
	return writeArrayBuffer(values, {
		width: image.width,
		height: image.height,
		BitsPerSample: [8, 8, 8],
		SampleFormat: [1, 1, 1],
		SamplesPerPixel: 3,
		PhotometricInterpretation: 2,
		ModelPixelScale: [image.pixelSizeM, image.pixelSizeM, 0],
		ModelTiepoint: [0, 0, 0, image.originX, image.originY, 0],
		ProjectedCSTypeGeoKey: image.epsg,
		GTModelTypeGeoKey: 1,
		GTRasterTypeGeoKey: 1,
	});
}

export interface FakeBand {
	originX: number;
	originY: number;
	pixelSizeM: number;
	width: number;
	height: number;
	epsg: number;
	// Número digital de cada pixel (0 = sem dado)
	value: (column: number, row: number) => number;
}

// Banda única de 16 bits, como as do CBERS-4A L4 (pancromática e cores)
export function buildFakeBandTiff(band: FakeBand): ArrayBuffer {
	const values = new Uint16Array(band.width * band.height);
	for (let row = 0; row < band.height; row++) {
		for (let column = 0; column < band.width; column++) {
			values[row * band.width + column] = band.value(column, row);
		}
	}
	return writeArrayBuffer(values, {
		width: band.width,
		height: band.height,
		BitsPerSample: [16],
		SampleFormat: [1],
		SamplesPerPixel: 1,
		PhotometricInterpretation: 1,
		ModelPixelScale: [band.pixelSizeM, band.pixelSizeM, 0],
		ModelTiepoint: [0, 0, 0, band.originX, band.originY, 0],
		ProjectedCSTypeGeoKey: band.epsg,
		GTModelTypeGeoKey: 1,
		GTRasterTypeGeoKey: 1,
	});
}

export function fakeCbersFetch(options: {
	features?: unknown[];
	image?: ArrayBuffer;
	// Um arquivo por endereço (cenas que têm uma imagem para cada banda)
	imagesByUrl?: Record<string, ArrayBuffer>;
	searchStatus?: number;
}): SafeFetchOptions & { requests: string[] } {
	const requests: string[] = [];

	const fetchFn = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const url = String(input);
		requests.push(url);

		if (url.endsWith('/search')) {
			return new Response(JSON.stringify({ features: options.features ?? [] }), { status: options.searchStatus ?? 200 });
		}

		const file = Buffer.from(options.imagesByUrl?.[url] ?? options.image!);
		const range = new Headers(init?.headers).get('range');
		const match = /bytes=(\d+)-(\d+)/.exec(range ?? '');
		if (!match) {
			return new Response(file, { status: 200 });
		}
		const start = Number(match[1]);
		const end = Math.min(Number(match[2]), file.length - 1);
		return new Response(file.subarray(start, end + 1), {
			status: 206,
			headers: { 'content-range': `bytes ${start}-${end}/${file.length}` },
		});
	};

	return {
		requests,
		fetchFn: fetchFn as typeof fetch,
		lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
		baseBackoffMs: 1,
	};
}
