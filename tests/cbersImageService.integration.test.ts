import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeS3, ensurePrivateBucket } from '../src/config/s3Config.js';
import { buildCbersFrameRequest, CbersImageService } from '../src/service/cbersImageService.js';
import { WAYBACK_SOURCE_LABEL } from '../src/service/seriesPackage/sharpImages.js';
import { buildHighResImages, type HighResDependencies, type HighResInput, prefetchCbersImages } from '../src/service/seriesHighResImages.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';
import { buildFakeGeoTiff, FAKE_TCI_HREF, fakeCbersFetch } from './helpers/fakeCbers.js';

// Pixels espalhados com cada cor no extremo dão à cena a escala inteira em qualquer recorte: o contraste não a apaga,
// e o verde continua verde. Nenhum deles conta como nuvem, porque são muito coloridos
type Rgb = [number, number, number];
const EXTREMES: Rgb[] = [[255, 200, 10], [10, 200, 255], [10, 1, 10]];
const textured = (column: number, row: number, color: Rgb): Rgb => EXTREMES[(column + 3 * row) % 7] ?? color;

// Cena fictícia de 400 m x 400 m, verde
const image = buildFakeGeoTiff({
	originX: 812_000,
	originY: 8_594_000,
	pixelSizeM: 2,
	width: 200,
	height: 200,
	epsg: 32720,
	color: (column, row) => textured(column, row, [10, 200, 10]),
});

const utmSrid = 31980;
const insideScene: [number, number, number, number] = [812_000, 8_593_600, 812_400, 8_594_000];

// Identificadores novos a cada execução, para o cache de uma rodada não valer na seguinte
const run = randomUUID().slice(0, 8);
const feature = (name: string, date: string) => ({
	id: `${name}-${run}`,
	properties: { datetime: `${date}T00:00:00Z` },
	assets: { tci: { href: FAKE_TCI_HREF } },
});
const features = [feature('janeiro', '2024-01-10'), feature('julho', '2024-07-10')];

function service(fetch = fakeCbersFetch({ features, image })) {
	const cbers = new CbersImageService();
	cbers.setFetchForTesting(fetch);
	return cbers;
}

beforeAll(async () => {
	await ensurePrivateBucket();
});

afterAll(async () => {
	await closeS3();
});

describe('tamanho do recorte CBERS', () => {
	it('usa 2 m por pixel, limita o lado maior e tem um mínimo', () => {
		expect(buildCbersFrameRequest(utmSrid, insideScene)).toMatchObject({ widthPx: 200, heightPx: 200 });
		expect(buildCbersFrameRequest(utmSrid, [0, 0, 10_000, 5_000])).toMatchObject({ widthPx: 2048, heightPx: 1024 });
		expect(buildCbersFrameRequest(utmSrid, [0, 0, 20, 20])).toMatchObject({ widthPx: 64, heightPx: 64 });
	});
});

describe('escolha da imagem CBERS', () => {
	const request = buildCbersFrameRequest(utmSrid, insideScene);

	it('fica desligada nos testes até receber um servidor simulado, e quando se pede Sentinel', async () => {
		const off = new CbersImageService();
		expect(off.isEnabled()).toBe(false);
		expect(await off.findImage({ choice: 'auto', request, targetDate: '2024-07-01' })).toBeNull();
		expect(await off.listOptions({ request, targetDate: '2024-07-01' })).toEqual([]);
		expect(await service().findImage({ choice: 'sentinel', request, targetDate: '2024-07-01' })).toBeNull();
	});

	it('escolhe a cena mais próxima da data e reaproveita o recorte guardado', async () => {
		const fetch = fakeCbersFetch({ features, image });
		const cbers = service(fetch);

		const first = await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });
		expect(first!.sceneId).toBe(`julho-${run}`);
		expect((await sharp(first!.png).metadata()).width).toBe(200);

		const reads = fetch.requests.filter((url) => url.endsWith('.tif')).length;
		const second = await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });
		expect(second!.png.equals(first!.png)).toBe(true);
		expect(fetch.requests.filter((url) => url.endsWith('.tif'))).toHaveLength(reads);
	});

	it('pula a cena apagada demais, que só aparece nas miniaturas e na escolha do analista', async () => {
		const faded = buildFakeGeoTiff({ originX: 812_000, originY: 8_594_000, pixelSizeM: 2, width: 200, height: 200, epsg: 32720, color: (column) => [130 + (column % 3), 140, 190] });
		const found = [
			{ ...feature('apagada', '2024-07-01'), assets: { tci: { href: 'https://data.inpe.br/bdc/data/teste/apagada.tif' } } },
			feature('boa', '2024-07-20'),
		];
		const cbers = service(fakeCbersFetch({ features: found, image, imagesByUrl: { 'https://data.inpe.br/bdc/data/teste/apagada.tif': faded } }));

		expect((await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' }))!.sceneId).toBe(`boa-${run}`);
		// Lida do cache, continua marcada como apagada
		expect((await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' }))!.sceneId).toBe(`boa-${run}`);
		expect((await cbers.listOptions({ request, targetDate: '2024-07-01' })).map((option) => option.lowContrast)).toEqual([true, false]);
		expect((await cbers.findImage({ choice: `apagada-${run}`, request, targetDate: '2024-07-01' }))!.sceneId).toBe(`apagada-${run}`);
	});

	it('respeita a cena escolhida pelo analista', async () => {
		const chosen = await service().findImage({ choice: `janeiro-${run}`, request, targetDate: '2024-07-01' });
		expect(chosen!.acquiredAt).toBe('2024-01-10');
		expect(await service().findImage({ choice: 'cena-que-nao-existe', request, targetDate: '2024-07-01' })).toBeNull();
	});

	it('não usa cena que deixe buraco no mapa, mas a mostra nas miniaturas', async () => {
		const partly = buildCbersFrameRequest(utmSrid, [811_800, 8_593_600, 812_200, 8_594_000]);

		expect(await service().findImage({ choice: 'auto', request: partly, targetDate: '2024-07-01' })).toBeNull();
		const options = await service().listOptions({ request: partly, targetDate: '2024-07-01' });
		expect(options.map((option) => Math.round(option.validPct))).toEqual([50, 50]);
	});

	it('falha de rede sobe a falha (a exportação não pode seguir com imagem borrada); a miniatura ilegível só some da lista', async () => {
		const down = fakeCbersFetch({ searchStatus: 400 });
		await expect(service(down).findImage({ choice: 'auto', request, targetDate: '2024-07-01' })).rejects.toThrow(/HTTP 400/);
		// arquivo ilegível: a busca funciona, a leitura de cada miniatura falha
		const broken = fakeCbersFetch({ features: [feature('quebrada', '2024-05-05')], image: new ArrayBuffer(16) });
		expect(await service(broken).listOptions({ request, targetDate: '2024-07-01' })).toEqual([]);
		await expect(service(broken).findImage({ choice: 'auto', request, targetDate: '2024-07-01' })).rejects.toMatchObject({
			errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE',
		});
	});
});

describe('nuvem sobre o lote na escolha da cena', () => {
	const request = buildCbersFrameRequest(utmSrid, insideScene);
	// Lote de 100 m x 100 m: colunas 50 a 99 e linhas 100 a 149 da cena fictícia
	const corners: Array<[number, number]> = [
		[812_100, 8_593_700],
		[812_200, 8_593_700],
		[812_200, 8_593_800],
		[812_100, 8_593_800],
		[812_100, 8_593_700],
	];
	const lotRings = [corners.map(([x, y]) => projectCoords(`EPSG:${utmSrid}`, 'EPSG:4674', x, y))];

	// Cena verde com nuvem nas primeiras colunas do lote (50 colunas cobrem o lote todo)
	const cloudyScene = (cloudColumns: number) =>
		buildFakeGeoTiff({
			originX: 812_000,
			originY: 8_594_000,
			pixelSizeM: 2,
			width: 200,
			height: 200,
			epsg: 32720,
			// A nuvem cobre tudo onde passa; fora dela, verde com textura
			color: (column, row) =>
				column >= 50 && column < 50 + cloudColumns && row >= 100 && row < 150 ? [235, 235, 238] : textured(column, row, [10, 200, 10]),
		});

	// Cada cena tem a sua data e a sua quantidade de nuvem sobre o lote, em colunas
	function scenes(list: Array<[string, string, number]>) {
		const imagesByUrl: Record<string, ArrayBuffer> = {};
		const found = list.map(([name, date, cloudColumns]) => {
			const href = `https://data.inpe.br/bdc/data/teste/${name}-${cloudColumns}.tif`;
			imagesByUrl[href] = cloudyScene(cloudColumns);
			return { ...feature(`${name}${cloudColumns}`, date), assets: { tci: { href } } };
		});
		return service(fakeCbersFetch({ features: found, imagesByUrl }));
	}

	const find = (cbers: CbersImageService) => cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01', lotRings });

	const decided = (approved: string[] = [], rejected: string[] = []) => ({
		approved: new Set(approved.map((name) => `${name}-${run}`)),
		rejected: new Set(rejected.map((name) => `${name}-${run}`)),
	});
	const findWith = (cbers: CbersImageService, decisions: ReturnType<typeof decided>) =>
		cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01', lotRings, decisions });

	it('cena limpa sobre o lote é aceita sem perguntar', async () => {
		const image = await find(scenes([['limpa', '2024-07-02', 0]]));

		expect(image).toMatchObject({ sceneId: `limpa0-${run}` });
		expect(image!.needsReview).toBeUndefined();
	});

	it('a cena mais próxima em dúvida é perguntada; recusada, entra a próxima sem dúvida; aprovada, é usada', async () => {
		const cbers = scenes([
			['perto', '2024-07-02', 50],
			['outra', '2024-07-20', 40],
			['longe', '2024-08-10', 0],
		]);

		expect(await find(cbers)).toMatchObject({ sceneId: `perto50-${run}`, needsReview: true, lotCloudPct: 100 });
		const afterReject = await findWith(cbers, decided([], ['perto50']));
		expect(afterReject).toMatchObject({ sceneId: `longe0-${run}` });
		expect(afterReject!.needsReview).toBeUndefined();
		expect(await findWith(cbers, decided(['perto50']))).toMatchObject({ sceneId: `perto50-${run}` });
		// Sem informar o lote, a escolha é só pela data e não há o que perguntar
		expect((await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' }))!.needsReview).toBeUndefined();
	});

	it('recusada e sem nenhuma sem dúvida, pergunta a próxima em dúvida; recusadas todas, não há imagem', async () => {
		const cbers = scenes([
			['a', '2024-07-02', 50],
			['b', '2024-07-10', 25],
			['c', '2024-07-20', 40],
		]);

		expect(await findWith(cbers, decided([], ['a50']))).toMatchObject({ sceneId: `b25-${run}`, needsReview: true });
		expect(await findWith(cbers, decided([], ['a50', 'b25', 'c40']))).toBeNull();
	});
});

describe('imagens avulsas de alta resolução', () => {
	const input: HighResInput = {
		years: [2024],
		dateOfYear: (year) => `${year}-07-01`,
		frame: { bboxUtm: insideScene, widthPx: 40, heightPx: 40, utmSrid, upscale: 1, crop: { left: 0, top: 0, width: 40, height: 40 } },
		utmSrid,
		aoiRings: [],
		aoiCenterLonLat: [-60.1, -12.7],
		useWayback: true,
	};
	const vintage = {
		releaseNum: 1,
		itemId: 'i',
		itemTitle: 't',
		releaseDate: '2024-06-01',
		captureDate: null,
		effectiveDate: 'sem data',
		resolutionM: 0.5,
		providerLabel: 'Teste',
		maxZoom: 18,
		tileUrlTemplate: 'x',
	};
	const png = (width: number, height: number) =>
		sharp({ create: { width, height, channels: 3, background: '#123456' } }).png().toBuffer();

	function waybackDeps(changes: Partial<HighResDependencies> = {}): HighResDependencies {
		return {
			cbers: new CbersImageService(),
			discoverWayback: async () => ({ maxZoom: 18, vintages: [vintage] }),
			composeWayback: async (params) => ({ buffer: await png(params.targetWidthPx, params.targetHeightPx), zoom: params.maxZoom }),
			...changes,
		};
	}

	it('avisa cada ano antes de buscar a imagem dele', async () => {
		const onYear = vi.fn(async () => undefined);

		await buildHighResImages({ ...input, years: [2023, 2024], onYear }, waybackDeps({ cbers: service() }));

		expect(onYear.mock.calls).toEqual([[2023, 1, 2], [2024, 2, 2]]);
	});

	it('prefere o CBERS e nem consulta o Wayback', async () => {
		const result = await buildHighResImages(input, waybackDeps({
			cbers: service(),
			discoverWayback: async () => {
				throw new Error('não deveria ser chamado');
			},
		}));

		expect(result.items[0]).toMatchObject({ year: 2024, source: 'CBERS-4A/WPM 2 m (INPE)' });
		expect(result.files.map((file) => file.path)).toEqual([
			'anos/2024/2024_alta_resolucao.jpg',
			'anos/2024/2024_alta_resolucao.jgw',
			'anos/2024/2024_alta_resolucao_mascara_aoi.jpg',
			'anos/2024/2024_alta_resolucao_mascara_aoi.jgw',
		]);
		expect(result.notes).toEqual([]);
		// A imagem de 2 m fica à disposição do quadro temporal e das pranchas
		expect(result.items[0]).toMatchObject({ fusedBySicam: false, cloudPctEstimate: 0 });
		expect(result.images.get(2024)).toMatchObject({ sensor: 'CBERS-4A/WPM 2 m (INPE)', acquiredAt: '2024-07-10', bboxUtm: insideScene });
	});

	it('imagem fundida pelo SICAM (coleção L4) é identificada como tal e a moldura baixada pode ser maior que a das imagens avulsas', async () => {
		const found = { sceneId: 'L4-2021', acquiredAt: '2021-07-29', png: await png(100, 100), validPct: 100, cloudPct: 3.456, fusedBySicam: true, widthPx: 100, heightPx: 100, bboxUtm: insideScene };
		const requests: Array<[number, number, number, number]> = [];
		const wider: [number, number, number, number] = [insideScene[0] - 200, insideScene[1] - 200, insideScene[2] + 200, insideScene[3] + 200];

		const result = await buildHighResImages(
			{ ...input, years: [2021], fetchBboxUtm: wider },
			waybackDeps({
				cbers: {
					findImage: async (params: { request: { bboxUtm: [number, number, number, number] } }) => {
						requests.push(params.request.bboxUtm);
						return { ...found, widthPx: 400, heightPx: 400, png: await png(400, 400) };
					},
				} as unknown as CbersImageService,
			}),
		);

		expect(requests).toEqual([wider]);
		expect(result.items[0]).toMatchObject({ year: 2021, source: 'CBERS-4A/WPM 2 m (INPE), fusão feita pelo SICAM', fusedBySicam: true, cloudPctEstimate: 3.5 });
		expect(result.images.get(2021)).toMatchObject({ sensor: 'CBERS-4A/WPM 2 m (INPE), fusão feita pelo SICAM', bboxUtm: wider });
		// Os arquivos avulsos cobrem só a moldura das imagens avulsas: 400 m a 2 m por pixel (recorte de 800 m em 400 px)
		expect(result.items[0]).toMatchObject({ widthPx: 200, heightPx: 200 });
	});

	it('num lote pequeno os arquivos saem no tamanho da moldura do ano e o manifesto guarda a resolução da foto', async () => {
		const found = { sceneId: 'L4-2021', acquiredAt: '2021-07-29', png: await png(200, 200), validPct: 100, cloudPct: 0, fusedBySicam: false, widthPx: 200, heightPx: 200, bboxUtm: insideScene };

		const result = await buildHighResImages(
			{ ...input, years: [2021], frame: { ...input.frame, widthPx: 1600, heightPx: 1600 } },
			waybackDeps({ cbers: { findImage: async () => found } as unknown as CbersImageService }),
		);

		// 400 m de lado: 200 pixels na foto de 2 m, 1600 no arquivo
		expect(result.items[0]).toMatchObject({ widthPx: 1600, heightPx: 1600, pixelSizeM: 0.25, nativePixelSizeM: 2 });
		const file = (suffix: string) => result.files.find((item) => item.path === `anos/2021/2021_alta_resolucao${suffix}`)!.buffer;
		expect(await sharp(file('.jpg')).metadata()).toMatchObject({ width: 1600, height: 1600 });
		expect(await sharp(file('_mascara_aoi.jpg')).metadata()).toMatchObject({ width: 1600, height: 1600 });
		// O world file acompanha o pixel menor, e o arquivo continua no mesmo lugar do mapa
		expect(file('.jgw').toString().split('\n')[0]).toContain('0.25');
	});

	it('sem CBERS usa o Wayback, tentando um zoom menor quando o primeiro falha', async () => {
		const result = await buildHighResImages(input, waybackDeps({
			composeWayback: async (params) => {
				if (params.maxZoom === 18) throw new Error('tile ausente');
				return { buffer: await png(params.targetWidthPx, params.targetHeightPx), zoom: params.maxZoom };
			},
		}));

		expect(result.items[0]).toMatchObject({ source: 'Esri Wayback (World Imagery)', tileZoom: 17 });
	});

	it('a imagem do Wayback alimenta o quadro e as pranchas como a do CBERS: moldura baixada, data da foto e aviso do que foi usado', async () => {
		const wider: [number, number, number, number] = [insideScene[0] - 200, insideScene[1] - 200, insideScene[2] + 200, insideScene[3] + 200];
		const requested: Array<[number, number, number, number]> = [];

		const result = await buildHighResImages({ ...input, fetchBboxUtm: wider }, waybackDeps({
			composeWayback: async (params) => {
				requested.push(params.mapBboxUtm);
				return { buffer: await png(params.targetWidthPx, params.targetHeightPx), zoom: 17 };
			},
		}));

		expect(requested).toEqual([wider]);
		// Sem data de captura nem efetiva válida, vale a de lançamento da safra
		expect(result.images.get(2024)).toMatchObject({ sensor: WAYBACK_SOURCE_LABEL, acquiredAt: '2024-06-01', bboxUtm: wider, sceneId: 'wayback-1' });
		expect(result.notes).toEqual([expect.stringContaining('2024: sem imagem CBERS de 2 m limpa sobre o lote')]);
		expect(result.notes[0]).toContain('usada a imagem do Esri Wayback (Teste, fonte de 0.5 m, foto de 2024-06-01)');
		// Os arquivos avulsos cobrem só a moldura das imagens avulsas
		expect(result.items[0]).toMatchObject({ widthPx: expect.any(Number), tileZoom: 17 });
	});

	it('a data da foto do Wayback é a de captura quando existe, senão a efetiva', async () => {
		const withCapture = await buildHighResImages(input, waybackDeps({
			discoverWayback: async () => ({ maxZoom: 18, vintages: [{ ...vintage, captureDate: '2024-06-20T00:00:00Z' }] }),
		}));
		const withEffective = await buildHighResImages(input, waybackDeps({
			discoverWayback: async () => ({ maxZoom: 18, vintages: [{ ...vintage, effectiveDate: '2024-07-02' }] }),
		}));

		expect(withCapture.images.get(2024)?.acquiredAt).toBe('2024-06-20');
		expect(withEffective.images.get(2024)?.acquiredAt).toBe('2024-07-02');
	});

	it('usa a data efetiva da imagem quando ela é válida', async () => {
		const result = await buildHighResImages(input, waybackDeps({
			discoverWayback: async () => ({ maxZoom: 18, vintages: [{ ...vintage, effectiveDate: '2024-07-02' }] }),
		}));

		expect(result.items[0]).toMatchObject({ source: 'Esri Wayback (World Imagery)' });
	});

	it('explica quando não há imagem próxima, quando os tiles falham e quando o catálogo cai', async () => {
		const far = await buildHighResImages({ ...input, years: [2019] }, waybackDeps());
		expect(far.notes[0]).toContain('2019: sem imagem');

		const noTiles = await buildHighResImages(input, waybackDeps({
			composeWayback: async () => {
				throw new Error('fora do ar');
			},
		}));
		expect(noTiles.notes.join(' ')).toContain('falha ao baixar os tiles');

		const noCatalog = await buildHighResImages({ ...input, years: [2023, 2024] }, waybackDeps({
			discoverWayback: async () => {
				throw new Error('fora do ar');
			},
		}));
		// O catálogo fora do ar não impede a busca do CBERS nos anos seguintes; cada ano sem imagem tem o seu aviso
		expect(noCatalog.notes).toEqual([
			expect.stringContaining('2023: sem imagem CBERS de 2 m limpa sobre o lote e o catálogo Wayback está fora do ar'),
			expect.stringContaining('2024: sem imagem CBERS de 2 m limpa sobre o lote e o Wayback está fora do ar'),
		]);
	});

	it('avisa quando a consulta de datas do Wayback ficou incompleta e o ano não tem imagem', async () => {
		const result = await buildHighResImages(input, waybackDeps({
			discoverWayback: async () => ({ maxZoom: 18, vintages: [], incomplete: true }),
		}));

		expect(result.notes.join(' ')).toContain('2024: a consulta das datas do Wayback falhou');
	});

	it('guarda a miniatura da cena em dúvida para o analista responder', async () => {
		const found = { sceneId: 'cena-duvida', acquiredAt: '2024-08-05', png: await png(100, 100), validPct: 100, cloudPct: 0, fusedBySicam: false, widthPx: 100, heightPx: 100, bboxUtm: insideScene, needsReview: true, lotCloudPct: 12.64 };

		const result = await buildHighResImages(input, waybackDeps({ cbers: { findImage: async () => found } as unknown as CbersImageService }));

		expect(result.pendingReviews).toEqual([{ year: 2024, sceneId: 'cena-duvida', acquiredAt: '2024-08-05', cloudPct: 12.6, thumbnailPng: expect.any(Buffer) }]);
	});

	it('diz quais anos ficaram sem imagem por falha de consulta, e não por não existir', async () => {
		const noImage = { findImage: async () => null } as unknown as CbersImageService;
		const absent = await buildHighResImages(input, waybackDeps({ cbers: noImage, discoverWayback: async () => ({ maxZoom: 18, vintages: [] }) }));
		const incomplete = await buildHighResImages(input, waybackDeps({ cbers: noImage, discoverWayback: async () => ({ maxZoom: 18, vintages: [], incomplete: true }) }));
		const tiles = await buildHighResImages(input, waybackDeps({
			cbers: noImage,
			composeWayback: async () => {
				throw new Error('tiles fora');
			},
		}));
		const catalog = await buildHighResImages({ ...input, years: [2023, 2024] }, waybackDeps({
			cbers: noImage,
			discoverWayback: async () => {
				throw new Error('catálogo fora');
			},
		}));
		// Consulta incompleta e tiles que falham no mesmo ano contam uma vez só
		const both = await buildHighResImages(input, waybackDeps({
			cbers: noImage,
			discoverWayback: async () => ({ maxZoom: 18, vintages: [{ ...vintage, effectiveDate: '2024-06-20' }], incomplete: true }),
			composeWayback: async () => {
				throw new Error('tiles fora');
			},
		}));

		expect([absent.failedYears, incomplete.failedYears, tiles.failedYears, catalog.failedYears, both.failedYears]).toEqual([[], [2024], [2024], [2023, 2024], [2024]]);
	});

	it('com o Wayback desligado não inventa imagem', async () => {
		const result = await buildHighResImages({ ...input, useWayback: false }, waybackDeps());

		expect(result.files).toEqual([]);
		expect(result.items).toEqual([]);
		expect(result.images.size).toBe(0);
		expect(result.notes).toEqual([expect.stringContaining('2024: sem imagem CBERS de 2 m limpa sobre o lote')]);
	});
});

describe('aquecimento e leituras simultâneas do mesmo recorte', () => {
	const tifReads = (fetch: { requests: string[] }) => fetch.requests.filter((url) => url.endsWith('.tif')).length;

	it('dois pedidos do mesmo recorte ao mesmo tempo baixam uma vez só', async () => {
		// Duas molduras novas (ainda sem cache): uma lida por um pedido, outra por dois pedidos simultâneos
		const single = fakeCbersFetch({ features, image });
		await service(single).findImage({ choice: 'auto', request: buildCbersFrameRequest(utmSrid, [812_010, 8_593_610, 812_190, 8_593_790]), targetDate: '2024-07-01' });

		const shared = fakeCbersFetch({ features, image });
		const cbers = service(shared);
		const request = buildCbersFrameRequest(utmSrid, [812_020, 8_593_620, 812_200, 8_593_800]);
		const [a, b] = await Promise.all([
			cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' }),
			cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' }),
		]);

		expect(a!.png.equals(b!.png)).toBe(true);
		expect(tifReads(shared)).toBe(tifReads(single));
	});

	it('o aquecimento guarda o recorte de cada ano: o pacote depois não baixa nada', async () => {
		const fetch = fakeCbersFetch({ features, image });
		const cbers = service(fetch);
		const fetchBboxUtm: [number, number, number, number] = [812_030, 8_593_630, 812_210, 8_593_810];

		const found = await prefetchCbersImages({ years: [2024, 2023], dateOfYear: (year) => `${year}-07-01`, utmSrid, fetchBboxUtm }, { cbers });
		const reads = tifReads(fetch);
		const request = buildCbersFrameRequest(utmSrid, fetchBboxUtm);
		const later = await cbers.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });

		expect(found).toBe(2);
		expect(later).not.toBeNull();
		expect(tifReads(fetch)).toBe(reads);
	});

	it('ano sem imagem ou com falha de rede não derruba o aquecimento: o total conta só os que tinham', async () => {
		const offline = new CbersImageService();
		const found = await prefetchCbersImages(
			{ years: [2024], dateOfYear: () => '2024-07-01', utmSrid, fetchBboxUtm: insideScene },
			{ cbers: offline },
		);
		expect(found).toBe(0);

		const fails = service(fakeCbersFetch({ searchStatus: 400 }));
		const failed = await prefetchCbersImages(
			{ years: [2024, 2023], dateOfYear: (year) => `${year}-07-01`, utmSrid, fetchBboxUtm: [812_040, 8_593_640, 812_220, 8_593_820] },
			{ cbers: fails },
		);
		expect(failed).toBe(0);
	});
});
