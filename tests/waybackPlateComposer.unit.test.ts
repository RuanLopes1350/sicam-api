import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { composeWaybackUtmFramePng } from '../src/utils/geo/cartography/waybackPlateComposer.js';

// Servidor Wayback de mentira: devolve um tile verde ou o erro combinado no teste
async function frame(status: number) {
	const tile = await sharp({ create: { width: 256, height: 256, channels: 3, background: { r: 20, g: 160, b: 40 } } }).png().toBuffer();
	return composeWaybackUtmFramePng({
		releaseNum: 1,
		maxZoom: 15,
		utmSrid: 31980,
		mapBboxUtm: [812_000, 8_593_000, 812_300, 8_593_300],
		targetWidthPx: 64,
		targetHeightPx: 64,
		safeFetchOptions: {
			lookupFn: async () => [{ address: '52.218.10.20', family: 4 }],
			fetchFn: async () => new Response(status === 200 ? new Uint8Array(tile) : 'erro', { status }),
			maxAttempts: 1,
		},
	});
}

describe('imagem Wayback na moldura UTM', () => {
	it('monta a imagem a partir dos tiles', async () => {
		const result = await frame(200);

		const meta = await sharp(result.buffer).metadata();
		expect([meta.width, meta.height]).toEqual([64, 64]);
	});

	it('tile indisponível faz a montagem falhar com o endereço e o código HTTP', async () => {
		await expect(frame(404)).rejects.toThrow(/Tile Wayback indisponível .*HTTP 404/);
	});
});
