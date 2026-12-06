import { describe, expect, it } from 'vitest';
import type { CanonicalSceneBands } from '../src/utils/geo/core/cogBandReader.js';
import { evaluateSceneDataQuality } from '../src/utils/geo/core/geoCorePipeline.js';

function scene(sclFill: (i: number) => number, n: number): CanonicalSceneBands {
	const scl = new Uint8Array(n);
	for (let i = 0; i < n; i++) scl[i] = sclFill(i);
	const f = new Float32Array(n);
	return {
		blue: f,
		green: f,
		red: f,
		nir: f,
		scl,
		radiometryAudit: [],
		tileReports: [
			{ itemId: 'A', status: 'used' },
			{ itemId: 'B', status: 'read_error', detail: 'timeout' },
		],
	};
}

describe('evaluateSceneDataQuality', () => {
	const n = 1000;
	const aoiMask = new Uint8Array(n).fill(1);

	it('retorna cobertura 100% e relata os tiles', () => {
		const q = evaluateSceneDataQuality('T0', scene(() => 4, n), aoiMask);
		expect(q.coveragePct).toBe(100);
		expect(q.tiles.map((t) => t.status)).toEqual(['used', 'read_error']);
	});

	it('mede apenas pixels dentro da AOI (margem sem dado não conta)', () => {
		const mask = new Uint8Array(n);
		for (let i = 0; i < 500; i++) mask[i] = 1;
		const q = evaluateSceneDataQuality('T1', scene((i) => (i < 500 ? 4 : 0), n), mask);
		expect(q.coveragePct).toBe(100);
	});

	it('reporta cobertura parcial acima do mínimo', () => {
		const q = evaluateSceneDataQuality('T0', scene((i) => (i < 800 ? 4 : 0), n), aoiMask);
		expect(q.coveragePct).toBe(80);
	});

	it('falha com ERR_SCENE_DATA_INCOMPLETE abaixo de 50% de cobertura e cita os tiles', () => {
		expect(() => evaluateSceneDataQuality('T1', scene((i) => (i < 300 ? 4 : 0), n), aoiMask)).toThrowError(
			/Cena T1: apenas 30% .*B:read_error\(timeout\)/,
		);
	});
});
