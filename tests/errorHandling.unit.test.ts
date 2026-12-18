import Fastify from 'fastify';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorHandlerPlugin } from '../src/middlewares/errorHandler.js';
import { parseDatabaseError } from '../src/utils/helpers/dbErrors.js';
import { DomainError } from '../src/utils/helpers/domainError.js';

// Erro do PostgreSQL com o código pedido
function postgresError(code: string, message = 'erro'): pg.DatabaseError {
	const error = new pg.DatabaseError(message, 0, 'error');
	error.code = code;
	return error;
}

describe('tradução de erros do PostgreSQL', () => {
	const cases: Array<[string, string, string]> = [
		['42501', 'Revisão bloqueada pelo gatilho', 'ERR_RUN_NOT_REVIEWABLE'],
		['42501', 'permissão negada', 'ERR_RUN_FROZEN'],
		['22023', 'x', 'ERR_INVALID_GEOMETRY'],
		['23505', 'x', 'ERR_RESOURCE_CONFLICT'],
		['23503', 'x', 'ERR_RESOURCE_NOT_FOUND'],
		['23514', 'x', 'ERR_VALIDATION_FAILED'],
		['23502', 'x', 'ERR_VALIDATION_FAILED'],
		['22001', 'x', 'ERR_VALIDATION_FAILED'],
		['22003', 'x', 'ERR_VALIDATION_FAILED'],
		['99999', 'x', 'ERR_INTERNAL_SERVER_ERROR'],
	];

	it.each(cases)('código %s (%s) vira %s', (code, message, expected) => {
		expect(parseDatabaseError(postgresError(code, message), 'teste').errorCode).toBe(expected);
	});

	it('procura o erro do banco também dentro de "cause"', () => {
		const wrapped = new Error('falha', { cause: postgresError('23505') });

		expect(parseDatabaseError(wrapped, 'teste').errorCode).toBe('ERR_RESOURCE_CONFLICT');
	});

	it('devolve o DomainError sem mudar e esconde erros desconhecidos', () => {
		const domain = new DomainError('ERR_RESOURCE_NOT_FOUND', 'x');

		expect(parseDatabaseError(domain, 'teste')).toBe(domain);
		expect(parseDatabaseError(new Error('select * from users'), 'teste').message).not.toContain('select');
	});
});

describe('barreira de erros (RFC 9457)', () => {
	async function respondWith(fail: () => never, url = '/falha?segredo=1', correlationId?: string) {
		const app = Fastify({ logger: false });
		app.decorateRequest('correlationId', '');
		app.addHook('onRequest', async (request) => {
			request.correlationId = correlationId ?? '';
		});
		await app.register(errorHandlerPlugin);
		app.get('/falha', async () => fail());
		const response = await app.inject({ method: 'GET', url });
		await app.close();
		return { status: response.statusCode, body: response.json() as Record<string, unknown> };
	}

	const withStatus = (statusCode: number) => () => {
		throw Object.assign(new Error('x'), { statusCode });
	};

	it('rota inexistente', async () => {
		const { status, body } = await respondWith(() => {
			throw new Error('não chega aqui');
		}, '/outra?x=1');

		expect(status).toBe(404);
		expect(body.detail).toBe('Rota GET /outra não encontrada.');
	});

	it('usa o identificador de correlação da requisição quando existe', async () => {
		const notFound = await respondWith(() => {
			throw new Error('x');
		}, '/outra', 'corr-1');
		const failed = await respondWith(withStatus(429), '/falha', 'corr-2');

		expect(notFound.body.correlationId).toBe('corr-1');
		expect(failed.body.correlationId).toBe('corr-2');
	});

	it('limite de requisições, corpo grande e JSON malformado', async () => {
		expect((await respondWith(withStatus(429))).status).toBe(429);
		expect((await respondWith(withStatus(413))).body).toMatchObject({ title: 'Payload excede o limite permitido' });
		expect((await respondWith(withStatus(400))).body.detail).toBe('Corpo JSON malformado ou cabeçalho inválido.');
	});

	it('erro de validação do Zod, direto ou dentro de "cause"', async () => {
		const zodError = z.object({ nome: z.string() }).safeParse({}).error!;
		const direct = await respondWith(() => {
			throw zodError;
		});
		const wrapped = await respondWith(() => {
			throw new Error('x', { cause: zodError });
		});

		expect(direct.status).toBe(400);
		expect(direct.body.invalidParams).toEqual([expect.objectContaining({ field: 'nome' })]);
		expect(wrapped.status).toBe(400);
	});

	it('validação sem caminho aparece como "root"; "cause" que não é Zod cai no erro interno', async () => {
		const rootError = z.string().safeParse(1).error!;
		const root = await respondWith(() => {
			throw rootError;
		});
		const other = await respondWith(() => {
			throw new Error('x', { cause: new Error('outra') });
		});

		expect(root.body.invalidParams).toEqual([expect.objectContaining({ field: 'root' })]);
		expect(other.status).toBe(500);
	});

	it('erro de validação do schema do Fastify', async () => {
		const validation = Object.assign(new Error('x'), {
			validation: [{ instancePath: '/nome', keyword: 'type', message: 'deve ser texto' }, { instancePath: '', keyword: undefined }],
		});
		const { status, body } = await respondWith(() => {
			throw validation;
		});

		expect(status).toBe(400);
		expect(body.invalidParams).toEqual([
			expect.objectContaining({ field: 'nome', reason: 'TYPE' }),
			expect.objectContaining({ field: 'body', reason: 'VALIDATION' }),
		]);
	});

	it('DomainError, erro do banco e erro inesperado', async () => {
		const domain = await respondWith(() => {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'não achei');
		});
		const database = await respondWith(() => {
			throw postgresError('23505');
		});
		const unknown = await respondWith(() => {
			throw new Error('detalhe interno');
		});

		expect(domain.status).toBe(404);
		expect(database.status).toBe(409);
		expect(unknown.status).toBe(500);
		expect(JSON.stringify(unknown.body)).not.toContain('detalhe interno');
	});
});
