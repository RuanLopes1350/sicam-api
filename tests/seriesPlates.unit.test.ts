import type { AutomaticAreas } from '../src/utils/geo/cartography/areaStatements.js';
import { describe, expect, it } from 'vitest';
import { computeLockedCartographicFrame } from '../src/utils/geo/cartography/scaleAndLayout.js';
import {
	buildAccessSheet,
	buildComparisonSheet,
	buildMainSheet,
	buildSummarySheet,
	buildTemporalSheets,
	buildYearSheet,
	type SheetCommon,
	type SummaryData,
	wrapSheetsHtml,
} from '../src/utils/geo/cartography/seriesPlates.js';

// Todos os dados são fictícios
const vertex = (index: number) => ({ lon: -60.12 + index / 1000, lat: -12.7, e: 812700 + index, n: 8593600 + index });

function makeCommon(overrides: Partial<SheetCommon> = {}): SheetCommon {
	return {
		protocolCode: 'CI-2026-000000',
		seriesNumber: 1,
		title: 'Caso <fictício>',
		municipality: 'Vilhena',
		uf: 'RO',
		utmSrid: 31980,
		aoiAreaHa: 100,
		aoiCenterLonLat: [-60.12, -12.7],
		frame: computeLockedCartographicFrame([812600, 8593400, 813000, 8593800], 'A4'),
		insetSvg: '<svg id="inset"></svg>',
		aoiVertices: [vertex(0), vertex(1), vertex(2)],
		damage: null,
		referencePoint: null,
		imageryLine: 'Sentinel-2 L2A',
		responsible: { name: null, document: null, municipality: null },
		issuerLine: 'Emissor (ANA-1)',
		emittedAtLabel: '2026-12-17 12:00 UTC',
		fingerprintShort: '#000000000000',
		...overrides,
	};
}

const damage = {
	areaHa: 12,
	centroidLonLat: [-60.12, -12.7] as [number, number],
	vertices: Array.from({ length: 9 }, (_, i) => ({ ...vertex(i), label: `D-V${i + 1}` })),
};

const yearData = { year: 2024, sensor: 'Sentinel-2', acquiredAt: '2024-07-01', cloudPct: 3.2, forestCoverPct: 80, role: 'Referência' };
const comparisonData = {
	fromYear: 2023, toYear: 2024, fromDate: '2023-07-01', toDate: '2024-07-01',
	deforestationHa: 1.5, degradationHa: null, regrowthHa: 0.5, cloudMaskedHa: null, featureClasses: ['regrowth'] as const,
};
const automaticAreas: AutomaticAreas = { referenceDate: '01/07/2024', clearedNow: null, suppression: null, anchor: null, history: null };

describe('folhas por ano e de comparação', () => {
	it('sem dano nem responsável: AOI, campos em branco para preencher e texto escapado', () => {
		const html = buildYearSheet(makeCommon(), yearData, '<svg id="panel"></svg>');

		expect(html).toContain('Caso &lt;fictício&gt;');
		expect(html).toContain('Vértices da AOI');
		expect(html).toContain('Centro da AOI');
		expect(html).toContain('Perímetro da AOI');
		expect(html).toContain('Papel na série');
		expect(html).toContain('border-bottom');
		expect(html).not.toContain('Dano ambiental');
	});

	it('sem papel, nuvem ou mata, mostra traço; sem município e UF também', () => {
		const html = buildYearSheet(
			makeCommon({ municipality: null, uf: null }),
			{ ...yearData, cloudPct: null, forestCoverPct: null, role: null },
			'',
		);

		expect(html).not.toContain('Papel na série');
		expect(html).toContain('- / -');
		expect(html).toContain('<td>Nuvem na AOI (cena do cálculo)</td><td>-</td>');
		expect(html).toContain('<td>Mata na AOI (NDVI)</td><td>-</td>');
	});

	it('com dano, ponto de referência e responsável: mostra o dano, o lote tracejado e os dados preenchidos', () => {
		const common = makeCommon({
			damage,
			referencePoint: [-60.12, -12.7],
			responsible: { name: 'Fulano de Teste', document: '000.000.000-00', municipality: 'Vilhena' },
		});

		const html = buildYearSheet(common, yearData, '');

		expect(html).toContain('Vértices do dano ambiental');
		expect(html).toContain('Centroide do dano');
		expect(html).toContain('+ 3 vértices (lista completa no anexo).');
		expect(html).toContain('Fulano de Teste');
		expect(html).not.toContain('border-bottom:.2mm');
	});

	it('sem nenhum vértice, a caixa de vértices some', () => {
		const html = buildYearSheet(makeCommon({ aoiVertices: [] }), yearData, '');

		expect(html).not.toContain('Vértices da AOI');
	});

	it('marca da instituição aparece no cabeçalho quando informada', () => {
		const html = buildYearSheet(makeCommon({ brand: { name: 'Batalhão Teste', subtitle: 'Fictício', logoDataUri: null } }), yearData, '');

		expect(html).toContain('Batalhão Teste');
	});

	it('comparação lista só as classes usadas (mais desmatamento sempre) e usa traço quando falta área', () => {
		const html = buildComparisonSheet(makeCommon(), comparisonData, '');

		expect(html).toContain('Desmatamento');
		expect(html).toContain('Rebrota');
		expect(html).not.toContain('>Degradação</span>');
		expect(html).toContain('<td>Degradação</td><td>-</td>');
		expect(html).toContain('2023 → 2024');
	});
});

describe('folha de resumo', () => {
	const summary: SummaryData = {
		status: 'ready', strategy: 'anual', referenceYear: 2024, presetName: 'padrão', engineVersion: 'v1', planNotes: [], planOutcomeLabel: 'Desmate localizado',
		epochs: [
			{ year: 2024, role: 'referência', acquiredAt: '2024-07-01', sensor: 'S2', forestCoverPct: 80, inClearedPct: 10 },
			{ year: 2022, role: 'apoio', acquiredAt: '2022-07-01', sensor: 'S2', forestCoverPct: 90.4, inClearedPct: null },
			{ year: 2020, role: 'apoio', acquiredAt: '2020-07-01', sensor: 'S2', forestCoverPct: null, inClearedPct: null },
		],
		comparisons: [{ label: '2022 → 2024', deforestationHa: 2, degradationHa: null, regrowthHa: null }],
		anchor: null,
		automaticAreas,
	};

	it('lista os avisos sobre as imagens de 2 m (com texto escapado) só quando existem', () => {
		const withNotes = buildSummarySheet(makeCommon(), { ...summary, imageNotes: ['2023: sem imagem <limpa>'] });

		expect(withNotes).toContain('<h4>Imagens de 2 m</h4>');
		expect(withNotes).toContain('2023: sem imagem &lt;limpa&gt;');
		expect(buildSummarySheet(makeCommon(), summary)).not.toContain('Imagens de 2 m');
		expect(buildSummarySheet(makeCommon(), { ...summary, imageNotes: [] })).not.toContain('Imagens de 2 m');
	});

	it('monta as tabelas, o gráfico de mata e deixa de fora o que não há (âncora, observações, dano)', () => {
		const html = buildSummarySheet(makeCommon(), summary);

		expect(html).toContain('Cobertura de mata por ano (NDVI)');
		expect(html).toContain('<svg xmlns');
		expect(html).toContain('2022 → 2024');
		expect(html).not.toContain('Âncora legal');
		expect(html).not.toContain('Observações do plano');
	});

	it('mostra âncora (pareada ou não), observações e destaque do dano', () => {
		const withAnchor = (paired: boolean) =>
			buildSummarySheet(makeCommon({ damage }), {
				...summary,
				planNotes: ['Nota <1>'],
				anchor: { year: 2008, sensor: 'Landsat 5', acquiredAt: '2008-07-18', paired, ambiguousHa: 1.2 },
			});

		expect(withAnchor(true)).toContain('Comparação Landsat × Landsat.');
		expect(withAnchor(false)).toContain('Sem Landsat de controle');
		expect(withAnchor(true)).toContain('Nota &lt;1&gt;');
		expect(withAnchor(true)).toContain('Dano ambiental');
	});

	it('sem município e UF mostra traço na linha da série', () => {
		const html = buildSummarySheet(makeCommon({ municipality: null, uf: null }), summary);

		expect(html).toContain('<td>Município / UF</td><td>- / -</td>');
	});

	it('sem nenhuma época com mata, o gráfico fica vazio', () => {
		const html = buildSummarySheet(makeCommon(), { ...summary, epochs: [{ ...summary.epochs[2]! }], comparisons: [] });

		expect(html).not.toContain('<svg xmlns');
	});
});

describe('quadro temporal', () => {
	const panels = (count: number) => Array.from({ length: count }, (_, i) => ({ svg: `<svg id="p${i}"></svg>` }));

	it('cabe tudo numa folha quando são poucos quadros', () => {
		const sheets = buildTemporalSheets(makeCommon(), panels(5), 1.4);

		expect(sheets).toHaveLength(1);
		expect(sheets[0]).toContain('Análise temporal das imagens de satélite');
		expect(sheets[0]).not.toContain('1/');
	});

	it('um quadro só usa uma linha; muitos quadros viram várias folhas numeradas', () => {
		expect(buildTemporalSheets(makeCommon(), panels(2), 1.4)[0]).toContain('grid-template-rows:repeat(1,1fr)');

		const many = buildTemporalSheets(makeCommon({ municipality: null, uf: null }), panels(30), 0.7);
		expect(many.length).toBeGreaterThan(1);
		expect(many[0]).toContain(`1/${many.length}`);
	});
});

describe('carta principal e croqui de acesso', () => {
	const main = (common: SheetCommon) =>
		buildMainSheet(common, {
			mapSvg: '<svg id="map"></svg>', sketchSvg: '<svg id="sketch"></svg>', roadsAvailable: true,
			referenceLabel: 'Imagem de referência', outcomeLabel: 'Resultado <ok>', automaticAreas,
		});

	it('sem dano: legenda da AOI e ponto de referência no centro', () => {
		const html = main(makeCommon({ uf: null }));

		expect(html).toContain('Área de análise (AOI): ');
		expect(html).toContain('Ponto de referência (centro da AOI)');
		expect(html).toContain('Resultado &lt;ok&gt;');
		expect(html).not.toContain('Município de Vilhena / ');
		expect(main(makeCommon({ municipality: null }))).toContain('Município de -');
	});

	it('com dano e ponto de referência informado: legenda do dano e do lote', () => {
		const html = main(makeCommon({ damage, referencePoint: [-60.12, -12.7] }));

		expect(html).toContain('Dano ambiental de ');
		expect(html).not.toContain('Ponto de referência (centro da AOI)');
	});

	it('a legenda só cita o contorno do desmatamento detectado quando o mapa o desenha', () => {
		const withOutline = (shown: boolean | undefined) =>
			buildMainSheet(makeCommon({ damage }), {
				mapSvg: '<svg id="map"></svg>', sketchSvg: '<svg id="sketch"></svg>', roadsAvailable: true,
				referenceLabel: 'ref', outcomeLabel: 'ok', automaticAreas, detectedOutlineShown: shown,
			});

		expect(withOutline(true)).toContain('Desmatamento detectado (indicativo)');
		expect(withOutline(true)).toContain('Dano ambiental de ');
		expect(withOutline(false)).not.toContain('Desmatamento detectado (indicativo)');
		expect(withOutline(undefined)).not.toContain('Desmatamento detectado (indicativo)');
	});

	describe('destaque da área: dano delimitado ou desmatamento detectado', () => {
		const detected = { ...automaticAreas, suppression: { fromDate: '31/07/2022', toDate: '21/07/2023', areaHa: 0.6012 } };
		const mainWith = (common: SheetCommon, areas: AutomaticAreas) =>
			buildMainSheet(common, {
				mapSvg: '<svg id="map"></svg>', sketchSvg: '<svg id="sketch"></svg>', roadsAvailable: true,
				referenceLabel: 'Imagem de referência', outcomeLabel: 'Resultado', automaticAreas: areas,
			});

		it('sem dano delimitado, destaca o desmatamento detectado, com período e aviso de revisão', () => {
			const html = mainWith(makeCommon(), detected);

			expect(html).toContain('Desmatamento detectado (indicativo)');
			expect(html).toContain('0,6012 ha');
			expect(html).toContain('Floresta suprimida entre 31/07/2022 a 21/07/2023.');
			expect(html).toContain('confirmar na revisão do analista');
			expect(html).not.toContain('Área do dano ambiental');
		});

		it('com dano delimitado, o destaque é só o do dano (as áreas nunca se misturam)', () => {
			const html = mainWith(makeCommon({ damage }), detected);

			expect(html).toContain('Área do dano ambiental');
			expect(html).not.toContain('Desmatamento detectado (indicativo)');
		});

		it('sem dano e sem desmatamento detectado, não há destaque nenhum', () => {
			const html = mainWith(makeCommon(), automaticAreas);

			expect(html).not.toContain('Desmatamento detectado (indicativo)');
			expect(html).not.toContain('Área do dano ambiental');
		});

		it('o resumo da série segue a mesma regra', () => {
			const summary = {
				status: 'ready_for_review', strategy: 'Voltar até achar mata', referenceYear: 2024, presetName: 'TECHNICAL_STANDARD',
				engineVersion: '1.0.0', planNotes: [], planOutcomeLabel: 'ok', epochs: [], comparisons: [], anchor: null,
			};

			expect(buildSummarySheet(makeCommon(), { ...summary, automaticAreas: detected })).toContain('Desmatamento detectado (indicativo)');
			expect(buildSummarySheet(makeCommon({ damage }), { ...summary, automaticAreas: detected })).not.toContain('Desmatamento detectado (indicativo)');
		});
	});

	it('croqui indica se a base viária estava disponível e monta o subtítulo sem município', () => {
		const available = buildAccessSheet(makeCommon(), '<svg></svg>', true);
		const missing = buildAccessSheet(makeCommon({ municipality: null, uf: null }), '<svg></svg>', false);

		expect(available).toContain('Base viária do OpenStreetMap, obtida');
		expect(available).toContain('Vilhena / RO');
		expect(missing).toContain('Base viária indisponível');
	});
});

describe('documento HTML', () => {
	it('junta as folhas dentro de um documento completo', () => {
		const html = wrapSheetsHtml(['<section>a</section>', '<section>b</section>']);

		expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
		expect(html).toContain('<section>a</section>\n<section>b</section>');
	});
});
