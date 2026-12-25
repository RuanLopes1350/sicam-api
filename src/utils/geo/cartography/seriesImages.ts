import sharp from 'sharp';
import type { FeatureClass } from '../../../config/db/schema/enums.js';
import { projectCoords } from '../projRegistry.js';

// Imagens avulsas (PNG) da série para incorporar em outros documentos: sem Chromium, só sharp.
// Todas as imagens de uma série compartilham a MESMA moldura (grade canônica da AOI) e o mesmo tamanho,
// então ficam alinhadas pixel a pixel (sobrepõem-se, alternam em GIF ou entram em camadas de editor).

export interface SceneFrame {
	// Extensão UTM da moldura = extensão do raster RGB da execução (grade canônica de 10 m)
	bboxUtm: [number, number, number, number];
	widthPx: number;
	heightPx: number;
	utmSrid: number;
	// Fator de ampliação sobre o raster nativo de 10 m (Lanczos); 1 = pixel nativo
	upscale: number;
	// Recorte (em pixels do raster nativo) aplicado antes da ampliação
	crop: { left: number; top: number; width: number; height: number };
}

export interface FeatureForImage {
	featureClass: FeatureClass;
	geomRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>;
}

const MAX_SIDE_PX = 4096;
// Lado maior mínimo sugerido para imagens exportadas: recortes pequenos (ex.: 45 px nativos) ganham ampliação suficiente para uso gráfico
export const EXPORT_MIN_LONG_SIDE_PX = 1600;

// Recorte (em pixels do raster) e moldura UTM da AOI com folga. Sem `focusBoundsUtm`, é o raster inteiro.
export function focusCrop(
	bboxUtm: [number, number, number, number],
	srcW: number,
	srcH: number,
	focusBoundsUtm: [number, number, number, number] | null,
	marginFraction = 0.25,
	minMarginM = 150,
): { crop: SceneFrame['crop']; bboxUtm: [number, number, number, number] } {
	const [e0, n0, e1, n1] = bboxUtm;
	const pxE = (e1 - e0) / srcW;
	const pxN = (n1 - n0) / srcH;

	let crop = { left: 0, top: 0, width: srcW, height: srcH };
	if (focusBoundsUtm) {
		const [fe0, fn0, fe1, fn1] = focusBoundsUtm;
		const margin = Math.max(minMarginM, marginFraction * Math.max(fe1 - fe0, fn1 - fn0));
		const left = Math.max(0, Math.floor((fe0 - margin - e0) / pxE));
		const right = Math.min(srcW, Math.ceil((fe1 + margin - e0) / pxE));
		const top = Math.max(0, Math.floor((n1 - (fn1 + margin)) / pxN));
		const bottom = Math.min(srcH, Math.ceil((n1 - (fn0 - margin)) / pxN));
		if (right - left >= 8 && bottom - top >= 8) crop = { left, top, width: right - left, height: bottom - top };
	}
	return {
		crop,
		bboxUtm: [e0 + crop.left * pxE, n1 - (crop.top + crop.height) * pxN, e0 + (crop.left + crop.width) * pxE, n1 - crop.top * pxN],
	};
}

// `focusBoundsUtm`: recorta na AOI + margem (alinhado ao pixel de 10 m); null = raster inteiro (contexto)
export async function buildSceneFrame(
	rgbPng: Buffer,
	bboxUtm: [number, number, number, number],
	utmSrid: number,
	upscale: number,
	focusBoundsUtm: [number, number, number, number] | null = null,
	marginFraction = 0.25,
	minMarginM = 150,
	minLongSidePx = 0,
): Promise<SceneFrame> {
	const meta = await sharp(rgbPng).metadata();
	// Todo PNG lido pelo sharp tem largura e altura
	const { crop, bboxUtm: cropBbox } = focusCrop(bboxUtm, meta.width!, meta.height!, focusBoundsUtm, marginFraction, minMarginM);
	// Limita o maior lado para não explodir memória
	const longSide = Math.max(crop.width, crop.height);
	const wanted = Math.max(upscale, upscale > 1 && minLongSidePx > 0 ? Math.ceil(minLongSidePx / longSide) : 1);
	const factor = Math.max(1, Math.min(wanted, Math.floor(MAX_SIDE_PX / longSide)));
	return { bboxUtm: cropBbox, widthPx: crop.width * factor, heightPx: crop.height * factor, utmSrid, upscale: factor, crop };
}

// Cena limpa: só o satélite, ampliado com Lanczos sobre o raster nativo (nenhum dado inventado)
export async function renderCleanScenePng(rgbPng: Buffer, frame: SceneFrame): Promise<Buffer> {
	return sharp(rgbPng)
		.extract(frame.crop)
		.flatten({ background: { r: 241, g: 245, b: 249 } })
		.resize(frame.widthPx, frame.heightPx, { kernel: 'lanczos3' })
		.png({ compressionLevel: 6 })
		.toBuffer();
}

function utmToPx(e: number, n: number, frame: SceneFrame): [number, number] {
	const [e0, n0, e1, n1] = frame.bboxUtm;
	return [((e - e0) / (e1 - e0)) * frame.widthPx, ((n1 - n) / (n1 - n0)) * frame.heightPx];
}

function ringsToPath(
	rings4674: ReadonlyArray<ReadonlyArray<[number, number]>>,
	frame: SceneFrame,
): string {
	const utmCrs = `EPSG:${frame.utmSrid}`;
	const parts: string[] = [];
	for (const ring of rings4674) {
		if (ring.length < 3) continue;
		const cmds = ring.map(([lon, lat], i) => {
			const [e, n] = projectCoords('EPSG:4674', utmCrs, lon, lat);
			const [x, y] = utmToPx(e, n, frame);
			return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
		});
		parts.push(`${cmds.join(' ')} Z`);
	}
	return parts.join(' ');
}

const FEATURE_COLORS: Record<FeatureClass, string> = {
	deforestation: '#FF1744',
	degradation: '#FF9100',
	regrowth: '#00E676',
};

function svgWrap(frame: SceneFrame, inner: string): Buffer {
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${frame.widthPx}" height="${frame.heightPx}" viewBox="0 0 ${frame.widthPx} ${frame.heightPx}">${inner}</svg>`,
	);
}

// A espessura acompanha o tamanho da imagem. Se acompanhasse a ampliação da grade, um lote pequeno (muito ampliado)
// ficaria coberto pela própria borda.
function lineWidth(frame: SceneFrame, share: number): string {
	return Math.max(1.5, Math.max(frame.widthPx, frame.heightPx) * share).toFixed(1);
}

function aoiMaskSvg(aoiRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>, frame: SceneFrame): Buffer {
	const path = ringsToPath(aoiRings4674, frame);
	const stroke = lineWidth(frame, 0.004);
	return svgWrap(
		frame,
		`<path fill-rule="evenodd" fill="rgba(0,0,0,0.50)" d="M0 0 H${frame.widthPx} V${frame.heightPx} H0 Z ${path}" />` +
			`<path d="${path}" fill="none" stroke="#FFD400" stroke-width="${stroke}" stroke-linejoin="round" />`,
	);
}

// Só o contorno: o preenchimento escondia o chão que a pessoa precisa conferir. O traço escuro por baixo dá contraste.
function featuresSvg(features: readonly FeatureForImage[], frame: SceneFrame): Buffer {
	const stroke = Number(lineWidth(frame, 0.0025));
	const body = features
		.map((f) => {
			const d = ringsToPath(f.geomRings4674, frame);
			if (!d) return '';
			const line = (color: string, width: number, opacity: number) =>
				`<path d="${d}" fill="none" stroke="${color}" stroke-width="${width.toFixed(1)}" stroke-opacity="${opacity}" stroke-linejoin="round" />`;
			return line('#000000', stroke * 2, 0.65) + line(FEATURE_COLORS[f.featureClass], stroke, 1);
		})
		.join('');
	return svgWrap(frame, body);
}

async function overlay(base: Buffer, svg: Buffer, compressionLevel = 6): Promise<Buffer> {
	return sharp(base).composite([{ input: svg }]).png({ compressionLevel }).toBuffer();
}

// Cena com a máscara da AOI: fora do polígono escurecido, perímetro em amarelo (onde foi marcado)
export async function renderAoiMaskScenePng(
	cleanPng: Buffer,
	aoiRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>,
	frame: SceneFrame,
	// Quem converte o resultado em JPEG usa 1: comprimir mais o PNG só gasta tempo
	compressionLevel?: number,
): Promise<Buffer> {
	return overlay(cleanPng, aoiMaskSvg(aoiRings4674, frame), compressionLevel);
}

// Marcações do NDVI (desmatamento/degradação/rebrota) sobre a cena, com o perímetro da AOI
export async function renderNdviMarkingsScenePng(
	cleanImage: Buffer,
	aoiRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>,
	features: readonly FeatureForImage[],
	frame: SceneFrame,
): Promise<Buffer> {
	const stroke = lineWidth(frame, 0.004);
	const aoiOutline = svgWrap(
		frame,
		`<path d="${ringsToPath(aoiRings4674, frame)}" fill="none" stroke="#FFD400" stroke-width="${stroke}" stroke-linejoin="round" />`,
	);
	return sharp(cleanImage)
		.composite([{ input: featuresSvg(features, frame) }, { input: aoiOutline }])
		.png({ compressionLevel: 6 })
		.toBuffer();
}

// Só as marcações, em PNG transparente (mesma moldura da cena limpa) para compor em editor/documento
export async function renderNdviMarkingsTransparentPng(
	features: readonly FeatureForImage[],
	frame: SceneFrame,
): Promise<Buffer> {
	return sharp({
		create: { width: frame.widthPx, height: frame.heightPx, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
	})
		.composite([{ input: featuresSvg(features, frame) }])
		.png({ compressionLevel: 6 })
		.toBuffer();
}

// World file (.pgw): permite abrir o PNG georreferenciado em QGIS/ArcGIS (CRS = SIRGAS 2000 UTM da AOI)
export function buildWorldFile(frame: SceneFrame): string {
	const [e0, , , n1] = frame.bboxUtm;
	const px = (frame.bboxUtm[2] - e0) / frame.widthPx;
	const py = (n1 - frame.bboxUtm[1]) / frame.heightPx;
	return [px, 0, 0, -py, e0 + px / 2, n1 - py / 2].map((v) => v.toFixed(8)).join('\n') + '\n';
}
