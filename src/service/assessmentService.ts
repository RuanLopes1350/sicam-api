// Conferência da marcação pelos operadores. Nada aqui muda a análise, as áreas ou a carta.
import { createHash } from 'node:crypto';
import type { ContourVariants, VariantKey } from '../config/db/schema/assessments.js';
import { withTransaction } from '../config/dbConfig.js';
import assessmentRepository from '../repository/assessmentRepository.js';
import auditRepository from '../repository/auditRepository.js';
import type { AuthenticatedUser, RequestClientContext } from '../utils/helpers/requestGuard.js';
import { DomainError } from '../utils/helpers/domainError.js';
import {
	CONTOUR_ANSWERS,
	type CreateAssessmentBody,
	CreateAssessmentBodySchema,
	MAX_REFERENCE_POINTS,
	PARTIAL_CHANGE_ANSWERS,
	REFERENCE_ANSWERS,
} from '../utils/validation/assessmentValidation.js';
import { findRingProblem } from '../utils/validation/geometryValidation.js';
import { RunIdParamsSchema } from '../utils/validation/runValidation.js';
import { latestAssessments, summarizeAssessments, toAssessmentExport } from './assessmentSummary.js';
import { CANDIDATE_CLEARED_CUTOFF, computeContourVariants } from './assessmentVariants.js';

// Só análise que terminou o cálculo tem o que conferir
const ASSESSABLE_STATUSES = ['ready_for_review', 'exporting', 'frozen'];

type ContourAnswer = (typeof CONTOUR_ANSWERS)[number];
type PartialAnswer = (typeof PARTIAL_CHANGE_ANSWERS)[number];
type ReferenceAnswer = (typeof REFERENCE_ANSWERS)[number];
type PolygonGeometry = { type: 'Polygon'; coordinates: number[][][] };
type RunContext = NonNullable<Awaited<ReturnType<typeof assessmentRepository.findRunContext>>>;

async function loadRun(rawParams: unknown): Promise<{ runId: string; run: RunContext }> {
	const { runId } = RunIdParamsSchema.parse(rawParams);
	const run = await assessmentRepository.findRunContext(runId);
	if (!run) {
		throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execução analítica não encontrada.');
	}
	if (!ASSESSABLE_STATUSES.includes(run.status)) {
		throw new DomainError('ERR_RUN_NOT_REVIEWABLE', `Conferência indisponível no estado atual ('${run.status}').`);
	}
	return { runId, run };
}

// Qual corte aparece como contorno A. Muda de operador para operador e não muda para o mesmo operador.
export function contourSides(runId: string, userId: string): { a: VariantKey; b: VariantKey } {
	const swapped = createHash('sha256').update(`${runId}:${userId}`).digest()[0]! % 2 === 1;
	return swapped ? { a: 'candidate', b: 'current' } : { a: 'current', b: 'candidate' };
}

const storedItems = (metadata: Record<string, unknown>) =>
	(metadata as { items: Array<{ raw: never }> }).items.map((item) => item.raw);

export async function getAssessmentOverview(rawParams: unknown, actor: AuthenticatedUser) {
	const { runId } = await loadRun(rawParams);
	const [partialChanges, rows] = await Promise.all([
		assessmentRepository.listPartialChanges(runId),
		assessmentRepository.listByRun(runId),
	]);
	const mine = latestAssessments(rows.filter((row) => row.createdBy === actor.id));
	const contour = mine.find((row) => row.kind === 'contour');
	const sides = contourSides(runId, actor.id);
	// A resposta volta como letra, do jeito que o operador a deu
	const contourLetter = contour
		? contour.answer === sides.a
			? 'a'
			: contour.answer === sides.b
				? 'b'
				: contour.answer
		: null;

	return {
		partialChanges: partialChanges.map(({ featureId, areaHa, geometry }) => ({ featureId, areaHa, geometry })),
		references: mine
			.filter((row) => row.kind === 'reference')
			.map((row) => ({ id: row.id, answer: row.answer as ReferenceAnswer, geometry: row.geometry as PolygonGeometry })),
		answers: {
			contour: contourLetter as ContourAnswer | null,
			partialChanges: Object.fromEntries(
				mine.filter((row) => row.kind === 'partial_change').map((row) => [row.featureId!, row.answer as PartialAnswer]),
			),
		},
	};
}

export async function getContourComparison(
	rawParams: unknown,
	actor: AuthenticatedUser,
	computeVariants: typeof computeContourVariants = computeContourVariants,
) {
	const { runId, run } = await loadRun(rawParams);
	if (run.algorithmParams.ndviClearedMax >= CANDIDATE_CLEARED_CUTOFF) {
		return { comparison: null, unavailableReason: 'Esta análise já usa corte de 0,50 ou mais: não há o que comparar.' };
	}

	let variants: ContourVariants | null = await assessmentRepository.findComparison(runId);
	if (!variants) {
		variants = await computeVariants({
			aoiGeoJson: run.aoiGeoJson,
			utmSrid: run.utmSrid,
			algorithmParams: run.algorithmParams,
			t0Provider: run.t0Provider,
			t0Items: storedItems(run.t0StacMetadata),
			t1Provider: run.t1Provider,
			t1Items: storedItems(run.t1StacMetadata),
		});
		await assessmentRepository.saveComparison(runId, variants);
	}

	const sides = contourSides(runId, actor.id);
	const answered = (await assessmentRepository.listByRun(runId)).some(
		(row) => row.kind === 'contour' && row.createdBy === actor.id,
	);
	const side = (key: VariantKey) => ({
		geometry: variants[key].geometry,
		revealed: answered ? { cutoff: variants[key].cutoff, areaHa: variants[key].areaHa } : null,
	});

	return {
		comparison: {
			identical: JSON.stringify(variants.current.geometry) === JSON.stringify(variants.candidate.geometry),
			a: side(sides.a),
			b: side(sides.b),
		},
		unavailableReason: null,
	};
}

// Monta a linha a gravar conforme a pergunta respondida
async function buildAnswer(runId: string, run: RunContext, body: CreateAssessmentBody, userId: string) {
	const base = {
		engineVersion: run.engineVersion,
		algorithmParams: run.algorithmParams,
		t0: { date: run.t0AcquiredAt.toISOString(), provider: run.t0Provider, itemIds: run.t0ItemIds },
		t1: { date: run.t1AcquiredAt.toISOString(), provider: run.t1Provider, itemIds: run.t1ItemIds },
	};

	if (body.kind === 'contour') {
		const variants = await assessmentRepository.findComparison(runId);
		if (!variants) {
			throw new DomainError('ERR_RESOURCE_CONFLICT', 'Abra a comparação dos contornos antes de responder.');
		}
		const sides = contourSides(runId, userId);
		const answer: string = body.answer === 'a' || body.answer === 'b' ? sides[body.answer] : body.answer;
		return { featureId: null, answer, geometry: null, context: { ...base, shownAs: sides, variants } };
	}

	if (body.kind === 'partial_change') {
		const change = (await assessmentRepository.listPartialChanges(runId)).find((row) => row.featureId === body.featureId);
		if (!change) {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Área de alteração parcial não encontrada nesta análise.');
		}
		const { geometry, featureId, ...measures } = change;
		return { featureId, answer: body.answer, geometry, context: { ...base, ...measures } };
	}

	const ring = body.geometry.coordinates[0];
	if (body.geometry.coordinates.length !== 1 || !ring || ring.length > MAX_REFERENCE_POINTS || findRingProblem(ring)) {
		throw new DomainError('ERR_INVALID_GEOMETRY', 'Desenho inválido: feche uma área com 3 a 500 pontos, dentro do Brasil.');
	}
	const geometry = JSON.stringify(body.geometry);
	const measure = await assessmentRepository.measureReference(runId, geometry);
	if (!measure.valid || !measure.insideLot) {
		throw new DomainError('ERR_INVALID_GEOMETRY', 'Desenho inválido: as linhas não podem se cruzar e a área precisa estar sobre o lote.');
	}
	// O acerto só é medido para desmatamento, e quando os dois contornos já foram calculados
	const variants = body.answer === 'deforestation' ? await assessmentRepository.findComparison(runId) : null;
	const agreement = variants
		? {
				current: await assessmentRepository.measureAgreement(geometry, JSON.stringify(variants.current.geometry)),
				candidate: await assessmentRepository.measureAgreement(geometry, JSON.stringify(variants.candidate.geometry)),
			}
		: null;
	return {
		featureId: null,
		answer: body.answer,
		geometry: body.geometry,
		context: { ...base, areaHa: Number(measure.areaHa.toFixed(4)), agreement },
	};
}

export async function recordAssessment(
	rawParams: unknown,
	rawBody: unknown,
	actor: AuthenticatedUser,
	clientCtx: RequestClientContext,
) {
	const body = CreateAssessmentBodySchema.parse(rawBody);
	const { runId, run } = await loadRun(rawParams);
	const answer = await buildAnswer(runId, run, body, actor.id);

	const row = await withTransaction(async (tx) => {
		const created = await assessmentRepository.insert(
			{ runId, kind: body.kind, ...answer, note: body.note || null, createdBy: actor.id },
			tx,
		);
		await auditRepository.insert(
			{
				actorUserId: actor.id,
				action: 'assessment_recorded',
				entityType: 'analysis_run',
				entityId: runId,
				ipAddress: clientCtx.ipAddress,
				userAgent: clientCtx.userAgent,
				correlationId: clientCtx.correlationId,
				metadata: { kind: body.kind, answer: answer.answer, featureId: answer.featureId },
			},
			tx,
		);
		return created;
	});

	return { id: row.id };
}

export async function getAssessmentSummary() {
	return summarizeAssessments(await assessmentRepository.listAll());
}

export async function getAssessmentExport() {
	return toAssessmentExport(await assessmentRepository.listAll());
}
