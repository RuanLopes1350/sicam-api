// Regras que precisam estar atendidas antes de emitir qualquer carta (execução ou série).
// A identificação do responsável NÃO entra: ainda não há acesso ao cadastro e ela pode sair em branco.
// O dano ambiental também NÃO entra: descobrir a área do dano é justamente o que a análise faz. Sem dano
// delimitado pelo analista, a carta destaca a área detectada por satélite (indicativa).
// A validade das geometrias é garantida pelo próprio banco (CHECK ST_IsValid), então não é repetida aqui.
import { DomainError } from '../helpers/domainError.js';

export interface EmissionFields {
	municipalityName: string | null;
	stateUf: string | null;
}

export interface EmissionBlocker {
	field: string;
	reason: string;
	message: string;
}

export function findEmissionBlockers(fields: EmissionFields): EmissionBlocker[] {
	const blockers: EmissionBlocker[] = [];

	if (!fields.municipalityName || !fields.stateUf?.trim()) {
		blockers.push({
			field: 'municipality',
			reason: 'MUNICIPALITY_MISSING',
			message: 'o caso está sem município ou UF (importe a malha do IBGE e crie o caso de novo)',
		});
	}

	return blockers;
}

// Lança um erro com a lista completa do que falta, para o analista resolver de uma vez
export function assertReadyForEmission(fields: EmissionFields): void {
	const blockers = findEmissionBlockers(fields);
	if (blockers.length === 0) {
		return;
	}

	const messages = blockers.map((blocker) => blocker.message).join('; ');
	throw new DomainError('ERR_EMISSION_BLOCKED', `Antes de emitir a carta: ${messages}.`, {
		invalidParams: blockers.map(({ field, reason }) => ({ field, reason })),
	});
}

// Revisão das marcações antes de emitir: o sistema propõe e uma pessoa decide. Se ainda há marcação automática que
// ninguém confirmou nem descartou, a carta só sai se o analista disser, de propósito, que quer emitir sem revisar.
export function assertDetectionsReviewed(unreviewedCount: number, acknowledgeUnreviewed: boolean): void {
	if (unreviewedCount === 0 || acknowledgeUnreviewed) {
		return;
	}
	throw new DomainError(
		'ERR_EMISSION_BLOCKED',
		`Antes de emitir a carta: ${unreviewedCount} marcação(ões) automática(s) ainda sem revisão. Confirme as marcações ou escolha emitir sem revisar.`,
		{ invalidParams: [{ field: 'acknowledgeUnreviewed', reason: 'FEATURES_NOT_REVIEWED', meta: { unreviewedCount } }] },
	);
}
