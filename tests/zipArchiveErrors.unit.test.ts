import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// O "archiver" é trocado por um falso que deixa o teste escolher o que acontece ao finalizar
const mocks = vi.hoisted(() => ({
	onFinalize: (_archive: unknown): Promise<void> | void => undefined,
}));

vi.mock('archiver', async () => {
	const { EventEmitter } = await import('node:events');
	class FakeZipArchive extends EventEmitter {
		append(): void {}
		async finalize(): Promise<void> {
			await mocks.onFinalize(this);
		}
	}
	return { ZipArchive: FakeZipArchive };
});

const { buildDeterministicZipBuffer } = await import('../src/utils/geo/cartography/manifestAndZipBuilder.js');

const build = () => buildDeterministicZipBuffer([{ path: 'a.txt', buffer: Buffer.from('a') }], new Date('2026-12-17T12:00:00Z'));

describe('falhas durante o empacotamento', () => {
	beforeEach(() => {
		mocks.onFinalize = () => undefined;
	});

	it('junta os blocos de dados (Buffer ou Uint8Array) quando termina bem, ignorando aviso de arquivo ausente', async () => {
		mocks.onFinalize = (archive) => {
			const emitter = archive as EventEmitter;
			emitter.emit('warning', Object.assign(new Error('sem arquivo'), { code: 'ENOENT' }));
			emitter.emit('data', Buffer.from('ab'));
			emitter.emit('data', new Uint8Array([99]));
			emitter.emit('end');
		};

		const result = await build();

		expect(result.zipBuffer.toString()).toBe('abc');
		expect(result.zipSizeBytes).toBe(3);
	});

	it('aviso que não é de arquivo ausente, erro do archiver e falha ao finalizar rejeitam a promessa', async () => {
		mocks.onFinalize = (archive) => {
			(archive as EventEmitter).emit('warning', Object.assign(new Error('aviso grave'), { code: 'EOTHER' }));
		};
		await expect(build()).rejects.toThrow('aviso grave');

		mocks.onFinalize = (archive) => {
			(archive as EventEmitter).emit('error', new Error('erro do archiver'));
		};
		await expect(build()).rejects.toThrow('erro do archiver');

		mocks.onFinalize = () => {
			throw new Error('falha ao finalizar');
		};
		await expect(build()).rejects.toThrow('falha ao finalizar');
	});
});
