import { describe, expect, it, vi } from 'vitest';
import exportRepository from '../src/repository/exportRepository.js';

// Sem banco: o "executor" é um objeto que devolve respostas combinadas de antemão

// Cada consulta (select, insert, update) é uma cadeia de métodos que termina em uma resposta
function chain(result: unknown): Record<string, unknown> {
	const link: Record<string, unknown> = {};
	for (const name of ['from', 'innerJoin', 'leftJoin', 'where', 'limit', 'orderBy', 'values', 'set', 'returning']) {
		link[name] = () => link;
	}
	link.then = (resolve: (value: unknown) => unknown) => resolve(result);
	return link;
}

interface FakeScript {
	executeRows?: unknown[];
	selects?: unknown[];
	insertResult?: unknown;
	updateResult?: unknown;
}

function fakeExecutor(script: FakeScript) {
	const selects = [...(script.selects ?? [])];
	return {
		execute: vi.fn(async () => ({ rows: script.executeRows ?? [] })),
		select: vi.fn(() => chain(selects.shift())),
		insert: vi.fn(() => chain(script.insertResult)),
		update: vi.fn(() => chain(script.updateResult)),
	} as never;
}

const lockedRow = (status: string, hasExport = false) => ({ id: 'run-1', case_id: 'case-1', status, has_export: hasExport });
const persistInput = { runId: 'run-1', paperFormat: 'A4' } as never;

describe('trava da execução para exportar', () => {
	it('devolve nulo quando a execução não existe ou a linha vem incompleta', async () => {
		expect(await exportRepository.lockRunForExport('run-1', fakeExecutor({ executeRows: [] }))).toBeNull();
		expect(await exportRepository.lockRunForExport('run-1', fakeExecutor({ executeRows: [{ id: 'run-1' }] }))).toBeNull();
	});

	it('converte a linha do banco', async () => {
		const row = await exportRepository.lockRunForExport('run-1', fakeExecutor({ executeRows: [lockedRow('exporting', true)] }));

		expect(row).toEqual({ id: 'run-1', caseId: 'case-1', status: 'exporting', hasExport: true });
	});
});

describe('congelar a execução com o pacote emitido', () => {
	const persist = (script: FakeScript) => exportRepository.persistExportAndFreezeRunInTransaction(persistInput, fakeExecutor(script));

	it('grava o pacote e congela quando tudo está em ordem', async () => {
		const inserted = { id: 'pkg-1', generatedAt: new Date('2026-12-17T10:00:00Z') };

		const result = await persist({ executeRows: [lockedRow('exporting')], insertResult: [inserted], updateResult: [{ id: 'run-1' }] });

		expect(result).toEqual(inserted);
	});

	it('recusa execução inexistente, já congelada, com pacote ou em estado que não permite', async () => {
		await expect(persist({ executeRows: [] })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		await expect(persist({ executeRows: [lockedRow('frozen')] })).rejects.toMatchObject({ errorCode: 'ERR_RUN_FROZEN' });
		await expect(persist({ executeRows: [lockedRow('ready_for_review', true)] })).rejects.toMatchObject({ errorCode: 'ERR_RUN_FROZEN' });
		await expect(persist({ executeRows: [lockedRow('queued')] })).rejects.toMatchObject({ errorCode: 'ERR_RUN_NOT_REVIEWABLE' });
	});

	it('detecta concorrência: pacote não inserido ou execução que não mudou de estado', async () => {
		await expect(persist({ executeRows: [lockedRow('exporting')], insertResult: [], updateResult: [{ id: 'run-1' }] })).rejects.toThrow('Concorrência detectada');
		await expect(persist({ executeRows: [lockedRow('exporting')], insertResult: [{ id: 'pkg-1' }], updateResult: [] })).rejects.toThrow('Concorrência detectada');
	});
});

describe('dados complementares da exportação', () => {
	const header = { runId: 'run-1', aoiPerimeterM: '4000.00', description: 'Descrição' };
	const feature = (overrides: Record<string, unknown> = {}) => ({
		id: 'f-1', featureSequence: 1, featureClass: 'deforestation', geomGeoJson: {}, areaHa: '1.5', pixelCount: 150,
		meanNdviT0: '0.8', meanNdviT1: '0.2', meanDeltaNdvi: '-0.6', centroidLat: '-12.7', centroidLon: '-60.1',
		centroidUtmE: '800000', centroidUtmN: '8600000', reviewStatus: 'confirmed', dismissalReason: null, reviewedAt: null,
		originalAreaHa: null, reviewerId: null, reviewerFullName: null, reviewerRegistrationCode: null, ...overrides,
	});

	it('execução inexistente devolve nulo', async () => {
		expect(await exportRepository.findExportSupplementByRunId('run-1', fakeExecutor({ selects: [[]] }))).toBeNull();
	});

	it('converte números e preenche o revisor (ou deixa nulo, ou usa texto vazio quando faltam nome e matrícula)', async () => {
		const rows = [
			feature(),
			feature({ id: 'f-2', originalAreaHa: '2.0', reviewerId: 'user-1', reviewerFullName: 'Revisor Teste', reviewerRegistrationCode: 'REV-1' }),
			feature({ id: 'f-3', reviewerId: 'user-2' }),
		];

		const result = await exportRepository.findExportSupplementByRunId('run-1', fakeExecutor({ selects: [[header], rows, [{ id: 'raster-1' }]] }));

		expect(result).toMatchObject({ aoiPerimeterM: 4000, description: 'Descrição', rasters: [{ id: 'raster-1' }] });
		expect(result!.allFeatures.map((f) => [f.areaHa, f.originalAreaHa, f.reviewedBy])).toEqual([
			[1.5, null, null],
			[1.5, 2, { id: 'user-1', fullName: 'Revisor Teste', registrationCode: 'REV-1' }],
			[1.5, null, { id: 'user-2', fullName: '', registrationCode: '' }],
		]);
	});
});
