import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import caseService from '../src/service/caseService.js';
import { DomainError } from '../src/utils/helpers/domainError.js';

// Banco, grade canônica e auditoria são de mentira: aqui só se testa a lógica do serviço
const mocks = vi.hoisted(() => ({
	repo: {
		evaluateAoiGeometry: vi.fn(), findTerritoryOverlaps: vi.fn(), create: vi.fn(), findManyPaginated: vi.fn(),
		findByIdWithRuns: vi.fn(), evaluateAnnotations: vi.fn(), updateAnnotationsById: vi.fn(), updateMetadataById: vi.fn(),
	},
	audit: { record: vi.fn() },
	createCanonicalGrid: vi.fn(),
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: async (work: (tx: unknown) => Promise<unknown>) => work('tx') }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.repo }));
vi.mock('../src/service/auditService.js', () => ({ default: mocks.audit }));
vi.mock('../src/utils/geo/core/canonicalGrid.js', () => ({ createCanonicalGrid: mocks.createCanonicalGrid }));

const CASE_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const actor = { id: 'user-1', fullName: 'Analista Teste', registrationCode: 'ANA-1', role: 'analyst' } as never;
const ctx = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr-1' } as never;

const square = (lon: number, lat: number, size: number) => [[[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]];
const aoi = { type: 'Polygon', coordinates: square(-60.2, -12.7, 0.01) };

const caseRow = (overrides: Record<string, unknown> = {}) => ({
	id: CASE_ID, protocolCode: 'CI-2026-000001', externalRef: null, title: 'Caso', description: null,
	aoiAreaHa: '100.0000', aoiPerimeterM: '4000.00', utmSrid: 31980, stateUf: 'RO ', primaryMunicipalityIbge: '1100304',
	primaryMunicipalityName: 'Vilhena', intersectedMunicipalities: [], aoiGeoJson: aoi,
	creatorId: 'user-1', creatorFullName: 'Analista Teste', creatorRegistrationCode: 'ANA-1',
	createdAt: new Date('2026-12-17T10:00:00Z'), updatedAt: new Date('2026-12-17T11:00:00Z'),
	responsibleName: null, responsibleDocument: null, responsibleMunicipality: null,
	damageGeoJson: null, damageAreaHa: null, referenceLon: null, referenceLat: null,
	...overrides,
});

const validGeometry = { isValid: true, isSimple: true, isEmpty: false, nRings: 1, geomType: 'ST_Polygon', utmSrid: 31980, areaHa: 100, perimeterM: 4000, validReason: 'Valid Geometry' };

describe('serviço de casos (lógica sem banco)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.repo.evaluateAoiGeometry.mockResolvedValue(validGeometry);
		mocks.repo.create.mockImplementation(async (data: Record<string, unknown>) => caseRow({ ...data, id: CASE_ID, protocolCode: 'CI-2026-000001', createdAt: new Date(), updatedAt: new Date() }));
	});

	describe('criação', () => {
		const create = () => caseService.createCase({ title: 'Caso <b>novo</b>', aoiGeoJson: aoi }, actor, ctx);

		it('com município: usa o primeiro como principal e o estado dele', async () => {
			mocks.repo.findTerritoryOverlaps.mockResolvedValue({
				coveredStates: ['RO', 'MT'],
				intersectedMunicipalities: [{ ibgeCode: '1100304', name: 'Vilhena', ufCode: 'RO' }],
			});

			await create();

			expect(mocks.repo.create).toHaveBeenCalledWith(expect.objectContaining({ primaryMunicipalityIbge: '1100304', primaryMunicipalityName: 'Vilhena', stateUf: 'RO' }), 'tx');
		});

		it('sem município mas com estado coberto: guarda só o estado', async () => {
			mocks.repo.findTerritoryOverlaps.mockResolvedValue({ coveredStates: ['RO'], intersectedMunicipalities: [] });

			await create();

			expect(mocks.repo.create).toHaveBeenCalledWith(expect.objectContaining({ primaryMunicipalityIbge: null, primaryMunicipalityName: null, stateUf: 'RO' }), 'tx');
		});

		it('sem estado coberto: recusa, a não ser que a verificação esteja desligada', async () => {
			mocks.repo.findTerritoryOverlaps.mockResolvedValue({ coveredStates: [], intersectedMunicipalities: [] });
			await expect(create()).rejects.toMatchObject({ errorCode: 'ERR_UF_NOT_COVERED' });

			// A configuração é só de leitura no tipo; no teste ela é trocada por um instante
			const mutableEnv = env as { ENFORCE_IMPORTED_UF_COVERAGE: boolean };
			const original = mutableEnv.ENFORCE_IMPORTED_UF_COVERAGE;
			mutableEnv.ENFORCE_IMPORTED_UF_COVERAGE = false;
			try {
				await create();
			} finally {
				mutableEnv.ENFORCE_IMPORTED_UF_COVERAGE = original;
			}

			expect(mocks.repo.create).toHaveBeenCalledWith(expect.objectContaining({ stateUf: null }), 'tx');
		});

		it('grade grande demais vira erro de limite de pixels; qualquer outro erro da grade passa direto', async () => {
			mocks.createCanonicalGrid.mockImplementationOnce(() => {
				throw new DomainError('ERR_GRID_PIXEL_LIMIT_EXCEEDED', 'grande demais');
			});
			await expect(create()).rejects.toThrow('excede a capacidade de processamento');

			mocks.createCanonicalGrid.mockImplementationOnce(() => {
				throw new Error('erro qualquer');
			});
			await expect(create()).rejects.toThrow('erro qualquer');

			mocks.createCanonicalGrid.mockImplementationOnce(() => {
				throw new DomainError('ERR_INVALID_GEOMETRY', 'outra falha');
			});
			await expect(create()).rejects.toMatchObject({ errorCode: 'ERR_INVALID_GEOMETRY' });
		});
	});

	describe('listagem', () => {
		it('converte as datas do filtro e calcula o total de páginas', async () => {
			mocks.repo.findManyPaginated.mockResolvedValue({ total: 0, rows: [] });

			const empty = await caseService.listCases({ from: '2026-01-01T00:00:00Z', to: '2026-12-31T00:00:00Z' });
			await caseService.listCases({});

			expect(mocks.repo.findManyPaginated).toHaveBeenNthCalledWith(1, expect.objectContaining({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z') }));
			expect(mocks.repo.findManyPaginated).toHaveBeenNthCalledWith(2, expect.objectContaining({ from: undefined, to: undefined }));
			expect(empty.pagination.totalPages).toBe(0);
		});

		it('formata cada caso com contagem e status da última análise', async () => {
			mocks.repo.findManyPaginated.mockResolvedValue({ total: 25, rows: [{ ...caseRow(), runsCount: 2, latestRunStatus: 'frozen' }] });

			const result = await caseService.listCases({ limit: 10 });

			expect(result.pagination).toMatchObject({ total: 25, limit: 10, totalPages: 3 });
			expect(result.items[0]).toMatchObject({ runsCount: 2, latestRunStatus: 'frozen', stateUf: 'RO' });
		});
	});

	describe('detalhe', () => {
		const run = (overrides: Record<string, unknown> = {}) => ({
			id: 'run-1', version: 1, status: 'frozen', presetName: 'padrão', isCustomParams: false, seasonalityWarning: false,
			t0AcquiredAt: new Date('2020-07-01T00:00:00Z'), t1AcquiredAt: new Date('2024-07-01T00:00:00Z'),
			deforestationHa: '1.5', degradationHa: '0.5', regrowthHa: '0.25', cloudMaskedHa: '0.1',
			queuedAt: new Date('2026-12-17T10:00:00Z'), finishedAt: new Date('2026-12-17T10:30:00Z'), ...overrides,
		});

		it('inclui as análises com áreas numéricas (ou nulas) e datas em texto', async () => {
			mocks.repo.findByIdWithRuns.mockResolvedValue({
				caseRow: caseRow({ responsibleDocument: '529.982.247-25' }),
				runRows: [run(), run({ deforestationHa: null, degradationHa: null, regrowthHa: null, cloudMaskedHa: null, finishedAt: null })],
			});

			const detail = await caseService.getCaseById({ caseId: CASE_ID }, { role: 'auditor' } as never);

			expect(detail.runs[0]).toMatchObject({ deforestationHa: 1.5, degradationHa: 0.5, regrowthHa: 0.25, cloudMaskedHa: 0.1, finishedAt: '2026-12-17T10:30:00.000Z' });
			expect(detail.runs[1]).toMatchObject({ deforestationHa: null, cloudMaskedHa: null, finishedAt: null });
			expect(detail.responsible.document).toBe('***.982.247-**');
		});

		it('caso inexistente dá erro de recurso não encontrado', async () => {
			mocks.repo.findByIdWithRuns.mockResolvedValue(null);

			await expect(caseService.getCaseById({ caseId: CASE_ID }, actor)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		});
	});

	describe('dano e ponto de referência', () => {
		const evaluation = { isValid: true, validReason: 'Valid Geometry', outsideParts: [], referenceDistanceM: 10 };

		it('se o caso some durante a gravação, devolve não encontrado', async () => {
			mocks.repo.evaluateAnnotations.mockResolvedValue(evaluation);
			mocks.repo.updateAnnotationsById.mockResolvedValue(null);

			await expect(caseService.updateCaseAnnotations({ caseId: CASE_ID }, { damageGeoJson: null, referencePoint: null }, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
			expect(mocks.audit.record).not.toHaveBeenCalled();
		});

		it('sem dano nem ponto, grava e audita', async () => {
			mocks.repo.evaluateAnnotations.mockResolvedValue({ ...evaluation, referenceDistanceM: null });
			mocks.repo.updateAnnotationsById.mockResolvedValue({ caseRow: caseRow({ referenceLon: -60.1, referenceLat: -12.6 }) });

			const result = await caseService.updateCaseAnnotations({ caseId: CASE_ID }, { damageGeoJson: null, referencePoint: null }, actor, ctx);

			expect(result.referencePoint).toEqual([-60.1, -12.6]);
			expect(mocks.audit.record).toHaveBeenCalledOnce();
		});
	});

	describe('edição de dados do caso', () => {
		beforeEach(() => {
			mocks.repo.updateMetadataById.mockResolvedValue({ caseRow: caseRow() });
		});

		it('limpa campos opcionais quando vêm nulos e normaliza o documento do responsável', async () => {
			await caseService.updateCaseMetadata(
				{ caseId: CASE_ID },
				{ title: 'Novo <i>título</i>', externalRef: null, description: null, responsibleName: ' Fulano ', responsibleDocument: '529.982.247-25', responsibleMunicipality: null },
				actor,
				ctx,
			);

			expect(mocks.repo.updateMetadataById).toHaveBeenCalledWith(
				CASE_ID,
				expect.objectContaining({ externalRef: null, description: null, responsibleName: 'Fulano', responsibleDocument: '529.982.247-25', responsibleMunicipality: null }),
				'tx',
			);
		});

		it('preenche referência externa e descrição quando informadas e audita só os nomes dos campos', async () => {
			await caseService.updateCaseMetadata({ caseId: CASE_ID }, { externalRef: ' REF-1 ', description: 'Texto' }, actor, ctx);

			expect(mocks.repo.updateMetadataById).toHaveBeenCalledWith(CASE_ID, { externalRef: 'REF-1', description: 'Texto' }, 'tx');
			expect(mocks.audit.record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { fields: ['externalRef', 'description'] } }), 'tx');
		});

		it('caso inexistente dá erro de recurso não encontrado', async () => {
			mocks.repo.updateMetadataById.mockResolvedValue(null);

			await expect(caseService.updateCaseMetadata({ caseId: CASE_ID }, { title: 'Título ok' }, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		});
	});
});
