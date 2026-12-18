import { describe, expect, it } from 'vitest';
import type { SeriesAnchorSummary } from '../src/config/db/schema/series.js';
import { anchorFailureNote, historicalAnchorNote, legalAnchorNote } from '../src/service/anchorNotes.js';

const anchor = {
	year: 2008,
	sensor: 'landsat-5',
	acquiredAt: '2008-07-18',
	daysFromCutoff: -4,
	forestCoverPct: 80,
	clearedNowHa: 10,
	consolidatedHa: 4,
	afterCutoffHa: 6,
	ambiguousHa: 0,
	undeterminedHa: 0,
	paired: true,
} as SeriesAnchorSummary;

describe('frases das âncoras no plano da série', () => {
	it('descreve a comparação legal pareada, sem citar áreas zeradas', () => {
		const note = legalAnchorNote(anchor);

		expect(note).toContain('4 dia(s) antes de 22/07');
		expect(note).toContain('Landsat × Landsat');
		expect(note).not.toContain('ambíguos');
		expect(note).not.toContain('indeterminados');
	});

	it('avisa quando não há pareamento e quando sobram áreas ambíguas ou sem observação', () => {
		const note = legalAnchorNote({ ...anchor, daysFromCutoff: 3, paired: false, ambiguousHa: 1, undeterminedHa: 2 });

		expect(note).toContain('3 dia(s) depois');
		expect(note).toContain('viés de sensor');
		expect(note).toContain('1 ha ambíguos');
		expect(note).toContain('2 ha indeterminados');
	});

	it('resume a referência histórica e a falha, limitando o tamanho', () => {
		expect(historicalAnchorNote({ ...anchor, year: 1998 })).toContain('Referência histórica 1998');
		expect(anchorFailureNote(2008, true, new Error('sem cena'))).toBe('Âncora 2008 indisponível: sem cena');
		expect(anchorFailureNote(1998, false, 'x')).toBe('Referência histórica 1998 indisponível: erro desconhecido');
		expect(anchorFailureNote(1998, false, new Error('y'.repeat(500)))).toHaveLength(300);
	});
});
