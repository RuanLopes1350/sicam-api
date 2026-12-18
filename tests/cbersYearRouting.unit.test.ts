import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCbersFrameRequest, CbersImageService, collectionsForWindow } from '../src/service/cbersImageService.js';
import { CBERS_COLLECTION, CBERS_L4_COLLECTION } from '../src/utils/geo/cbersClient.js';

// Catálogo, leitura das imagens e armazenamento são de mentira: aqui se confere em que coleções se procura,
// como a cena é escolhida (nuvem, cobertura) e o que acontece quando a rede falha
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
const readyScene = (id: string, acquiredAt: string) => ({ id, acquiredAt, imageHref: 'https://data.inpe.br/a.tif' });
const frameOf = (cloudPct: number, validPct = 100) => ({ png: Buffer.from('png'), validPct, cloudPct });

// O catálogo de mentira devolve as cenas de cada coleção
function catalog(byCollection: Record<string, unknown[]>) {
	mocks.search.mockImplementation(async (params: { collection: string }) => byCollection[params.collection] ?? []);
}

describe('coleções do INPE na janela de datas', () => {
	it('a pronta vale de 2023 em diante; as bandas separadas, de 2020 em diante; antes disso nada de 2 m', () => {
		expect(collectionsForWindow('2026-12-31')).toEqual([CBERS_COLLECTION, CBERS_L4_COLLECTION]);
		expect(collectionsForWindow('2023-01-01')).toEqual([CBERS_COLLECTION, CBERS_L4_COLLECTION]);
		expect(collectionsForWindow('2022-12-31')).toEqual([CBERS_L4_COLLECTION]);
		expect(collectionsForWindow('2020-01-01')).toEqual([CBERS_L4_COLLECTION]);
		expect(collectionsForWindow('2019-12-31')).toEqual([]);
	});
});

describe('escolha da imagem CBERS', () => {
	const request = buildCbersFrameRequest(31980, [812_000, 8_593_600, 812_400, 8_594_000]);
	const service = new CbersImageService();
	service.setFetchForTesting({});

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.storage.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		mocks.storage.putPrivateObject.mockResolvedValue(undefined);
	});

	it('em 2021 procura só nas bandas separadas e faz a fusão', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('l4-a', '2021-07-29')] });
		mocks.readL4.mockResolvedValue(frameOf(0));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-20' });

		expect(mocks.search).toHaveBeenCalledTimes(1);
		expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ collection: CBERS_L4_COLLECTION, fromDate: '2021-02-20', toDate: '2021-12-17' }));
		expect(mocks.read).not.toHaveBeenCalled();
		expect(image).toMatchObject({ sceneId: 'l4-a', fusedBySicam: true, cloudPct: 0 });
	});

	it('em 2024 procura nas duas coleções, usa a pronta e só funde quando a pronta não existe naquela data', async () => {
		catalog({
			[CBERS_COLLECTION]: [readyScene('pronta-0818', '2024-08-18')],
			[CBERS_L4_COLLECTION]: [l4Scene('l4-0818', '2024-08-18'), l4Scene('l4-0718', '2024-07-18')],
		});
		mocks.read.mockResolvedValue(frameOf(2));
		mocks.readL4.mockResolvedValue(frameOf(0));

		const first = await service.findImage({ choice: 'auto', request, targetDate: '2024-08-17' });
		expect(first).toMatchObject({ sceneId: 'pronta-0818', fusedBySicam: false, cloudPct: 2 });

		// A pronta de 18/08 está nublada: a próxima mais perto é a fundida de 18/07 (a L4 de 18/08 repete a data e não entra)
		mocks.read.mockResolvedValue(frameOf(40));
		const second = await service.findImage({ choice: 'auto', request, targetDate: '2024-08-17' });
		expect(second).toMatchObject({ sceneId: 'l4-0718', fusedBySicam: true });
		expect(mocks.readL4).toHaveBeenCalledTimes(1);
	});

	it('a janela cruza o ano: sem cena limpa no ano da data, vale a mais próxima do ano vizinho', async () => {
		catalog({ [CBERS_COLLECTION]: [readyScene('dezembro', '2022-12-20'), readyScene('abril', '2023-04-30')] });
		mocks.read.mockResolvedValue(frameOf(0));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2023-01-10' });

		expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ fromDate: '2022-08-13', toDate: '2023-06-09' }));
		expect(image?.sceneId).toBe('dezembro');
	});

	it('antes de 2020 não consulta o catálogo e não devolve imagem', async () => {
		expect(await service.findImage({ choice: 'auto', request, targetDate: '2018-07-01' })).toBeNull();
		expect(await service.listOptions({ request, targetDate: '2018-07-01' })).toEqual([]);
		expect(mocks.search).not.toHaveBeenCalled();
	});

	it('descarta a cena com nuvem e usa a próxima mais limpa', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('nublada', '2021-07-29'), l4Scene('limpa', '2021-08-29')] });
		mocks.readL4.mockResolvedValueOnce(frameOf(30)).mockResolvedValueOnce(frameOf(1));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' });

		expect(image?.sceneId).toBe('limpa');
		expect(mocks.readL4.mock.calls[0]![2]).toMatchObject({ maxCloudPct: 12 });
	});

	it('se todas as cenas têm nuvem, ou deixam buraco no mapa, não devolve imagem', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('a', '2021-07-29'), l4Scene('b', '2021-08-29')] });
		mocks.readL4.mockResolvedValue(frameOf(40));
		expect(await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).toBeNull();

		mocks.readL4.mockResolvedValue(frameOf(0, 60));
		expect(await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).toBeNull();
	});
});

describe('falhas de rede não viram imagem borrada em silêncio', () => {
	const request = buildCbersFrameRequest(31980, [812_000, 8_593_600, 812_400, 8_594_000]);
	const service = new CbersImageService();
	service.setFetchForTesting({});

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.storage.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		mocks.storage.putPrivateObject.mockResolvedValue(undefined);
	});

	it('uma leitura que falha é repetida e, se a repetição der certo, a imagem vale', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('a', '2021-07-29')] });
		mocks.readL4.mockRejectedValueOnce(new Error('429')).mockRejectedValueOnce(new Error('429')).mockResolvedValueOnce(frameOf(0));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' });

		expect(image?.sceneId).toBe('a');
		expect(mocks.readL4).toHaveBeenCalledTimes(3);
	});

	it('uma busca no catálogo que falha é repetida antes de valer como falha', async () => {
		mocks.search.mockRejectedValueOnce(new Error('rede')).mockResolvedValue([l4Scene('a', '2021-07-29')]);
		mocks.readL4.mockResolvedValue(frameOf(0));

		expect((await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' }))?.sceneId).toBe('a');
		expect(mocks.search).toHaveBeenCalledTimes(2);
	});

	it('uma cena que falha de vez não encerra a busca: passa para a próxima', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('quebrada', '2021-07-29'), l4Scene('boa', '2021-08-29')] });
		mocks.readL4.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValue(frameOf(0));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' });

		expect(image?.sceneId).toBe('boa');
	});

	it('sem imagem limpa e com alguma leitura que falhou, a falha sobe (não afirma que não há imagem)', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('quebrada', '2021-07-29'), l4Scene('nublada', '2021-08-29')] });
		mocks.readL4.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValue(frameOf(50));

		await expect(service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});

	it('busca no catálogo que falha em todas as tentativas sobe a falha', async () => {
		mocks.search.mockRejectedValue(new Error('fora do ar'));

		await expect(service.findImage({ choice: 'auto', request, targetDate: '2021-07-29' })).rejects.toThrow('fora do ar');
		expect(mocks.search).toHaveBeenCalledTimes(3);
	});

	it('cena escolhida pelo analista: lê com repetição, devolve null se não existe e sobe a falha se persistir', async () => {
		catalog({ [CBERS_L4_COLLECTION]: [l4Scene('escolhida', '2021-07-29')] });
		mocks.readL4.mockRejectedValueOnce(new Error('x')).mockResolvedValue(frameOf(0));

		expect((await service.findImage({ choice: 'escolhida', request, targetDate: '2021-07-29' }))?.sceneId).toBe('escolhida');
		expect(await service.findImage({ choice: 'outra', request, targetDate: '2021-07-29' })).toBeNull();

		mocks.readL4.mockRejectedValue(new Error('x'));
		await expect(service.findImage({ choice: 'escolhida', request, targetDate: '2021-07-29' })).rejects.toThrow('x');
	});

	it('fora dos testes a espera entre tentativas é de 1,5 s por tentativa', async () => {
		vi.useFakeTimers();
		try {
			const real = new CbersImageService();
			// Servidor simulado ligado só para o serviço funcionar; sem opção de espera própria, o padrão é de 1500 ms
			real.setFetchForTesting(null);
			expect((real as unknown as { retryDelayMs: () => number }).retryDelayMs()).toBe(1500);
			expect((service as unknown as { retryDelayMs: () => number }).retryDelayMs()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
