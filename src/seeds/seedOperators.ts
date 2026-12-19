import { randomUUID } from 'node:crypto';
import { withTransaction } from '../config/dbConfig.js';
import type { UserRole } from '../config/db/schema/enums.js';
import { logger } from '../config/loggerConfig.js';
import userRepository from '../repository/userRepository.js';
import auditService from '../service/auditService.js';
import { hashPassword } from '../utils/helpers/crypto.js';

interface SeedOperator {
	fullName: string;
	registrationCode: string;
	email: string;
	password: string;
	role: UserRole;
}

// Senhas de exemplo dos usuários de desenvolvimento. Estão no repositório público: nunca valem em produção.
const EXAMPLE_PASSWORDS = ['Sicam@Admin2026!', 'Sicam@Analista2026!', 'Sicam@Auditor2026!'];

const DEV_OPERATORS: SeedOperator[] = [
	{
		fullName: 'Administrador Institucional SICAM',
		registrationCode: 'ADM-0001',
		email: 'admin@sicam.gov.br',
		password: process.env.SEED_ADMIN_PASSWORD ?? 'Sicam@Admin2026!',
		role: 'admin',
	},
	{
		fullName: 'Analista Ambiental Sênior',
		registrationCode: 'ANA-0001',
		email: 'analista@sicam.gov.br',
		password: process.env.SEED_ANALYST_PASSWORD ?? 'Sicam@Analista2026!',
		role: 'analyst',
	},
	{
		fullName: 'Auditor Técnico Externo',
		registrationCode: 'AUD-0001',
		email: 'auditor@sicam.gov.br',
		password: process.env.SEED_AUDITOR_PASSWORD ?? 'Sicam@Auditor2026!',
		role: 'auditor',
	},
];

const MIN_PRODUCTION_PASSWORD_LENGTH = 12;

// Em produção cria só o administrador, com e-mail e senha vindos do ambiente. Os demais usuários o próprio
// administrador cadastra pela tela. Sem senha forte, o comando se recusa a rodar.
export function buildSeedOperators(env: NodeJS.ProcessEnv): SeedOperator[] {
	if (env.NODE_ENV !== 'production') {
		return DEV_OPERATORS;
	}
	const email = env.SEED_ADMIN_EMAIL?.trim();
	const password = env.SEED_ADMIN_PASSWORD ?? '';
	if (!email) {
		throw new Error('Em produção, defina SEED_ADMIN_EMAIL com o e-mail do primeiro administrador.');
	}
	if (password.length < MIN_PRODUCTION_PASSWORD_LENGTH || EXAMPLE_PASSWORDS.includes(password)) {
		throw new Error(`Em produção, defina SEED_ADMIN_PASSWORD com pelo menos ${MIN_PRODUCTION_PASSWORD_LENGTH} caracteres e diferente da senha de exemplo.`);
	}
	return [{ fullName: env.SEED_ADMIN_NAME?.trim() || 'Administrador', registrationCode: 'ADM-0001', email, password, role: 'admin' }];
}

export async function runSeed(): Promise<void> {
	for (const op of buildSeedOperators(process.env)) {
		const existing = await userRepository.findByEmailWithHash(op.email);

		if (existing) {
			logger.info({ email: op.email, role: op.role }, 'Operador seed já existe - mantido.');
			continue;
		}

		const passwordHash = await hashPassword(op.password);
		await withTransaction(async (tx) => {
			const created = await userRepository.create(
				{
					fullName: op.fullName,
					registrationCode: op.registrationCode,
					email: op.email,
					passwordHash,
					role: op.role,
				},
				tx,
			);

			await auditService.record(
				{
					actorUserId: null,
					action: 'user_created',
					entityType: 'user',
					entityId: created.id,
					correlationId: randomUUID(),
					metadata: { source: 'db:seed', email: op.email, role: op.role },
				},
				tx,
			);
		});

		logger.info({ email: op.email, role: op.role }, 'Operador seed criado com Argon2id.');
	}
}
