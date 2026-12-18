import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCbersFrameRequest, CbersImageService, collectionForYear } from '../src/service/cbersImageService.js';
import { CBERS_COLLECTION, CBERS_L4_COLLECTION } from '../src/utils/geo/cbersClient.js';

// Catálogo, leitura das imagens e armazenamento são de mentira: aqui só se confere que cada ano vai para a
// coleção certa e que cena com nuvem é descartada
const mocks = vi.hoisted(() => ({
	search: vi.fn(),
	read: vi.fn(),
	readL4: vi.fn(),
	storage: { getPrivateObjectBytes: vi.fn(), putPrivateObject: vi.fn() },
}));
vi.mock('../src/utils/geo/cbersClient.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/utils/geo/cbersClient.js')>()),
	searchCbersScenes: mocks.search,
	readCbersFrame: mocks.read,
}));
vi.mock('../src/utils/geo/cbersL4Client.js', () => ({ readCbersL4Frame: mocks.readL4 }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));

const bands = { pan: 'https://data.inpe.br/p.tif', red: 'https://data.inpe.br/r.tif', green: 'https://data.inpe.br/g.tif', blue: 'https://data.inpe.br/b.tif' };
const l4Scene = (id: string, acquiredAt: string) => ({ id, acquiredAt, imageHref: bands.pan, l4Bands: bands });
const frameOf = (cloudPct: number, validPct = 100) => ({ png: Buffer.from('png'), validPct, cloudPct });

describe('coleção do INPE por ano', () => {
	it('a fusionada pronta vale de 2023 em diante; de 2020 a 2022 só há as bandas separadas; antes disso nada de 2 m', () => {
		expect(collectionForYear(2026)).toBe(CBERS_COLLECTION);
		expect(collectionForYear(2023)).toBe(CBERS_COLLECTION);
		expect(collectionForYear(2022)).toBe(CBERS_L4_COLLECTION);
		expect(collectionForYear(2020)).toBe(CBERS_L4_COLLECTION);
		expect(collectionForYear(2019)).toBeNull();
	});
});

describe('escolha da imagem CBERS por ano', () => {
	const request = buildCbersFrameRequest(31980, [812_000, 8_593_600, 812_400, 8_594_000]);
	const service = new CbersImageService();
	service.setFetchForTesting({});

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.storage.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		mocks.storage.putPrivateObject.mockResolvedValue(undefined);
	});

	it('busca na coleção L4 em 2021 e faz a fusão', async () => {
		mocks.search.mockResolvedValue([l4Scene('l4-a', '2021-07-29')]);
		mocks.readL4.mockResolvedValue(frameOf(0));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-20' });

		expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ collection: CBERS_L4_COLLECTION, fromDate: '2021-01-01', toDate: '2021-12-31' }));
		expect(mocks.readL4).toHaveBeenCalledOnce();
		expect(mocks.read).not.toHaveBeenCalled();
		expect(image).toMatchObject({ sceneId: 'l4-a', fusedBySicam: true, cloudPct: 0 });
	});

	it('busca na coleção fusionada em 2024, sem fusão do SICAM', async () => {
		mocks.search.mockResolvedValue([{ id: 'f-a', acquiredAt: '2024-07-10', imageHref: 'https://data.inpe.br/a.tif' }]);
		mocks.read.mockResolvedValue(frameOf(2));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });

		expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ collection: CBERS_COLLECTION }));
		expect(mocks.readL4).not.toHaveBeenCalled();
		expect(image).toMatchObject({ sceneId: 'f-a', fusedBySicam: false, cloudPct: 2 });
	});

	it('antes de 2020 não consulta o catálogo e não devolve imagem', async () => {
		expect(await service.findImage({ choice: 'auto', request, targetDate: '2018-07-01' })).toBeNull();
		expect(await service.listOptions({ request, targetDate: '2018-07-01' })).toEqual([]);
		expect(mocks.search).not.toHaveBeenCalled();
	});

	it('descarta a cena com nuvem e usa a próxima mais limpa', async () => {
		mocks.search.mockResolvedValue([l4Scene('nublada', '2021-07-29'), l4Scene('limpa', '2021-08-29')]);
		mocks.readL4.mockResolvedValueOnce(frameOf(30)).mockResolvedValueOnce(frameOf(1));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' });

		expect(image?.sceneId).toBe('limpa');
	});

	it('se todas as cenas têm nuvem, não devolve imagem (quem chama cai para a Sentinel-2 e avisa)', async () => {
		mocks.search.mockResolvedValue([l4Scene('a', '2021-07-29'), l4Scene('b', '2021-08-29')]);
		mocks.readL4.mockResolvedValue(frameOf(40));

		expect(await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).toBeNull();
	});

	it('cena que deixa buraco no mapa também é descartada, mesmo sem nuvem', async () => {
		mocks.search.mockResolvedValue([l4Scene('a', '2021-07-29')]);
		mocks.readL4.mockResolvedValue(frameOf(0, 60));

		expect(await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).toBeNull();
	});
});
