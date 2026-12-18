import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCbersFrameRequest, CbersImageService } from '../src/service/cbersImageService.js';

// Catálogo, leitura da imagem e armazenamento são de mentira: aqui só se confere o cache do recorte
const mocks = vi.hoisted(() => ({
	search: vi.fn(),
	read: vi.fn(),
	storage: { getPrivateObjectBytes: vi.fn(), putPrivateObject: vi.fn() },
}));
vi.mock('../src/utils/geo/cbersClient.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/utils/geo/cbersClient.js')>()),
	searchCbersScenes: mocks.search,
	readCbersFrame: mocks.read,
}));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));

describe('cache do recorte CBERS', () => {
	const request = buildCbersFrameRequest(31980, [812_000, 8_593_600, 812_400, 8_594_000]);
	const service = new CbersImageService();
	service.setFetchForTesting({});

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.search.mockResolvedValue([{ id: 'cena-1', acquiredAt: '2024-07-10', imageHref: 'https://data.inpe.br/a.tif' }]);
		mocks.read.mockResolvedValue({ png: Buffer.from('png'), validPct: 100, cloudPct: 0 });
		mocks.storage.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
	});

	it('falha ao guardar o recorte não impede de devolver a imagem', async () => {
		mocks.storage.putPrivateObject.mockRejectedValue(new Error('armazenamento fora'));

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });

		expect(image).toMatchObject({ sceneId: 'cena-1', validPct: 100 });
	});

	it('usa o recorte guardado quando existe, sem ler a imagem de novo', async () => {
		const cached = JSON.stringify({ validPct: 100, png: Buffer.from('guardado').toString('base64') });
		mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: Buffer.from(cached) });

		const image = await service.findImage({ choice: 'auto', request, targetDate: '2024-07-01' });

		expect(image?.png.toString()).toBe('guardado');
		expect(mocks.read).not.toHaveBeenCalled();
	});

	it('desligar o servidor simulado desliga o serviço', () => {
		const other = new CbersImageService();
		other.setFetchForTesting({});
		expect(other.isEnabled()).toBe(true);

		other.setFetchForTesting(null);
		expect(other.isEnabled()).toBe(false);
	});
});
