import { describe, expect, it } from 'vitest';
import { rankAnchorScenes } from '../src/service/anchorService.js';
import {
	classifyAgainstAnchor,
	daysFromCutoff,
	pixelsToHa,
} from '../src/utils/geo/core/anchorClassification.js';
import { isLandsatQaClean, landsatReflectance } from '../src/utils/geo/core/landsatForest.js';
import type { LandsatScene } from '../src/utils/geo/landsatClient.js';

const scene = (id: string, date: string, cloud: number): LandsatScene => ({
	id,
	platform: 'landsat-5',
	acquiredAt: `${date}T14:00:00Z`,
	sceneCloudPct: cloud,
	epsg: 32621,
	redHref: 'r',
	nirHref: 'n',
	qaHref: 'q',
});

describe('âncora legal (Landsat 2008)', () => {
	it('separa a área hoje sem mata em consolidada, posterior ao marco e indeterminada', () => {
		// referência: 1 = sem mata hoje, 2 = mata, 0 = fora/inválido
		const ref = Uint8Array.from([1, 1, 1, 1, 2, 0]);
		// âncora 2008:   sem mata, mata, inválido, sem mata, mata, mata
		const anc = Uint8Array.from([1, 2, 0, 1, 2, 2]);
		expect(classifyAgainstAnchor(ref, anc)).toEqual({
			clearedNowPx: 4,
			consolidatedPx: 2,
			afterCutoffPx: 1,
			ambiguousPx: 0,
			undeterminedPx: 1,
		});
		expect(pixelsToHa(10_000, 10)).toBe(100);
	});

	it('com Landsat de controle (pareado), só confirma onde o Landsat de hoje também vê sem mata', () => {
		const ref = Uint8Array.from([1, 1, 1, 1, 1, 2]);
		const anc = Uint8Array.from([1, 2, 1, 2, 0, 1]);
		//                    controle:  sem, sem, mata, mata, sem, qualquer
		const ctl = Uint8Array.from([1, 1, 2, 2, 1, 1]);
		expect(classifyAgainstAnchor(ref, anc, ctl)).toEqual({
			clearedNowPx: 5,
			consolidatedPx: 1, // âncora sem mata + controle sem mata
			afterCutoffPx: 1, // âncora com mata + controle sem mata
			ambiguousPx: 2, // controle vê mata onde o Sentinel vê sem mata
			undeterminedPx: 1, // âncora inválida
		});
	});

	it('calcula a distância em dias até 22/07', () => {
		expect(daysFromCutoff('2008-07-23T14:00:00Z', 2008)).toBe(1);
		expect(daysFromCutoff('2008-07-15T14:00:00Z', 2008)).toBe(-7);
	});

	it('ordena cenas pela proximidade do marco e descarta as muito nubladas', () => {
		const ranked = rankAnchorScenes(
			[scene('a', '2008-09-09', 0), scene('b', '2008-07-23', 3), scene('c', '2008-07-07', 19), scene('d', '2008-07-15', 90)],
			2008,
		);
		expect(ranked.map((s) => s.id)).toEqual(['b', 'c', 'a']);
	});

	it('decodifica QA_PIXEL (nuvem, sombra, cirrus, neve e fill invalidam) e reflectância C2', () => {
		expect(isLandsatQaClean(5440)).toBe(true); // clear + sem flags de nuvem
		expect(isLandsatQaClean(0)).toBe(false);
		expect(isLandsatQaClean(1)).toBe(false); // fill
		expect(isLandsatQaClean(0b1000 | 0b1000000)).toBe(false); // nuvem
		expect(isLandsatQaClean(0b10000 | 0b1000000)).toBe(false); // sombra
		expect(landsatReflectance(0)).toBeNaN();
		expect(landsatReflectance(14000)).toBeCloseTo(0.185, 3);
	});
});
