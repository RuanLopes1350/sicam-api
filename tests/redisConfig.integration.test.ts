import { afterAll, describe, expect, it } from 'vitest';
import {
	checkRedisReadiness,
	closeRedis,
	createRedisSubscriber,
	getCartographyExportQueue,
	getGeoAnalysisQueue,
	getRedis,
	getSeriesExportQueue,
	getSeriesPlanningQueue,
} from '../src/config/redisConfig.js';

// Usa o Redis local do docker compose: as filas só são criadas, nenhum trabalho é enviado
describe('conexões e filas do Redis', () => {
	afterAll(closeRedis);

	it('reaproveita a mesma conexão e as mesmas filas nas chamadas seguintes', async () => {
		expect(getRedis()).toBe(getRedis());
		expect(getGeoAnalysisQueue()).toBe(getGeoAnalysisQueue());
		expect(getCartographyExportQueue()).toBe(getCartographyExportQueue());
		expect(getSeriesPlanningQueue()).toBe(getSeriesPlanningQueue());
		expect(getSeriesExportQueue()).toBe(getSeriesExportQueue());
		expect(getGeoAnalysisQueue().name).toBe('geo-analysis');
		expect(getSeriesExportQueue().name).toBe('series-export');

		// Espera as filas terminarem de conectar: fechar no meio da conexão gera erros soltos no teste seguinte
		await Promise.all([getGeoAnalysisQueue(), getCartographyExportQueue(), getSeriesPlanningQueue(), getSeriesExportQueue()].map((queue) => queue.waitUntilReady()));
	});

	it('o assinante é uma conexão separada e o teste de saúde responde', async () => {
		const subscriber = createRedisSubscriber();
		expect(subscriber).not.toBe(getRedis());
		await subscriber.quit();

		expect(await checkRedisReadiness()).toBe(true);
	});

	it('fechar encerra tudo e uma nova chamada cria conexões novas', async () => {
		const before = getRedis();
		await closeRedis();
		await closeRedis();

		expect(getRedis()).not.toBe(before);
	});
});
