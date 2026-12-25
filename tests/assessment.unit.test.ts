import { describe, expect, it, vi } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import assessmentRepository, { type AssessmentRow } from '../src/repository/assessmentRepository.js';
import { contourSides } from '../src/service/assessmentService.js';
import { latestAssessments, summarizeAssessments, toAssessmentExport } from '../src/service/assessmentSummary.js';
import { computeContourVariants, type VariantInput } from '../src/service/assessmentVariants.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { readCanonicalSceneBands } from '../src/utils/geo/core/cogBandReader.js';
import { brokenDb } from './helpers/brokenDb.js';
import { utmBox } from './helpers/fixtures.js';

vi.mock('../src/utils/geo/core/cogBandReader.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/utils/geo/core/cogBandReader.js')>()),
	readCanonicalSceneBands: vi.fn(),
}));

// Lote fictício de 300 m: antes tudo mata; depois um bloco de solo exposto e outro com restos (NDVI 0,47)
const lot = utmBox(805_000, 8_595_000, 805_300, 8_595_300);
const grid = createCanonicalGrid(lot, 31980);
// A grade tem folga em volta do lote: os blocos são contados a partir do primeiro pixel do lote
const corner = buildCanonicalAoiMask(grid).indexOf(1);

function scene(moment: 'T0' | 'T1') {
	const red = new Float32Array(grid.pixelCount).fill(0.04);
	const nir = new Float32Array(grid.pixelCount).fill(0.4);
	if (moment === 'T1') {
		for (let row = 4; row < 12; row++) {
			for (let col = 4; col < 12; col++) {
				const pixel = corner + row * grid.width + col;
				red[pixel] = 0.2;
				nir[pixel] = 0.3;
				red[pixel + 14] = 0.15;
				nir[pixel + 14] = 0.42;
			}
		}
	}
	return { red, nir, blue: red, green: red, scl: new Uint8Array(grid.pixelCount).fill(4), radiometryAudit: [], tileReports: [] };
}

const fakeReader = (async ({ items }: { items: Array<{ id: string }> }) => scene(items[0]!.id as 'T0' | 'T1')) as unknown as typeof readCanonicalSceneBands;

const input: VariantInput = {
	aoiGeoJson: lot,
	utmSrid: 31980,
	algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD,
	t0Provider: 'aws_earth_search',
	t0Items: [{ id: 'T0' } as never],
	t1Provider: 'aws_earth_search',
	t1Items: [{ id: 'T1' } as never],
};

describe('contornos comparados', () => {
	it('o corte candidato pega também o chão com restos', async () => {
		const { current, candidate } = await computeContourVariants(input, fakeReader);

		expect(current.cutoff).toBe(0.42);
		expect(candidate.cutoff).toBe(0.5);
		expect(current.areaHa).toBeGreaterThan(0.4);
		expect(candidate.areaHa).toBeCloseTo(current.areaHa * 2, 1);
		expect(current.geometry.coordinates).toHaveLength(1);
		expect(candidate.geometry.coordinates).toHaveLength(2);
	});

	it('usa o leitor de cenas do motor quando nenhum é informado', async () => {
		vi.mocked(readCanonicalSceneBands).mockImplementation(fakeReader);

		await expect(computeContourVariants(input)).resolves.toMatchObject({ current: { cutoff: 0.42 } });
		expect(readCanonicalSceneBands).toHaveBeenCalledWith(expect.objectContaining({ opticalBands: 'red_nir' }));
	});

	it('o mesmo operador vê sempre a mesma ordem, e operadores diferentes podem ver ordens diferentes', () => {
		const orders = Array.from({ length: 40 }, (_, i) => contourSides('run', `operador-${i}`).a);

		expect(new Set(orders)).toEqual(new Set(['current', 'candidate']));
		expect(contourSides('run', 'x')).toEqual(contourSides('run', 'x'));
		expect(contourSides('run', 'x').a).not.toBe(contourSides('run', 'x').b);
	});
});

let sequence = 0;
function row(values: Partial<AssessmentRow>): AssessmentRow {
	sequence++;
	return {
		id: `id-${sequence}`,
		runId: 'run-1',
		kind: 'contour',
		featureId: null,
		answer: 'current',
		geometry: null,
		context: {},
		note: null,
		createdBy: 'ana',
		createdAt: new Date('2026-12-24T12:00:00Z'),
		...values,
	};
}

describe('resumo e exportação das respostas', () => {
	const rows = [
		row({ answer: 'current' }),
		row({ answer: 'candidate' }),
		row({ createdBy: 'bruno', answer: 'candidate' }),
		row({ kind: 'partial_change', featureId: 'f1', answer: 'clearing_residue', context: { distanceToDeforestationM: 8 } }),
		row({ kind: 'partial_change', featureId: 'f2', answer: 'fire', context: { distanceToDeforestationM: 300 } }),
		row({ kind: 'partial_change', featureId: 'f3', answer: 'unsure', runId: 'run-2', context: { distanceToDeforestationM: null } }),
		row({ kind: 'reference', answer: 'deforestation', context: { agreement: { current: 0.5, candidate: 0.8 } }, note: 'observação livre' }),
		row({ kind: 'reference', answer: 'deforestation', context: { agreement: { current: 0.7, candidate: 0.9 } } }),
		row({ kind: 'reference', answer: 'fire', context: { agreement: null }, geometry: { type: 'Polygon', coordinates: [] } }),
	];

	it('vale a resposta mais nova de cada operador e cada desenho conta um', () => {
		expect(latestAssessments(rows)).toHaveLength(8);
		expect(summarizeAssessments(rows)).toEqual({
			runs: 2,
			operators: 2,
			contour: { current: 0, candidate: 2, both: 0, neither: 0, unsure: 0 },
			partialChange: {
				near: { selective_logging: 0, fire: 0, clearing_residue: 1, no_change: 0, unsure: 0 },
				far: { selective_logging: 0, fire: 1, clearing_residue: 0, no_change: 0, unsure: 1 },
			},
			reference: { count: 3, agreementCount: 2, meanAgreementCurrent: 0.6, meanAgreementCandidate: 0.85 },
		});
	});

	it('sem respostas não há média', () => {
		expect(summarizeAssessments([]).reference).toEqual({ count: 0, agreementCount: 0, meanAgreementCurrent: null, meanAgreementCandidate: null });
	});

	it('exporta sem o identificador do usuário nem a observação', () => {
		const exported = toAssessmentExport(rows);
		const text = JSON.stringify(exported);

		expect(exported.features).toHaveLength(8);
		expect(new Set(exported.features.map((f) => f.properties.operator))).toEqual(new Set(['operador-1', 'operador-2']));
		expect(text).not.toContain('bruno');
		expect(text).not.toContain('observação livre');
		expect(exported.features.at(-1)!.geometry).toEqual({ type: 'Polygon', coordinates: [] });
	});
});

describe('repositório da conferência com o banco fora do ar', () => {
	it('traduz a falha em erro de domínio', async () => {
		const calls = [
			assessmentRepository.findRunContext('r', brokenDb),
			assessmentRepository.findComparison('r', brokenDb),
			assessmentRepository.saveComparison('r', {} as never, brokenDb),
			assessmentRepository.listPartialChanges('r', brokenDb),
			assessmentRepository.insert({} as never, brokenDb),
			assessmentRepository.listByRun('r', brokenDb),
			assessmentRepository.listAll(brokenDb),
			assessmentRepository.measureReference('r', '{}', brokenDb),
			assessmentRepository.measureAgreement('{}', '{}', brokenDb),
		];

		for (const call of calls) {
			await expect(call).rejects.toMatchObject({ name: 'DomainError' });
		}
	});
});
