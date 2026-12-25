// Contas sobre as respostas dos operadores (sem banco): o que vale, o resumo e o arquivo exportado.
import type { AssessmentRow } from '../repository/assessmentRepository.js';
import type { AssessmentSummary } from '../utils/validation/assessmentValidation.js';

// Até esta distância a "alteração parcial" é tratada como encostada no desmatamento
export const NEAR_DEFORESTATION_M = 20;

// Vale a resposta mais nova de cada operador para cada pergunta; desenhos contam um a um.
// As linhas chegam da mais antiga para a mais nova.
export function latestAssessments(rows: AssessmentRow[]): AssessmentRow[] {
	const latest = new Map<string, AssessmentRow>();
	for (const row of rows) {
		const key = row.kind === 'reference' ? row.id : [row.runId, row.kind, row.featureId, row.createdBy].join(':');
		latest.set(key, row);
	}
	return [...latest.values()];
}

const mean = (values: number[]) =>
	values.length === 0 ? null : Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3));

export function summarizeAssessments(rows: AssessmentRow[]): AssessmentSummary {
	const current = latestAssessments(rows);
	const contour = { current: 0, candidate: 0, both: 0, neither: 0, unsure: 0 };
	const emptyPartial = () => ({ selective_logging: 0, fire: 0, clearing_residue: 0, no_change: 0, unsure: 0 });
	const partialChange = { near: emptyPartial(), far: emptyPartial() };
	const references = current.filter((row) => row.kind === 'reference');

	for (const row of current) {
		if (row.kind === 'contour') {
			contour[row.answer as keyof typeof contour]++;
		}
		if (row.kind === 'partial_change') {
			const distance = row.context.distanceToDeforestationM as number | null;
			const side = distance !== null && distance <= NEAR_DEFORESTATION_M ? 'near' : 'far';
			partialChange[side][row.answer as keyof ReturnType<typeof emptyPartial>]++;
		}
	}

	const agreements = references
		.map((row) => row.context.agreement as { current: number; candidate: number } | null)
		.filter((agreement) => agreement !== null);

	return {
		runs: new Set(current.map((row) => row.runId)).size,
		operators: new Set(current.map((row) => row.createdBy)).size,
		contour,
		partialChange,
		reference: {
			count: references.length,
			agreementCount: agreements.length,
			meanAgreementCurrent: mean(agreements.map((agreement) => agreement.current)),
			meanAgreementCandidate: mean(agreements.map((agreement) => agreement.candidate)),
		},
	};
}

// GeoJSON para calibrar limites e treinar um classificador. Não leva nome de ninguém nem o texto livre das observações.
export function toAssessmentExport(rows: AssessmentRow[]) {
	const aliases = new Map<string, string>();
	const features = latestAssessments(rows).map((row) => {
		if (!aliases.has(row.createdBy)) {
			aliases.set(row.createdBy, `operador-${aliases.size + 1}`);
		}
		return {
			type: 'Feature',
			geometry: row.geometry ?? null,
			properties: {
				kind: row.kind,
				answer: row.answer,
				runId: row.runId,
				operator: aliases.get(row.createdBy),
				createdAt: row.createdAt.toISOString(),
				context: row.context,
			},
		};
	});
	return { type: 'FeatureCollection' as const, features };
}
