import { describe, expect, it } from 'vitest';
import { pickTemporalYears } from '../src/utils/geo/cartography/temporalDates.js';

const years = [2008, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024];

describe('anos do quadro temporal', () => {
	it('mantém todos quando cabem no quadro', () => {
		expect(pickTemporalYears([2024, 2023, 2023], [2023])).toEqual([2023, 2024]);
	});

	it('garante os anos importantes e completa com 6 datas espalhadas', () => {
		const picked = pickTemporalYears(years, [2024, 2008, 2022, 2021]);

		expect(picked).toHaveLength(6);
		expect(picked).toEqual(expect.arrayContaining([2008, 2021, 2022, 2024]));
		expect(picked).toEqual([...picked].sort((a, b) => a - b));
		expect(picked).toContain(2016);
	});

	it('sem ano importante válido, parte do mais recente', () => {
		const picked = pickTemporalYears(years, [null, undefined, 1990]);

		expect(picked).toHaveLength(6);
		expect(picked).toContain(2024);
		expect(picked).toContain(2008);
	});

	it('respeita a ordem de importância quando há mais anos obrigatórios que vagas', () => {
		expect(pickTemporalYears(years, [2024, 2008, 2022], 2)).toEqual([2008, 2024]);
	});
});
