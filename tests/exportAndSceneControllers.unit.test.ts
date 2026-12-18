import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Os serviços e a idempotência são de mentira: aqui só se testa o que o "porteiro" valida antes de chamá-los
const mocks = vi.hoisted(() => ({
	exports: { requestExport: vi.fn(), getRunExportMetadata: vi.fn(), downloadExportArtifact: vi.fn(), verifyIntegrityByStream: vi.fn(), verifyIntegrityByJson: vi.fn() },
	scenes: { searchScenes: vi.fn(), getScenePreview: vi.fn() },
	idempotency: { checkIdempotencyOrReplay: vi.fn(), saveIdempotencyResponse: vi.fn() },
}));
vi.mock('../src/service/exportService.js', () => ({ default: mocks.exports }));
vi.mock('../src/service/sceneService.js', () => ({ default: mocks.scenes }));
vi.mock('../src/middlewares/idempotency.js', () => mocks.idempotency);

const { default: exportController } = await import('../src/controller/exportController.js');
const { default: sceneController } = await import('../src/controller/sceneController.js');

const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const analyst = { id: 'u1', role: 'analyst' };

function fakeReply() {
	const reply = { code: vi.fn(), header: vi.fn(), send: vi.fn((payload: unknown) => payload) };
	reply.code.mockReturnValue(reply);
	reply.header.mockReturnValue(reply);
	return reply;
}
const fakeRequest = (overrides: object = {}) =>
	({ authUser: analyst, params: { runId: RUN_ID }, headers: {}, ip: '127.0.0.1', correlationId: 'c', body: undefined, isMultipart: () => false, ...overrides }) as never;

afterEach(() => vi.clearAllMocks());

describe('controller de exportação', () => {
	it('aceita o pedido, guarda a resposta para repetição e devolve 202', async () => {
		mocks.idempotency.checkIdempotencyOrReplay.mockResolvedValue({ replayed: false, redisKey: 'k', payloadHash: 'h' });
		mocks.exports.requestExport.mockResolvedValue({ runId: RUN_ID });
		const reply = fakeReply();

		await exportController.requestExport(fakeRequest({ body: { paperFormat: 'A3' } }), reply as never);
		await exportController.requestExport(fakeRequest({ body: null }), reply as never);

		expect(reply.code).toHaveBeenCalledWith(202);
		expect(mocks.idempotency.saveIdempotencyResponse).toHaveBeenCalledWith('k', 'h', 202, { runId: RUN_ID });
	});

	it('não repete o trabalho quando o pedido já foi respondido, e recusa corpo que não é objeto', async () => {
		mocks.idempotency.checkIdempotencyOrReplay.mockResolvedValueOnce({ replayed: true });
		await exportController.requestExport(fakeRequest(), fakeReply() as never);
		expect(mocks.exports.requestExport).not.toHaveBeenCalled();

		mocks.idempotency.checkIdempotencyOrReplay.mockResolvedValue({ replayed: false, redisKey: 'k', payloadHash: 'h' });
		for (const body of ['texto', [1]]) {
			await expect(exportController.requestExport(fakeRequest({ body }), fakeReply() as never)).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
		}
	});

	it('consulta os metadados do pacote', async () => {
		mocks.exports.getRunExportMetadata.mockResolvedValue({ ok: true });

		expect(await exportController.getExportMetadata(fakeRequest(), fakeReply() as never)).toEqual({ ok: true });
	});

	it('entrega o arquivo com os cabeçalhos de download, com ou sem o tamanho', async () => {
		const stream = Readable.from(['x']);
		const request = fakeRequest({ params: { exportId: RUN_ID }, query: {} });
		mocks.exports.downloadExportArtifact.mockResolvedValueOnce({ stream, contentType: 'application/pdf', fileName: 'a.pdf', sha256: 'h', sizeBytes: 10 });
		const withSize = fakeReply();
		await exportController.downloadExport(request, withSize as never);
		expect(withSize.header).toHaveBeenCalledWith('Content-Length', '10');

		mocks.exports.downloadExportArtifact.mockResolvedValueOnce({ stream, contentType: 'application/zip', fileName: 'a.zip', sha256: 'h', sizeBytes: undefined });
		const withoutSize = fakeReply();
		await exportController.downloadExport(request, withoutSize as never);
		expect(withoutSize.header).not.toHaveBeenCalledWith('Content-Length', expect.anything());
	});

	it('verifica a integridade por arquivo enviado ou por hash, e recusa multipart sem arquivo', async () => {
		mocks.exports.verifyIntegrityByStream.mockResolvedValue({ verified: true });
		const file = { filename: 'a.pdf', mimetype: 'application/pdf', file: Readable.from(['x']) };
		const multipart = fakeRequest({ isMultipart: () => true, file: async () => file });
		expect(await exportController.verifyIntegrity(multipart, fakeReply() as never)).toEqual({ verified: true });

		await expect(
			exportController.verifyIntegrity(fakeRequest({ isMultipart: () => true, file: async () => undefined }), fakeReply() as never),
		).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });

		mocks.exports.verifyIntegrityByJson.mockResolvedValue({ verified: false });
		expect(await exportController.verifyIntegrity(fakeRequest({ body: { sha256: 'a'.repeat(64) } }), fakeReply() as never)).toEqual({ verified: false });
	});
});

describe('controller de cenas', () => {
	const sceneRequest = (overrides: object = {}) => fakeRequest({ params: { caseId: RUN_ID }, ...overrides });

	it('busca cenas exigindo as duas janelas', async () => {
		mocks.scenes.searchScenes.mockResolvedValue({ items: [] });

		expect(await sceneController.searchScenes(sceneRequest({ body: { t0Window: {}, t1Window: {} } }), fakeReply() as never)).toEqual({ items: [] });
		await expect(sceneController.searchScenes(sceneRequest({ body: { t0Window: {} } }), fakeReply() as never)).rejects.toBeDefined();
	});

	it('entrega a prévia da cena só quando o token vem na consulta', async () => {
		mocks.scenes.getScenePreview.mockResolvedValue({ contentType: 'image/png', buffer: Buffer.from('x') });
		const reply = fakeReply();

		await sceneController.previewScene(sceneRequest({ query: { token: 'abc' } }), reply as never);
		expect(reply.header).toHaveBeenCalledWith('Content-Type', 'image/png');

		for (const query of [{}, { token: '   ' }, { token: 5 }, undefined]) {
			await expect(sceneController.previewScene(sceneRequest({ query }), fakeReply() as never)).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
		}
	});
});
