import { describe, expect, it } from 'vitest';
import { renderBoundariesSvg, renderRoadsSvg } from '../src/utils/geo/cartography/mapOverlays.js';
import { renderTemporalPanelSvg } from '../src/utils/geo/cartography/seriesTemporalPanel.js';

const toPixel = (lon: number, lat: number): [number, number] => [lon * 10, lat * 10];

describe('estradas e limite municipal no mapa principal', () => {
	it('desenha a via mais importante com traço mais grosso', () => {
		const coords: Array<[number, number]> = [
			[1, 2],
			[3, 4],
		];
		const svg = renderRoadsSvg(
			[
				{ cls: 'major', ref: null, name: null, coords },
				{ cls: 'track', ref: null, name: null, coords },
			],
			toPixel,
			100,
		);

		expect(svg).toContain('d="M10.0 20.0 L30.0 40.0"');
		expect(svg).toContain('stroke-width="20.0"');
		expect(svg).toContain('stroke-width="7.0"');
	});

	it('desenha o limite municipal tracejado e nada quando não há linhas', () => {
		expect(renderBoundariesSvg([[[0, 0], [1, 1]]], toPixel, 10)).toContain('stroke-dasharray');
		expect(renderBoundariesSvg([], toPixel, 10)).toBe('');
		expect(renderRoadsSvg([], toPixel, 10)).toBe('');
	});

	it('o painel só leva as camadas quando elas são informadas', () => {
		const panel = {
			jpegDataUri: 'data:image/jpeg;base64,AA==',
			widthPx: 400,
			heightPx: 400,
			bboxUtm: [812_000, 8_593_000, 813_000, 8_594_000] as [number, number, number, number],
			utmSrid: 31980,
			aoiRings4674: [],
			label: 'Sentinel-2',
			nameForClip: 'main',
		};
		const line: Array<[number, number]> = [
			[-60.13, -12.71],
			[-60.12, -12.7],
		];

		expect(renderTemporalPanelSvg(panel)).not.toContain('data-role="road"');
		const svg = renderTemporalPanelSvg({
			...panel,
			roads: [{ cls: 'local', ref: null, name: null, coords: line }],
			boundaries: [line],
		});
		expect(svg).toContain('data-role="road"');
		expect(svg).toContain('data-role="boundary"');
	});
});
