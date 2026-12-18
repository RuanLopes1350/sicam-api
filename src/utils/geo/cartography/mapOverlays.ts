// Estradas e limite municipal desenhados por cima da imagem do mapa principal, como nas cartas de campo.
import type { OsmRoad, RoadClass } from '../osmRoadsClient.js';

export type MapLine = Array<[number, number]>;

// Converte [longitude, latitude] para [x, y] em pixels da imagem
export type ToPixel = (lon: number, lat: number) => [number, number];

export const ROAD_COLOR = '#FDBA74';
export const BOUNDARY_COLOR = '#FFFFFF';

// Vias principais saem mais grossas; a largura é proporcional ao tamanho da fonte do painel
const ROAD_WIDTH: Record<RoadClass, number> = { major: 0.2, secondary: 0.15, local: 0.1, track: 0.07 };

function linePath(line: MapLine, toPixel: ToPixel): string {
	const commands = line.map(([lon, lat], index) => {
		const [x, y] = toPixel(lon, lat);
		const command = index === 0 ? 'M' : 'L';
		return `${command}${x.toFixed(1)} ${y.toFixed(1)}`;
	});
	return commands.join(' ');
}

export function renderRoadsSvg(roads: readonly OsmRoad[], toPixel: ToPixel, fontSize: number): string {
	return roads
		.map((road) => {
			const width = (fontSize * ROAD_WIDTH[road.cls]).toFixed(1);
			return `<path data-role="road" d="${linePath(road.coords, toPixel)}" fill="none" stroke="${ROAD_COLOR}" stroke-width="${width}" stroke-linecap="round"/>`;
		})
		.join('');
}

export function renderBoundariesSvg(boundaries: readonly MapLine[], toPixel: ToPixel, fontSize: number): string {
	const width = (fontSize * 0.18).toFixed(1);
	const dash = `${(fontSize * 0.9).toFixed(1)} ${(fontSize * 0.3).toFixed(1)} ${(fontSize * 0.2).toFixed(1)} ${(fontSize * 0.3).toFixed(1)}`;

	return boundaries
		.map((line) => `<path data-role="boundary" d="${linePath(line, toPixel)}" fill="none" stroke="${BOUNDARY_COLOR}" stroke-width="${width}" stroke-dasharray="${dash}"/>`)
		.join('');
}
