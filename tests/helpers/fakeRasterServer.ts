// Servidor de rasters simulado para testes: devolve GeoTIFFs de uma banda, em pedaços (HTTP Range).
import { writeArrayBuffer } from 'geotiff';
import type { SafeFetchOptions } from '../../src/utils/helpers/antiSsrfHttp.js';

export interface FakeBand {
	originX: number;
	originY: number;
	pixelSizeM: number;
	width: number;
	height: number;
	epsg: number;
	// Valor de cada pixel (16 bits sem sinal)
	value: (column: number, row: number) => number;
}

export function buildFakeBand(band: FakeBand): ArrayBuffer {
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

// Responde pelo final do caminho da URL (ex.: "red.tif"); o que não existir devolve 404
export function fakeFilesFetch(files: Record<string, ArrayBuffer>): SafeFetchOptions & { requests: string[] } {
	const requests: string[] = [];

	const fetchFn = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		requests.push(url.pathname);
		const content = files[url.pathname.split('/').pop()!];
		if (!content) return new Response('não existe', { status: 404 });

		const file = Buffer.from(content);
		const match = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '');
		if (!match) return new Response(file, { status: 200 });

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
		maxAttempts: 1,
	};
}
