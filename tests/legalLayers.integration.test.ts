import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { closeDb } from '../src/config/dbConfig.js';
import { env } from '../src/config/env.js';
import { legalRepository } from '../src/repository/legalRepository.js';
import { syncLegalLayers } from '../src/service/legalSyncService.js';
import { buildLegalAnnexPage } from '../src/utils/geo/cartography/legalAnnex.js';
import { LEGAL_LAYERS } from '../src/utils/geo/legal/legalLayers.js';
import { fetchLegalLayer } from '../src/utils/geo/legal/sedamWfsClient.js';

// Quadrado fictício perto de Vilhena, de `size` graus a partir do canto sudoeste
function square(west: number, south: number, size: number) {
	return {
		type: 'Polygon',
		coordinates: [
			[
				[west, south],
				[west + size, south],
				[west + size, south + size],
				[west, south + size],
				[west, south],
			],
		],
	};
}

const LOT = square(-50.2, -5.7, 0.02);
const DAMAGE = square(-50.2, -5.7, 0.01);

// Simula o GeoServer: cada camada tem a resposta que o teste definir
function fakeWfs(byLayer: Record<string, unknown[]>, requested: URL[] = [], pageSize = 1000) {
	return {
		lookupFn: async () => [{ address: '200.0.0.1', family: 4 }],
		maxAttempts: 1,
		fetchFn: (async (input: string) => {
			const url = new URL(input);
			requested.push(url);
			const typeName = url.searchParams.get('typeNames')!;
			const all = byLayer[typeName];
			if (!all) return new Response('erro', { status: 400 });
			const start = Number(url.searchParams.get('startIndex') ?? 0);
			return Response.json({ numberMatched: all.length, features: all.slice(start, start + pageSize) });
		}) as typeof fetch,
	};
}

describe('bases legais', () => {
	const embargo = {
		geometry: square(-50.2, -5.7, 0.01),
		properties: { num_embarg: ' 000435 ', data: '2021-10-27', nome: 'não deve ser lido' },
	};

	// O usuário da aplicação não apaga os registros de importação; a limpeza usa o usuário das migrações
	async function clearLegalTables() {
		const migrator = new pg.Client({ connectionString: env.DATABASE_MIGRATOR_URL });
		await migrator.connect();
		await migrator.query('DELETE FROM legal_features');
		await migrator.query('DELETE FROM legal_layer_snapshots');
		await migrator.end();
	}

	beforeAll(clearLegalTables);

	afterAll(async () => {
		await clearLegalTables();
		await closeDb();
	});

	it('sem nenhuma base importada, não há o que afirmar', async () => {
		expect(await legalRepository.findCrossing({ aoiGeoJson: LOT, damageGeoJson: null, utmSrid: 31982 })).toBeNull();
	});

	it('pede só geometria, número e data, e pagina até o fim', async () => {
		const requested: URL[] = [];
		const layer = LEGAL_LAYERS.find((item) => item.key === 'embargo_ibama')!;
		const rows = [1, 2, 3].map((n) => ({
			geometry: square(-50.2, -5.7, 0.01),
			properties: { num_tad: String(n), dat_embarg: '1998-10-25T04:00:00Z' },
		}));

		const features = await fetchLegalLayer(layer, fakeWfs({ [layer.typeName]: [...rows, { geometry: null, properties: {} }] }, requested, 3));

		expect(features.map((feature) => feature.reference)).toEqual(['1', '2', '3']);
		expect(features[0]!.referenceDate).toBe('1998-10-25');
		expect(requested).toHaveLength(2);
		expect(requested[0]!.searchParams.get('propertyName')).toBe('geometry,num_tad,dat_embarg');
		expect(requested[0]!.searchParams.get('startIndex')).toBeNull();
		expect(requested[1]!.searchParams.get('startIndex')).toBe('3');
		expect(requested[0]!.searchParams.get('cql_filter')).toBe("sigla_uf='RO'");
	});

	it('importa o que responde, registra o que falha e cruza com o lote e o dano', async () => {
		const result = await syncLegalLayers(
			fakeWfs({
				'copam:embargos_ativos_mv_public': [embargo],
				'cogeo:vw_uc_estadual': [{ geometry: square(-49, -4, 0.01), properties: { nome: 'LONGE' } }],
				'funai:tis_poligonais': [],
			}),
		);

		expect(result.imported).toEqual({ embargo_estadual: 1, uc_estadual: 1 });
		expect(result.failed).toContain('terra_indigena');
		expect(result.failed).toContain('embargo_ibama');

		const crossing = (await legalRepository.findCrossing({ aoiGeoJson: LOT, damageGeoJson: DAMAGE, utmSrid: 31982 }))!;
		expect(crossing.overlaps).toHaveLength(1);
		expect(crossing.overlaps[0]).toMatchObject({
			label: 'Embargo estadual (SEDAM)',
			reference: '000435',
			referenceDate: '2021-10-27',
		});
		// cerca de 1,1 km x 1,1 km
		expect(crossing.overlaps[0]!.lotHa).toBeGreaterThan(110);
		expect(crossing.overlaps[0]!.damageHa).toBeCloseTo(crossing.overlaps[0]!.lotHa, 1);
		expect(crossing.sources.find((source) => source.label === 'Terra indígena')!.consultedAt).toBeNull();
		const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Porto_Velho' });
		expect(crossing.sources.find((source) => source.label === 'Embargo estadual (SEDAM)')!.consultedAt).toBe(today);

		const withoutDamage = (await legalRepository.findCrossing({ aoiGeoJson: LOT, damageGeoJson: null, utmSrid: 31982 }))!;
		expect(withoutDamage.overlaps[0]!.damageHa).toBeNull();
	});

	it('a folha do anexo lista o que achou, sem chamar a área de regular', () => {
		const source = { label: 'Terra indígena', consultedAt: '2026-12-17' };
		const page = (overlaps: number) =>
			buildLegalAnnexPage({
				crossing: {
					sources: [source, { label: 'Embargo IBAMA', consultedAt: null }],
					overlaps: Array.from({ length: overlaps }, () => ({
						label: '<b>',
						reference: null,
						referenceDate: null,
						lotHa: 1,
						damageHa: null,
					})),
				},
				protocol: 'P-1',
				issueLabel: 'v1',
			});

		expect(page(0)).toContain('Nenhuma sobreposição nas bases consultadas');
		expect(page(0)).toContain('consultada em 17/12/2026');
		expect(page(0)).toContain('Embargo IBAMA: não consultada');
		expect(page(0)).not.toMatch(/área regular/i);
		expect(page(32)).toContain('Mais 2 sobreposição(ões)');
		expect(page(1)).toContain('&lt;b&gt;');
	});
});
