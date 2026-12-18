// Ramos dos repositórios que o banco real não alcança com facilidade (corrida entre processos, linhas ausentes)
import { describe, expect, it } from 'vitest';
import brandingRepository from '../src/repository/brandingRepository.js';
import seriesExportRepository from '../src/repository/seriesExportRepository.js';
import seriesRepository from '../src/repository/seriesRepository.js';
import auditRepository from '../src/repository/auditRepository.js';

// Banco de mentira: cada consulta (select, insert, update...) devolve, em ordem, o próximo resultado da fila.
// Guarda também os valores enviados em `.values()` e `.set()` para o teste conferir.
function scriptedDb(results: unknown[]) {
	const queue = [...results];
	const sent: unknown[] = [];
	function chain(): unknown {
		return new Proxy(function () {}, {
			get: (_target, key) => {
				if (key === 'then') return (resolve: (value: unknown) => void) => resolve(queue.shift());
				return (...args: unknown[]) => {
					if (key === 'values' || key === 'set') sent.push(args[0]);
					return chain();
				};
			},
		});
	}
	return { db: chain() as never, sent };
}

describe('identidade visual', () => {
	it('cria a linha quando ela não existe', async () => {
		const { db } = scriptedDb([[], [{ id: 1, name: 'novo' }]]);

		expect(await brandingRepository.get(db)).toEqual({ id: 1, name: 'novo' });
	});

	it('se outro processo criou a linha ao mesmo tempo, lê a que ele criou', async () => {
		const { db } = scriptedDb([[], [], [{ id: 1, name: 'do outro processo' }]]);

		expect(await brandingRepository.get(db)).toEqual({ id: 1, name: 'do outro processo' });
	});
});

describe('exportações da série', () => {
	it('só conta como ativa a exportação na fila ou processando', async () => {
		const check = async (statuses: string[]) => seriesExportRepository.hasActiveForSeries('s', scriptedDb([statuses.map((status) => ({ status }))]).db);

		expect(await check(['ready', 'failed'])).toBe(false);
		expect(await check(['ready', 'queued'])).toBe(true);
		expect(await check(['processing'])).toBe(true);
	});
});

describe('série', () => {
	it('grava a época com todos os campos opcionais preenchidos ou vazios', async () => {
		const empty = scriptedDb([undefined]);
		await seriesRepository.updateEpoch('e', { status: 'pending' } as never, empty.db);

		const full = scriptedDb([undefined]);
		await seriesRepository.updateEpoch('e', { status: 'selected', aoiCloudPct: 1.234, aoiCoveragePct: 99.5, forestCoverPct: 40.126, forestValidPct: 88 } as never, full.db);

		expect(empty.sent[0]).toMatchObject({ aoiCloudPct: null, aoiCoveragePct: null, forestCoverPct: null, forestValidPct: null });
		expect(full.sent[0]).toMatchObject({ aoiCloudPct: '1.23', aoiCoveragePct: '99.50', forestCoverPct: '40.13', forestValidPct: '88.00' });
	});

	it('procura a análise de um par de épocas: devolve o id ou nulo', async () => {
		expect(await seriesRepository.findRunIdByPair('s', 'a', 'b', scriptedDb([[{ id: 'run-1' }]]).db)).toBe('run-1');
		expect(await seriesRepository.findRunIdByPair('s', 'a', 'b', scriptedDb([[]]).db)).toBeNull();
	});
});

describe('auditoria', () => {
	it('grava com IP em branco, sem agente e sem metadados', async () => {
		const blank = scriptedDb([undefined]);
		await auditRepository.insert({ action: 'login', entityType: 'user', correlationId: 'c', ipAddress: '   ' } as never, blank.db);

		const filled = scriptedDb([undefined]);
		await auditRepository.insert({ action: 'login', entityType: 'user', correlationId: 'c', ipAddress: ' 10.0.0.1 ', userAgent: 'ua', metadata: { a: 1 } } as never, filled.db);

		expect(blank.sent[0]).toMatchObject({ ipAddress: null, userAgent: null, metadata: {} });
		expect(filled.sent[0]).toMatchObject({ ipAddress: '10.0.0.1', userAgent: 'ua', metadata: { a: 1 } });
	});

	it('lista sem nenhum filtro', async () => {
		const { db } = scriptedDb([[{ seqId: 1 }]]);

		expect(await auditRepository.findPaginated({ limit: 10 }, db)).toEqual([{ seqId: 1 }]);
	});
});
