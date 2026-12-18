import { describe, expect, it } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import { classifyMultitemporalNdvi, PIXEL_CLASS, resolveAndValidateAlgorithmParams } from '../src/utils/geo/core/ndviClassifier.js';
import { DomainError } from '../src/utils/helpers/domainError.js';
import {
	assertAuthorizedUser,
	assertBodyObject,
	assertRequiredBodyFields,
	assertRequiredParams,
	extractClientContext,
} from '../src/utils/helpers/requestGuard.js';

const CUSTOM = { ...ANALYSIS_PRESETS.TECHNICAL_STANDARD };

// Resultado de uma chamada que deve falhar: o motivo de cada parâmetro recusado
function reasonsOf(call: () => unknown): string[] {
	try {
		call();
	} catch (error) {
		return ((error as DomainError).invalidParams ?? []).map((item) => item.reason);
	}
	return [];
}

describe('parâmetros do algoritmo', () => {
	it('presets prontos não aceitam parâmetros próprios', () => {
		expect(resolveAndValidateAlgorithmParams('CONSERVATIVE').isCustomParams).toBe(false);
		expect(reasonsOf(() => resolveAndValidateAlgorithmParams('CONSERVATIVE', CUSTOM))).toEqual(['MUST_BE_NULL_FOR_PRESET']);
	});

	it('recusa preset desconhecido e parâmetros próprios mal formados', () => {
		expect(reasonsOf(() => resolveAndValidateAlgorithmParams('OUTRO'))).toEqual(['INVALID_PRESET_NAME']);
		expect(reasonsOf(() => resolveAndValidateAlgorithmParams('CUSTOM', { ndviForestMin: 'x' })).length).toBeGreaterThan(0);
	});

	it('aceita parâmetros próprios válidos', () => {
		expect(resolveAndValidateAlgorithmParams('CUSTOM', CUSTOM)).toEqual({ params: CUSTOM, isCustomParams: true });
	});

	it('recusa valores fora dos limites e regras entre parâmetros quebradas', () => {
		const outOfBounds = reasonsOf(() => resolveAndValidateAlgorithmParams('CUSTOM', { ...CUSTOM, ndviForestMin: 5 }));
		expect(outOfBounds).toContain('HARD_BOUND_EXCEEDED');

		const forestBelowCleared = reasonsOf(() => resolveAndValidateAlgorithmParams('CUSTOM', { ...CUSTOM, ndviForestMin: 0.5, ndviClearedMax: 0.5 }));
		expect(forestBelowCleared).toContain('INVARIANT_FOREST_ABOVE_CLEARED');

		const deltas = reasonsOf(() => resolveAndValidateAlgorithmParams('CUSTOM', { ...CUSTOM, deforestationDeltaMax: -0.1, degradationDeltaMax: -0.2 }));
		expect(deltas).toContain('INVARIANT_DEFORESTATION_DELTA_STRONGER_THAN_DEGRADATION');

		const regrowth = reasonsOf(() => resolveAndValidateAlgorithmParams('CUSTOM', { ...CUSTOM, regrowthStartMax: 0.5, regrowthEndMin: 0.5 }));
		expect(regrowth).toContain('INVARIANT_REGROWTH_END_ABOVE_START');
	});
});

describe('classificador NDVI', () => {
	// Um pixel de cada tipo: [red, nir]. NDVI = (nir - red) / (nir + red)
	const FOREST = [0.05, 0.5];
	const SOIL = [0.3, 0.35];
	// NDVI cerca de 0,55: ainda tem vegetação, mas bem menos que antes
	const THINNED = [0.1, 0.344];

	function scene(pixels: number[][], scl = 4) {
		return {
			red: Float32Array.from(pixels.map((pixel) => pixel[0]!)),
			nir: Float32Array.from(pixels.map((pixel) => pixel[1]!)),
			scl: Uint8Array.from(pixels.map(() => scl)),
		};
	}

	it('separa desmatamento, degradação, rebrota e área estável', () => {
		const t0 = scene([FOREST, SOIL, FOREST, FOREST]);
		const t1 = scene([SOIL, FOREST, FOREST, THINNED]);
		const result = classifyMultitemporalNdvi({ t0, t1, aoiMask: Uint8Array.from([1, 1, 1, 1]), algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD });

		expect([...result.classMap]).toEqual([PIXEL_CLASS.DEFORESTATION, PIXEL_CLASS.REGROWTH, PIXEL_CLASS.STABLE, PIXEL_CLASS.DEGRADATION]);
	});

	it('recusa buffers com tamanhos diferentes', () => {
		expect(() =>
			classifyMultitemporalNdvi({
				t0: scene([FOREST, FOREST]),
				t1: scene([FOREST]),
				aoiMask: Uint8Array.from([1, 1]),
				algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD,
			}),
		).toThrow(/Dimensões inconsistentes/);
	});

	it('toda a área coberta por nuvem conta 100% de obstrução', () => {
		const clouded = scene([FOREST, FOREST], 9);
		const result = classifyMultitemporalNdvi({ t0: clouded, t1: clouded, aoiMask: Uint8Array.from([1, 1]), algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD });

		expect(result.metrics.cloudObstructionPct).toBe(100);
	});

	it('máscara sem nenhum pixel da área dá obstrução de 100% sem dividir por zero', () => {
		const result = classifyMultitemporalNdvi({ t0: scene([FOREST]), t1: scene([FOREST]), aoiMask: Uint8Array.from([0]), algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD });

		expect(result.metrics.cloudObstructionPct).toBe(100);
	});
});

describe('verificações da borda HTTP', () => {
	const codeOf = (call: () => unknown) => {
		try {
			call();
		} catch (error) {
			return (error as DomainError).errorCode;
		}
		return null;
	};

	it('corpo precisa ser um objeto com os campos pedidos', () => {
		expect(codeOf(() => assertRequiredBodyFields(null, ['a']))).toBe('ERR_VALIDATION_FAILED');
		expect(codeOf(() => assertRequiredBodyFields([], ['a']))).toBe('ERR_VALIDATION_FAILED');
		expect(codeOf(() => assertRequiredBodyFields({ a: '  ' }, ['a']))).toBe('ERR_VALIDATION_FAILED');
		expect(assertRequiredBodyFields({ a: 1 }, ['a'])).toEqual({ a: 1 });
	});

	it('corpo não pode ser vazio', () => {
		expect(codeOf(() => assertBodyObject({}))).toBe('ERR_VALIDATION_FAILED');
		expect(codeOf(() => assertBodyObject(undefined))).toBe('ERR_VALIDATION_FAILED');
		expect(assertBodyObject({ a: 1 })).toEqual({ a: 1 });
	});

	it('parâmetros de rota precisam existir e ser texto', () => {
		expect(codeOf(() => assertRequiredParams(null, ['id']))).toBe('ERR_VALIDATION_FAILED');
		expect(codeOf(() => assertRequiredParams({ id: '' }, ['id']))).toBe('ERR_VALIDATION_FAILED');
		expect(codeOf(() => assertRequiredParams({ id: 3 }, ['id']))).toBe('ERR_VALIDATION_FAILED');
		expect(assertRequiredParams({ id: 'abc' }, ['id'])).toEqual({ id: 'abc' });
	});

	it('operador precisa existir e ter o perfil exigido', () => {
		const analyst = { id: '1', role: 'analyst' } as never;

		expect(codeOf(() => assertAuthorizedUser(null))).toBe('ERR_UNAUTHORIZED');
		expect(codeOf(() => assertAuthorizedUser(analyst, ['admin']))).toBe('ERR_FORBIDDEN_ROLE');
		expect(assertAuthorizedUser(analyst, ['analyst'])).toBe(analyst);
		expect(assertAuthorizedUser(analyst)).toBe(analyst);
		expect(assertAuthorizedUser(analyst, [])).toBe(analyst);
	});
});

describe('contexto do cliente', () => {
	it('lê IP, navegador e identificador de correlação da requisição', () => {
		const request = (userAgent: string | string[] | undefined) =>
			({ ip: '10.0.0.1', headers: { 'user-agent': userAgent }, correlationId: 'corr' }) as never;

		expect(extractClientContext(request('Firefox'))).toEqual({ ipAddress: '10.0.0.1', userAgent: 'Firefox', correlationId: 'corr' });
		expect(extractClientContext(request(['A', 'B'])).userAgent).toBe('A');
		expect(extractClientContext(request(undefined)).userAgent).toBeUndefined();
	});
});
