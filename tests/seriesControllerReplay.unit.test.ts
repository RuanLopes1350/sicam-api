import { beforeEach, describe, expect, it, vi } from 'vitest';
import seriesController from '../src/controller/seriesController.js';

// Quando a mesma chamada é repetida (Idempotency-Key), o controlador não executa de novo: a resposta guardada já foi enviada
const mocks = vi.hoisted(() => ({
	checkIdempotencyOrReplay: vi.fn(),
	saveIdempotencyResponse: vi.fn(),
	seriesService: { createSeries: vi.fn() },
	exportService: { requestExport: vi.fn() },
}));
vi.mock('../src/middlewares/idempotency.js', () => ({
	checkIdempotencyOrReplay: mocks.checkIdempotencyOrReplay,
	saveIdempotencyResponse: mocks.saveIdempotencyResponse,
}));
vi.mock('../src/service/seriesService.js', () => ({ default: mocks.seriesService }));
vi.mock('../src/service/seriesExportService.js', () => ({ default: mocks.exportService }));

const request = (params: Record<string, string>) =>
	({ authUser: { id: 'u1', role: 'analyst' }, params, body: { presetName: 'TECHNICAL_STANDARD' }, headers: {}, ip: '127.0.0.1' }) as never;
const reply = { code: () => reply, send: (body: unknown) => body } as never;

describe('chamada repetida (idempotência)', () => {
	beforeEach(() => vi.resetAllMocks());

	it('criar série repetida não cria outra', async () => {
		mocks.checkIdempotencyOrReplay.mockResolvedValue({ replayed: true });

		await seriesController.createSeries(request({ caseId: 'c1' }), reply);

		expect(mocks.seriesService.createSeries).not.toHaveBeenCalled();
	});

	it('pedir a exportação repetida não pede outra', async () => {
		mocks.checkIdempotencyOrReplay.mockResolvedValue({ replayed: true });

		await seriesController.requestSeriesExport(request({ seriesId: 's1' }), reply);

		expect(mocks.exportService.requestExport).not.toHaveBeenCalled();
	});
});
