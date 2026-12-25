import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import runController from '../src/controller/runController.js';

// O serviço é de mentira: aqui só se confere o que o controlador faz com a requisição e a resposta
const mocks = vi.hoisted(() => ({
	runService: { getRasterAssetStream: vi.fn(), getRunWaybackTimeline: vi.fn(), openRunEventsStream: vi.fn() },
	getRunSharpImage: vi.fn(),
}));
vi.mock('../src/service/runService.js', () => ({ default: mocks.runService }));
vi.mock('../src/service/runSharpImageService.js', () => ({ getRunSharpImage: mocks.getRunSharpImage }));

const analyst = { id: 'user-1', role: 'analyst' };

// Resposta falsa que guarda cabeçalhos e código para conferir depois
function fakeReply() {
	const state = { headers: {} as Record<string, string>, code: 0, body: undefined as unknown };
	const reply = {
		raw: new EventEmitter(),
		header(name: string, value: string) {
			state.headers[name] = value;
			return reply;
		},
		code(status: number) {
			state.code = status;
			return reply;
		},
		send(body?: unknown) {
			state.body = body;
			return reply;
		},
	};
	return { reply: reply as never, state };
}

const fakeRequest = (overrides: Record<string, unknown> = {}) =>
	({ authUser: analyst, params: { runId: 'run-1', assetType: 't0_rgb' }, query: {}, headers: {}, raw: new EventEmitter(), ...overrides }) as never;

describe('controlador de execuções', () => {
	beforeEach(() => vi.resetAllMocks());

	describe('arquivo de imagem da execução', () => {
		const asset = { etag: '"abc"', sha256: 'hash', mimeType: 'image/png', sizeBytes: 12, stream: 'STREAM', notModified: false };

		it('envia o arquivo com cabeçalhos de cache e tamanho', async () => {
			mocks.runService.getRasterAssetStream.mockResolvedValue(asset);
			const { reply, state } = fakeReply();

			await runController.streamRasterAsset(fakeRequest(), reply);

			expect(state).toMatchObject({ code: 200, body: 'STREAM', headers: { ETag: '"abc"', 'Content-Type': 'image/png', 'Content-Length': '12', 'X-Artifact-SHA256': 'hash' } });
		});

		it('sem tamanho conhecido não envia Content-Length', async () => {
			mocks.runService.getRasterAssetStream.mockResolvedValue({ ...asset, sizeBytes: undefined });
			const { reply, state } = fakeReply();

			await runController.streamRasterAsset(fakeRequest(), reply);

			expect(state.headers['Content-Length']).toBeUndefined();
		});

		it('responde 304 quando o navegador já tem o arquivo, lendo o primeiro valor se vierem vários', async () => {
			mocks.runService.getRasterAssetStream.mockResolvedValue({ ...asset, notModified: true });
			const { reply, state } = fakeReply();

			await runController.streamRasterAsset(fakeRequest({ headers: { 'if-none-match': ['"abc"', '"def"'] } }), reply);

			expect(state.code).toBe(304);
			expect(mocks.runService.getRasterAssetStream).toHaveBeenCalledWith(expect.anything(), '"abc"', expect.anything());
		});

		it('passa o If-None-Match simples adiante', async () => {
			mocks.runService.getRasterAssetStream.mockResolvedValue(asset);

			await runController.streamRasterAsset(fakeRequest({ headers: { 'if-none-match': '"xyz"' } }), fakeReply().reply);

			expect(mocks.runService.getRasterAssetStream).toHaveBeenCalledWith(expect.anything(), '"xyz"', expect.anything());
		});
	});

	it('linha do tempo de imagens históricas', async () => {
		mocks.runService.getRunWaybackTimeline.mockResolvedValue({ items: [] });
		const { reply, state } = fakeReply();

		await runController.getWaybackTimeline(fakeRequest(), reply);

		expect(state).toMatchObject({ code: 200, body: { items: [] } });
	});

	it('imagem de 2 m: repassa os parâmetros e recusa quem não tem papel', async () => {
		mocks.getRunSharpImage.mockResolvedValue({ image: null });
		const { reply } = fakeReply();

		await expect(runController.getSharpImage(fakeRequest(), reply)).resolves.toEqual({ image: null });
		expect(mocks.getRunSharpImage).toHaveBeenCalledWith({ runId: 'run-1', assetType: 't0_rgb' });
		await expect(runController.getSharpImage(fakeRequest({ authUser: undefined }), reply)).rejects.toThrow();
	});

	describe('eventos em tempo real (SSE)', () => {
		it('abre o fluxo e limpa a conexão quando a resposta fecha ou o pedido é abortado', async () => {
			const cleanup = vi.fn(async () => undefined);
			mocks.runService.openRunEventsStream.mockResolvedValue({ stream: 'EVENTS', cleanup });
			const request = fakeRequest();
			const { reply, state } = fakeReply();

			await runController.streamRunEvents(request, reply);

			expect(state).toMatchObject({ code: 200, body: 'EVENTS', headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' } });
			(reply as unknown as { raw: EventEmitter }).raw.emit('close');
			(request as unknown as { raw: EventEmitter }).raw.emit('aborted');
			expect(cleanup).toHaveBeenCalledTimes(2);
		});
	});
});
