// Trava de segurança para produção: o repositório é público, então os valores de exemplo (senhas de banco e chave
// do armazenamento de arquivos) são conhecidos por qualquer pessoa. Em produção o sistema se recusa a subir com eles.
const DEV_SECRET_MARKERS = ['_dev_secret', 'sicam_s3_dev_secret_key', 'postgres_dev_secret'];

export interface ProductionSecretsInput {
	nodeEnv: string;
	databaseUrl: string;
	databaseMigratorUrl: string;
	s3SecretAccessKey: string;
	redisUrl: string;
}

// Devolve a lista de problemas encontrados (vazia quando está tudo certo ou quando não é produção)
export function findProductionSecretProblems(input: ProductionSecretsInput): string[] {
	if (input.nodeEnv !== 'production') {
		return [];
	}
	const checks: Array<[string, string]> = [
		['DATABASE_URL', input.databaseUrl],
		['DATABASE_MIGRATOR_URL', input.databaseMigratorUrl],
		['S3_SECRET_ACCESS_KEY', input.s3SecretAccessKey],
	];
	const problems = checks
		.filter(([, value]) => DEV_SECRET_MARKERS.some((marker) => value.includes(marker)))
		.map(([name]) => `${name} ainda usa a senha de exemplo do repositório.`);

	// Redis sem senha só é aceito quando ele fica numa rede interna do Docker (host "redis")
	const redisHost = new URL(input.redisUrl).hostname;
	if (!new URL(input.redisUrl).password && redisHost !== 'redis') {
		problems.push('REDIS_URL aponta para um Redis fora do Docker e não tem senha.');
	}
	return problems;
}
