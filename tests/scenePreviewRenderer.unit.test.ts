import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	renderAoiCenteredScenePreview,
	SCENE_PREVIEW_HEIGHT,
	SCENE_PREVIEW_WIDTH,
} from '../src/utils/geo/scenePreviewRenderer.js';
import { INPE_BDC_ALBERS_CODE } from '../src/utils/geo/projRegistry.js';
import type { StacItemRaw } from '../src/utils/geo/stacClient.js';
import { aoiAround, buildFakeGeoTiffImage, type FakeImageSpec, UTM_SRID } from './helpers/fakeGeoTiff.js';

// Em vez de baixar imagens de verdade, cada endereço devolve uma imagem GeoTIFF de mentira
const mocks = vi.hoisted(() => ({ fromCustomClient: vi.fn() }));
vi.mock('geotiff', async (importOriginal) => ({
	...(await importOriginal<typeof import('geotiff')>()),
	fromCustomClient: mocks.fromCustomClient,
}));

// Imagem de mentira com valor variando de leve (ou chapado) a partir de um valor base
interface PreviewImageSpec extends Omit<FakeImageSpec, 'valueAt'> {
	baseDn: number;
	// Se verdadeiro, todo pixel tem o mesmo valor (imagem chapada)
	flat?: boolean;
}

const imagesByUrl = new Map<string, PreviewImageSpec>();

function buildFakeImage(spec: PreviewImageSpec) {
	return buildFakeGeoTiffImage({
		...spec,
		// Variação suave para o histograma não ficar com um valor só
		valueAt: (col, row) => spec.baseDn + (spec.flat ? 0 : ((col + row) % 40) * 25),
	});
}

const FULL = { west: -8000, east: 8000, south: -8000, north: 8000 };

function utmSpec(overrides: Partial<PreviewImageSpec> = {}): PreviewImageSpec {
	return { crs: `EPSG:${32720}`, geoKeys: { ProjectedCSTypeGeoKey: 32720 }, extent: FULL, baseDn: 2000, ...overrides };
}

// Cria um item do INPE com as três bandas, todas com a mesma imagem de mentira
function bdcItem(id: string, spec: PreviewImageSpec, properties: Record<string, unknown> = {}): StacItemRaw {
	const assets: StacItemRaw['assets'] = {};
	for (const band of ['B04', 'B03', 'B02']) {
		const href = `https://data.inpe.br/bdc/${id}_${band}.tif`;
		imagesByUrl.set(href, spec);
		assets[band] = { href };
	}
	return { id, properties: { datetime: '2026-11-22T14:18:01Z', ...properties }, assets } as StacItemRaw;
}

function render(items: StacItemRaw[], provider: 'inpe_bdc' | 'aws_earth_search' = 'inpe_bdc', aoi = aoiAround(0.002, 0.002)) {
	return renderAoiCenteredScenePreview({ aoiGeoJson: aoi, utmSrid: UTM_SRID, provider, items });
}

async function expectPng(result: Awaited<ReturnType<typeof render>>) {
	expect(result).not.toBeNull();
	expect(result!.contentType).toBe('image/png');
	const meta = await sharp(result!.buffer).metadata();
	expect([meta.format, meta.width, meta.height]).toEqual(['png', SCENE_PREVIEW_WIDTH, SCENE_PREVIEW_HEIGHT]);
}

describe('prévia da cena centrada na área', () => {
	beforeEach(() => {
		imagesByUrl.clear();
		mocks.fromCustomClient.mockReset();
		mocks.fromCustomClient.mockImplementation(async (client: { url: string }) => ({
			getImage: async () => buildFakeImage(imagesByUrl.get(client.url)!),
		}));
	});

	it('sem itens não há prévia', async () => {
		expect(await render([])).toBeNull();
		expect(mocks.fromCustomClient).not.toHaveBeenCalled();
	});

	it('monta o PNG 480x270 e para de abrir itens quando a imagem já está completa', async () => {
		const result = await render([bdcItem('full', utmSpec()), bdcItem('extra', utmSpec())]);

		await expectPng(result);
		// 3 bandas do primeiro item; o segundo nem é aberto
		expect(mocks.fromCustomClient).toHaveBeenCalledTimes(3);
	});

	it('área larga (mais larga que 16:9) também gera a prévia', async () => {
		const result = await render([bdcItem('wide', utmSpec())], 'inpe_bdc', aoiAround(0.02, 0.0014));

		await expectPng(result);
	});

	it('imagem chapada (um valor só) usa o contraste padrão', async () => {
		await expectPng(await render([bdcItem('flat', utmSpec({ flat: true }))]));
	});

	it('completa os buracos de um item com o próximo e pinta o que sobrou de escuro', async () => {
		const leftHalf = utmSpec({ extent: { ...FULL, east: 0 } });
		const rightPart = utmSpec({ extent: { ...FULL, west: -300, east: 400 } });

		await expectPng(await render([bdcItem('left', leftHalf), bdcItem('right', rightPart)]));
		// Sem o segundo item, o lado direito fica vazio mas ainda passa dos 10% mínimos
		await expectPng(await render([bdcItem('left-only', leftHalf)]));
	});

	it('sem 10% de pixels válidos, ou com a imagem fora da área, não há prévia', async () => {
		const sliver = utmSpec({ extent: { west: -8000, east: -1400, south: -8000, north: 8000 } });
		expect(await render([bdcItem('sliver', sliver)])).toBeNull();

		const farAway = utmSpec({ extent: { west: 50_000, east: 60_000, south: 50_000, north: 60_000 } });
		expect(await render([bdcItem('far', farAway)])).toBeNull();
	});

	it('leitura sem nenhuma banda descarta o item', async () => {
		expect(await render([bdcItem('empty', utmSpec({ emptyRead: true }))])).toBeNull();
	});

	describe('sistema de coordenadas da imagem', () => {
		it('lê do cabeçalho: projetado, geográfico e ignorando o código "definido pelo usuário"', async () => {
			await expectPng(await render([bdcItem('projected', utmSpec())]));

			const geographic = utmSpec({ crs: 'EPSG:4326', geoKeys: { GeographicTypeGeoKey: 4326 } });
			await expectPng(await render([bdcItem('geographic', geographic)]));

			const userDefinedProjected = utmSpec({
				crs: 'EPSG:4326',
				geoKeys: { ProjectedCSTypeGeoKey: 32767, GeographicTypeGeoKey: 4326 },
			});
			await expectPng(await render([bdcItem('user-defined', userDefinedProjected)]));

			const userDefinedBoth = utmSpec({
				crs: 'EPSG:32720',
				geoKeys: { ProjectedCSTypeGeoKey: 32767, GeographicTypeGeoKey: 32767 },
			});
			await expectPng(await render([bdcItem('both-user-defined', userDefinedBoth, { 'proj:epsg': 32720 })]));
		});

		it('sem código no cabeçalho usa o proj:epsg do item', async () => {
			const noKeys = utmSpec({ geoKeys: {} });

			await expectPng(await render([bdcItem('item-epsg', noKeys, { 'proj:epsg': 32720 })]));
		});

		it('sem nada no cabeçalho nem no item, o INPE usa Albers e os outros usam WGS 84', async () => {
			const albers = utmSpec({ crs: INPE_BDC_ALBERS_CODE, geoKeys: {} });
			await expectPng(await render([bdcItem('albers', albers, { 'proj:epsg': 'texto' })]));

			const wgs84 = utmSpec({ crs: 'EPSG:4326', geoKeys: {} });
			const awsItem = bdcItem('aws', wgs84);
			awsItem.assets = {
				red: { href: awsItem.assets!['B04']!.href },
				green: { href: awsItem.assets!['B03']!.href },
				blue: { href: awsItem.assets!['B02']!.href },
			};
			await expectPng(await render([awsItem], 'aws_earth_search'));
		});
	});
});
