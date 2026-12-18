import { describe, expect, it } from 'vitest';
import cartographyRepository from '../src/repository/cartographyRepository.js';

// Banco de mentira: devolve as geometrias do limite como o PostGIS entregaria
function fakeDb(geoms: unknown[]) {
	const chain = { from: () => chain, where: async () => geoms.map((geom) => ({ geom })) };
	return { select: () => chain } as never;
}

describe('trechos do limite municipal', () => {
	it('aceita linha, várias linhas e descarta linha de um ponto só e coleção vazia', async () => {
		const line = [[-60, -12], [-59.9, -12]];
		const lines = await cartographyRepository.findMunicipalBoundaryLines([-61, -13, -59, -11], fakeDb([
			{ type: 'LineString', coordinates: line },
			{ type: 'LineString', coordinates: [[-60, -12]] },
			{ type: 'MultiLineString', coordinates: [line, line] },
			{ type: 'GeometryCollection' },
		]));

		expect(lines).toEqual([line, line, line]);
	});
});
