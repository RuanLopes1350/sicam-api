// Fusão de bandas do CBERS-4A WPM: a banda pancromática (2 m, preto e branco) dá o detalhe e as bandas
// coloridas (8 m) dão a cor. O resultado é uma imagem colorida de 2 m, como a coleção fusionada do INPE.
// Método: injeção aditiva de detalhe com ajuste de contraste. A diferença entre a pancromática e a intensidade
// das cores (o detalhe que as cores de 8 m não têm) é somada a cada cor, então os contornos vêm da
// pancromática e os tons vêm das bandas coloridas. A soma não perde detalhe onde a cor já está clara, ao
// contrário da multiplicação (Brovey), que deixava a mata borrada e verde demais nos testes com cenas reais.

// Cinza claro para o que a cena não cobre
export const NO_DATA_RGB = [241, 245, 249] as const;

// Limites de contraste: os 2% mais escuros e os 0,2% mais claros ficam fora do ajuste. O topo alto evita
// que a mata (verde mais claro que as outras bandas) estoure e perca o detalhe.
const LOW_PERCENTILE = 0.02;
const HIGH_PERCENTILE = 0.998;

// Imagem de 8 bits já ajustada (coleção fusionada do INPE): nuvem é branca e quase sem cor
const CLOUD_MIN_BRIGHTNESS = 190;
const CLOUD_MAX_SPREAD = 40;
// Números digitais de 10 bits (coleção L4). Medido em cenas reais de Rondônia: mata e solo ficam abaixo de 300
// (99% dos pixels de uma cena limpa), nuvem passa de 900. A dispersão é a diferença entre a maior e a menor banda
// dividida pela média.
const CLOUD_MIN_DN = 450;
const CLOUD_MAX_DN_SPREAD = 0.2;

export interface FusionInput {
	width: number;
	height: number;
	// Todas as grades têm width x height valores, já na grade da pancromática. Zero significa "sem dado".
	pan: ArrayLike<number>;
	red: ArrayLike<number>;
	green: ArrayLike<number>;
	blue: ArrayLike<number>;
}

export interface FusionResult {
	// RGB de 8 bits, três valores por pixel
	rgb: Buffer;
	validPixels: number;
}

// Valor no percentual dado (0 a 1) entre os valores positivos; 0 quando não há nenhum
export function percentileOfPositive(values: ArrayLike<number>, fraction: number): number {
	const positive: number[] = [];
	for (let i = 0; i < values.length; i++) {
		if (values[i]! > 0) {
			positive.push(values[i]!);
		}
	}
	if (positive.length === 0) {
		return 0;
	}
	positive.sort((a, b) => a - b);
	return positive[Math.min(positive.length - 1, Math.floor(fraction * (positive.length - 1)))]!;
}

interface Stretch {
	low: number;
	span: number;
}

function stretchOf(values: ArrayLike<number>): Stretch {
	const low = percentileOfPositive(values, LOW_PERCENTILE);
	const high = percentileOfPositive(values, HIGH_PERCENTILE);
	return { low, span: Math.max(1, high - low) };
}

function normalize(value: number, stretch: Stretch): number {
	return Math.min(1, Math.max(0, (value - stretch.low) / stretch.span));
}

function toByte(unit: number): number {
	return Math.max(0, Math.min(255, Math.round(unit * 255)));
}

// Menor variação, em níveis de 0 a 255, que a cor mais apagada precisa ter para o contraste valer. Medido em recortes
// reais do INPE: uma cena inútil tinha 6 níveis, e a pior que ainda mostrava o lote tinha 15
const MIN_COLOR_SPAN = 10;

function isNoData(rgb: Buffer, start: number): boolean {
	return rgb[start] === NO_DATA_RGB[0] && rgb[start + 1] === NO_DATA_RGB[1] && rgb[start + 2] === NO_DATA_RGB[2];
}

// Mesmo ajuste de `stretchOf`, para uma cor de 8 bits: contar quantos pixels há de cada valor (0 a 255) acha os
// percentuais sem ordenar milhões de pixels
function byteStretch(rgb: Buffer, channel: number): Stretch {
	const counts = new Array<number>(256).fill(0);
	let total = 0;
	for (let start = 0; start < rgb.length; start += 3) {
		const value = rgb[start + channel]!;
		if (value > 0 && !isNoData(rgb, start)) {
			counts[value]!++;
			total++;
		}
	}
	const valueAt = (fraction: number) => {
		const position = Math.floor(fraction * (total - 1));
		let seen = 0;
		return counts.findIndex((count) => (seen += count) > position);
	};
	const low = valueAt(LOW_PERCENTILE);
	return { low, span: Math.max(1, valueAt(HIGH_PERCENTILE) - low) };
}

// A imagem pronta do INPE usa só um pedaço da escala de 0 a 255 e sai lavada. Estica cada cor como na fusão feita aqui,
// alterando a própria imagem. Devolve false, sem mexer, quando há tão pouca variação que o resultado seriam cores falsas.
export function stretchContrast(rgb: Buffer): boolean {
	const stretches = [0, 1, 2].map((channel) => byteStretch(rgb, channel));
	if (stretches.some((stretch) => stretch.span < MIN_COLOR_SPAN)) {
		return false;
	}
	for (let start = 0; start < rgb.length; start += 3) {
		if (isNoData(rgb, start)) {
			continue;
		}
		for (let channel = 0; channel < 3; channel++) {
			rgb[start + channel] = toByte(normalize(rgb[start + channel]!, stretches[channel]!));
		}
	}
	return true;
}

export function fuseDetailInjection(input: FusionInput): FusionResult {
	const { width, height, pan, red, green, blue } = input;
	const total = width * height;
	const redStretch = stretchOf(red);
	const greenStretch = stretchOf(green);
	const blueStretch = stretchOf(blue);

	// Primeira passada: cores ajustadas e intensidade de cada pixel
	const unitRed = new Float32Array(total);
	const unitGreen = new Float32Array(total);
	const unitBlue = new Float32Array(total);
	const intensity = new Float32Array(total);
	const valid = new Uint8Array(total);
	for (let i = 0; i < total; i++) {
		if (pan[i]! <= 0 || red[i]! <= 0 || green[i]! <= 0 || blue[i]! <= 0) {
			continue;
		}
		valid[i] = 1;
		unitRed[i] = normalize(red[i]!, redStretch);
		unitGreen[i] = normalize(green[i]!, greenStretch);
		unitBlue[i] = normalize(blue[i]!, blueStretch);
		intensity[i] = (unitRed[i]! + unitGreen[i]! + unitBlue[i]!) / 3;
	}

	// A pancromática é levada à mesma faixa de claridade da intensidade das cores
	const panStretch = stretchOf(pan);
	const intensityLow = percentileOfPositive(intensity, LOW_PERCENTILE);
	const intensityHigh = percentileOfPositive(intensity, HIGH_PERCENTILE);

	const rgb = Buffer.alloc(total * 3);
	let validPixels = 0;
	for (let i = 0; i < total; i++) {
		const to = i * 3;
		if (valid[i] === 0) {
			rgb.set(NO_DATA_RGB, to);
			continue;
		}
		const panUnit = intensityLow + normalize(pan[i]!, panStretch) * (intensityHigh - intensityLow);
		const detail = panUnit - intensity[i]!;
		rgb[to] = toByte(unitRed[i]! + detail);
		rgb[to + 1] = toByte(unitGreen[i]! + detail);
		rgb[to + 2] = toByte(unitBlue[i]! + detail);
		validPixels++;
	}
	return { rgb, validPixels };
}

// Percentual de pixels com cara de nuvem entre os que têm dado. É uma estimativa para descartar cenas
// claramente nubladas; quem decide a imagem final continua sendo o analista, que vê a miniatura.
export function estimateCloudPct(rgb: Uint8Array | Buffer, minBrightness: number = CLOUD_MIN_BRIGHTNESS): number {
	let valid = 0;
	let cloudy = 0;
	for (let i = 0; i + 2 < rgb.length; i += 3) {
		const r = rgb[i]!;
		const g = rgb[i + 1]!;
		const b = rgb[i + 2]!;
		if (r === NO_DATA_RGB[0] && g === NO_DATA_RGB[1] && b === NO_DATA_RGB[2]) {
			continue;
		}
		valid++;
		const brightness = (r + g + b) / 3;
		const spread = Math.max(r, g, b) - Math.min(r, g, b);
		if (brightness >= minBrightness && spread <= CLOUD_MAX_SPREAD) {
			cloudy++;
		}
	}
	return valid === 0 ? 0 : (cloudy / valid) * 100;
}

// Mesma estimativa, mas sobre os números digitais das cores (antes de qualquer ajuste de contraste). Serve para
// decidir se vale baixar a pancromática, que é a parte pesada.
export function estimateCloudPctFromDn(red: ArrayLike<number>, green: ArrayLike<number>, blue: ArrayLike<number>): number {
	let valid = 0;
	let cloudy = 0;
	for (let i = 0; i < red.length; i++) {
		const r = red[i]!;
		const g = green[i]!;
		const b = blue[i]!;
		if (r <= 0 || g <= 0 || b <= 0) {
			continue;
		}
		valid++;
		const mean = (r + g + b) / 3;
		if (mean >= CLOUD_MIN_DN && (Math.max(r, g, b) - Math.min(r, g, b)) / mean <= CLOUD_MAX_DN_SPREAD) {
			cloudy++;
		}
	}
	return valid === 0 ? 0 : (cloudy / valid) * 100;
}
