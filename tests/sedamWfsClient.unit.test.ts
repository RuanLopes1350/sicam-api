import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchLegalLayer } from '../src/utils/geo/legal/sedamWfsClient.js';

// Servidor WFS de mentira: cada teste entrega as páginas de resposta
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => ({ safeExternalFetch: mocks.fetch }));

const page = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const polygon = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
const layerWithAllFields = { key: 'a', label: 'A', typeName: 'ns:camada', geometryField: 'geom', referenceField: 'ref', dateField: 'data', sortBy: 'gid', filter: "uf='RO'" } as never;
const bareLayer = { key: 'b', label: 'B', typeName: 'ns:outra', geometryField: 'geom', referenceField: null, dateField: null, sortBy: null, filter: null } as never;

describe('leitura das camadas legais (WFS)', () => {
	beforeEach(() => mocks.fetch.mockReset());

	it('lê página única: guarda referência e data tratadas e ignora feição sem geometria', async () => {
		mocks.fetch.mockResolvedValue(page({
			numberMatched: 2,
			features: [
				{ geometry: polygon, properties: { ref: '  Embargo 12  ', data: '2021-10-27T10:00:00Z' } },
				{ geometry: null, properties: { ref: 'sem geometria' } },
			],
		}));

		const features = await fetchLegalLayer(layerWithAllFields);

		expect(features).toEqual([{ reference: 'Embargo 12', referenceDate: '2021-10-27', geometry: polygon }]);
		expect(String(mocks.fetch.mock.calls[0]![0])).toContain('sortBy=gid');
		expect(String(mocks.fetch.mock.calls[0]![0])).toContain('cql_filter');
	});

	it('referência vazia, número ou data fora do padrão viram nulo; camada sem campos não lê propriedades', async () => {
		mocks.fetch.mockResolvedValue(page({
			numberMatched: 1,
			features: [{ geometry: polygon, properties: { ref: '   ', data: 20211027 } }, { geometry: polygon, properties: { ref: 42, data: 'ontem' } }],
		}));
		const withFields = await fetchLegalLayer(layerWithAllFields);

		mocks.fetch.mockResolvedValue(page({ numberMatched: 1, features: [{ geometry: polygon, properties: { ref: 'x' } }] }));
		const bare = await fetchLegalLayer(bareLayer);

		expect(withFields.map((feature) => [feature.reference, feature.referenceDate])).toEqual([[null, null], [null, null]]);
		expect(bare[0]).toMatchObject({ reference: null, referenceDate: null });
	});

	it('busca as páginas seguintes enquanto faltam feições e para quando a página vem vazia ou sem o total', async () => {
		mocks.fetch
			.mockResolvedValueOnce(page({ numberMatched: 3, features: [{ geometry: polygon, properties: {} }, { geometry: polygon, properties: {} }] }))
			.mockResolvedValueOnce(page({ numberMatched: 3, features: [{ geometry: polygon, properties: {} }] }));
		expect(await fetchLegalLayer(bareLayer)).toHaveLength(3);
		expect(String(mocks.fetch.mock.calls[1]![0])).toContain('startIndex=2');

		mocks.fetch.mockReset();
		mocks.fetch.mockResolvedValueOnce(page({ features: [{ geometry: polygon, properties: {} }] }));
		expect(await fetchLegalLayer(bareLayer)).toHaveLength(1);
	});

	it('servidor com erro interrompe a leitura', async () => {
		mocks.fetch.mockResolvedValue(page({}, 503));

		await expect(fetchLegalLayer(bareLayer)).rejects.toThrow('respondeu HTTP 503');
	});
});
