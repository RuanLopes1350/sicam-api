import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

// O S3 e o Redis são de mentira: aqui só se testa o que cada repositório decide com as respostas deles
const s3 = vi.hoisted(() => ({ send: vi.fn(), ensurePrivateBucket: vi.fn() }));
const redis = vi.hoisted(() => ({
	publish: vi.fn(),
	subscriber: { on: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), quit: vi.fn(), disconnect: vi.fn() },
	queue: { add: vi.fn(), getJob: vi.fn() },
}));

vi.mock('../src/config/s3Config.js', () => ({ getS3Client: () => ({ send: s3.send }), ensurePrivateBucket: s3.ensurePrivateBucket }));
vi.mock('../src/config/redisConfig.js', () => ({
	getRedis: () => ({ publish: redis.publish }),
	createRedisSubscriber: () => redis.subscriber,
	getGeoAnalysisQueue: () => redis.queue,
	getSeriesPlanningQueue: () => redis.queue,
	getSeriesExportQueue: () => redis.queue,
	getCartographyExportQueue: () => redis.queue,
}));

const { StorageRepository } = await import('../src/repository/storageRepository.js');
const { default: events, isTerminalSseEvent } = await import('../src/repository/runEventsRepository.js');
const { DomainError } = await import('../src/utils/helpers/domainError.js');

afterEach(() => vi.clearAllMocks());

describe('armazenamento privado', () => {
	const storage = new StorageRepository();

	it('monta os caminhos dos arquivos', () => {
		expect(storage.buildRasterStorageKey('c', 'r', 't0_rgb')).toBe('cases/c/runs/r/rasters/t0_rgb.png');
		expect(storage.buildExportPdfStorageKey('c', 'r', 'P1', 2)).toBe('cases/c/runs/r/exports/CARTA_IMAGEM_P1_v2.pdf');
		expect(storage.buildExportZipStorageKey('c', 'r', 'P1', 2)).toBe('cases/c/runs/r/exports/PACOTE_P1_v2.zip');
	});

	it('grava o arquivo calculando o hash quando ele não vem pronto, aceitando bytes soltos', async () => {
		s3.send.mockResolvedValue({});

		const computed = await storage.putPrivateObject({ key: 'a', body: new Uint8Array([1, 2]), contentType: 'x/y', metadata: { dono: 'z' } });
		const given = await storage.putPrivateObject({ key: 'b', body: Buffer.from('oi'), contentType: 'x/y', sha256Hex: 'hash-pronto' });

		expect(computed.sha256).toHaveLength(64);
		expect(computed.sizeBytes).toBe(2);
		expect(given.sha256).toBe('hash-pronto');
	});

	it('traduz os erros do S3: não encontrado, indisponível e erros que já são do sistema', async () => {
		for (const failure of [{ $metadata: { httpStatusCode: 404 } }, { name: 'NoSuchKey' }, { name: 'NotFound' }]) {
			s3.send.mockRejectedValueOnce(failure);
			await expect(storage.getPrivateObjectBytes('k')).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		}
		s3.send.mockRejectedValueOnce(new Error('rede'));
		await expect(storage.getPrivateObjectBytes('k')).rejects.toMatchObject({ errorCode: 'ERR_SERVICE_UNAVAILABLE' });
		s3.send.mockRejectedValueOnce(undefined);
		await expect(storage.getPrivateObjectStream('k')).rejects.toMatchObject({ errorCode: 'ERR_SERVICE_UNAVAILABLE' });
		s3.ensurePrivateBucket.mockRejectedValueOnce(new DomainError('ERR_SERVICE_UNAVAILABLE', 'bucket'));
		await expect(storage.putPrivateObject({ key: 'a', body: Buffer.from('x'), contentType: 'x/y' })).rejects.toMatchObject({ message: 'bucket' });
	});

	it('lê o arquivo inteiro usando o tipo e o tamanho informados, ou valores padrão', async () => {
		s3.send.mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) }, ContentType: 'image/png', ContentLength: 3 });
		expect(await storage.getPrivateObjectBytes('k', 'outro-bucket')).toMatchObject({ contentType: 'image/png', contentLength: 3 });

		s3.send.mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array([1, 2]) } });
		expect(await storage.getPrivateObjectBytes('k')).toMatchObject({ contentType: 'application/octet-stream', contentLength: 2 });

		s3.send.mockResolvedValueOnce({});
		await expect(storage.getPrivateObjectBytes('k')).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('abre o arquivo como fluxo, venha ele do Node ou da web', async () => {
		const node = Readable.from(['a']);
		s3.send.mockResolvedValueOnce({ Body: node, ContentType: 'image/png', ContentLength: 1 });
		expect((await storage.getPrivateObjectStream('k')).stream).toBe(node);

		const web = new ReadableStream({ start: (controller) => { controller.enqueue(new Uint8Array([1])); controller.close(); } });
		s3.send.mockResolvedValueOnce({ Body: { transformToWebStream: () => web } });
		const result = await storage.getPrivateObjectStream('k', 'outro-bucket');
		expect(result.stream).toBeInstanceOf(Readable);
		expect(result).toMatchObject({ contentType: 'application/octet-stream', contentLength: undefined });

		s3.send.mockResolvedValueOnce({});
		await expect(storage.getPrivateObjectStream('k')).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});

describe('fila e eventos de execução', () => {
	it('enfileira cada tipo de trabalho e devolve o número do job, ou o identificador do pedido', async () => {
		redis.queue.add.mockResolvedValue({ id: 77 });
		expect(await events.enqueueGeoAnalysisJob({ runId: 'r1' } as never)).toBe('77');
		expect(await events.enqueueSeriesPlanningJob({ seriesId: 's1' } as never)).toBe('77');
		expect(await events.enqueueSeriesExportJob({ exportId: 'x1' } as never)).toBe('77');
		expect(await events.enqueueCartographyExportJob({ runId: 'r1' } as never)).toBe('77');

		redis.queue.add.mockResolvedValue({});
		expect(await events.enqueueGeoAnalysisJob({ runId: 'r1' } as never)).toBe('r1');
		expect(await events.enqueueSeriesPlanningJob({ seriesId: 's1' } as never)).toBe('s1');
		expect(await events.enqueueSeriesExportJob({ exportId: 'x1' } as never)).toBe('x1');
		expect(await events.enqueueCartographyExportJob({ runId: 'r1' } as never)).toBe('r1');
	});

	it('lê o andamento do pacote no job da fila; sem job, sem andamento ou com o Redis fora, devolve null', async () => {
		redis.queue.getJob.mockResolvedValueOnce({ progress: { pct: 40, step: 'Baixando', extra: 1 } });
		expect(await events.getSeriesExportProgress('x1')).toEqual({ pct: 40, step: 'Baixando' });
		expect(redis.queue.getJob).toHaveBeenCalledWith('series-export-x1');

		for (const job of [undefined, { progress: 0 }, { progress: {} }, { progress: { pct: 1 } }]) {
			redis.queue.getJob.mockResolvedValueOnce(job);
			expect(await events.getSeriesExportProgress('x1')).toBeNull();
		}
		redis.queue.getJob.mockRejectedValueOnce(new Error('redis fora'));
		expect(await events.getSeriesExportProgress('x1')).toBeNull();
	});

	it('publica o evento no canal da execução e devolve o envelope', async () => {
		const envelope = await events.publishEvent('r1', 'progress', { a: 1 });

		expect(envelope).toMatchObject({ event: 'progress', data: { a: 1 } });
		expect(redis.publish).toHaveBeenCalledTimes(1);
		expect(events.formatSseFrame('1', 'progress', { a: 1 })).toBe('id: 1\nevent: progress\ndata: {"a":1}\n\n');
	});

	it('entrega só mensagens válidas do canal certo e avisa sobre as malformadas', async () => {
		const received: unknown[] = [];
		const subscription = await events.subscribeRunChannel('r1', (envelope) => received.push(envelope));
		const channel = events.getRunChannelName('r1');
		const onMessage = redis.subscriber.on.mock.calls[0]![1] as (channel: string, raw: string) => void;

		onMessage('outro-canal', JSON.stringify({ id: '1', event: 'progress', data: {} }));
		onMessage(channel, JSON.stringify({ id: '2', event: 'progress', data: { ok: true } }));
		onMessage(channel, JSON.stringify({ id: '3', event: 5, data: {} }));
		onMessage(channel, JSON.stringify({ id: '4', event: 'progress' }));
		onMessage(channel, JSON.stringify(null));
		onMessage(channel, 'isto não é json');

		expect(received).toHaveLength(1);
		await subscription.close();
	});

	it('fechar a inscrição é seguro mesmo com falhas e só acontece uma vez', async () => {
		const first = await events.subscribeRunChannel('r1', () => undefined);
		redis.subscriber.unsubscribe.mockRejectedValueOnce(new Error('já desconectado'));
		redis.subscriber.quit.mockRejectedValueOnce(new Error('sem conexão'));

		await first.close();
		await first.close();

		expect(redis.subscriber.unsubscribe).toHaveBeenCalledTimes(1);
		expect(redis.subscriber.disconnect).toHaveBeenCalledTimes(1);
	});

	it('reconhece os eventos que encerram o acompanhamento', () => {
		expect(isTerminalSseEvent('export.frozen')).toBe(true);
		expect(isTerminalSseEvent('progress')).toBe(false);
	});

	it('limita as conexões SSE por operador e libera cada vaga uma só vez', () => {
		const releases = [events.acquireUserSseSlot('u1', 2), events.acquireUserSseSlot('u1', 2)];
		expect(events.getActiveSseCount('u1')).toBe(2);
		expect(() => events.acquireUserSseSlot('u1', 2)).toThrow(DomainError);

		releases[0]!();
		releases[0]!();
		expect(events.getActiveSseCount('u1')).toBe(1);
		releases[1]!();
		expect(events.getActiveSseCount('u1')).toBe(0);
		expect(events.getActiveSseCount('ninguem')).toBe(0);
	});
});
