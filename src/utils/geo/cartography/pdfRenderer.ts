import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { type Browser, chromium } from 'playwright';
import type { PaperFormat } from '../../../config/db/schema/enums.js';
import { PAPER_LAYOUTS } from './scaleAndLayout.js';

let browserInstance: Browser | null = null;
let browserLaunchPromise: Promise<Browser> | null = null;

export interface RenderPdfResult {
	pdfBuffer: Buffer;
	pdfSha256: string;
	pdfSizeBytes: number;
	pngBuffer: Buffer;
	pngSha256: string;
	pngSizeBytes: number;
	blockedRequests: string[];
}

async function getCartographyBrowser(): Promise<Browser> {
	if (browserInstance && browserInstance.isConnected()) {
		return browserInstance;
	}
	if (!browserLaunchPromise) {
		browserLaunchPromise = chromium
			.launch({
				headless: true,
				args: [
					'--no-sandbox',
					'--disable-setuid-sandbox',
					'--disable-dev-shm-usage',
					'--disable-gpu',
				],
			})
			.then((browser) => {
				browserInstance = browser;
				browserLaunchPromise = null;
				browser.on('disconnected', () => {
					if (browserInstance === browser) {
						browserInstance = null;
					}
				});
				return browser;
			})
			.catch((err) => {
				browserLaunchPromise = null;
				throw err;
			});
	}
	return browserLaunchPromise;
}

// Preflight: confirma que o binário do Chromium existe antes de aceitar jobs de exportação,
// evitando descobrir a falta do navegador só no meio de uma emissão (falha tardia e opaca).
export async function assertCartographyBrowserInstalled(): Promise<void> {
	const executable = chromium.executablePath();
	try {
		await access(executable);
	} catch {
		throw new Error(
			`Chromium do Playwright não encontrado em '${executable}'. Execute 'pnpm playwright:install' (ou use a imagem Docker do worker).`,
		);
	}
}

export async function closeCartographyBrowser(): Promise<void> {
	if (browserLaunchPromise) {
		try {
			const launched = await browserLaunchPromise;
			await launched.close();
		} catch {
			// Ignora erro de encerramento se inicialização falhou
		}
		browserLaunchPromise = null;
	}
	if (browserInstance) {
		try {
			await browserInstance.close();
		} finally {
			browserInstance = null;
		}
	}
}

// RNF-05 & Spec Parte II Seção 7.1: Renderização PDF 300 DPI com rede 100% bloqueada no Chromium
export async function renderHtmlToCartographicPdf(
	html: string,
	paperFormat: PaperFormat,
): Promise<RenderPdfResult> {
	const browser = await getCartographyBrowser();
	const layout = PAPER_LAYOUTS[paperFormat];
	const blockedRequests: string[] = [];

	const context = await browser.newContext({
		offline: true,
		deviceScaleFactor: 2,
		viewport: {
			width: Math.round(layout.sheetWidthMm * 3.7795275591),
			height: Math.round(layout.sheetHeightMm * 3.7795275591),
		},
	});

	try {
		const page = await context.newPage();

		// Barreira Zero Trust Anti-SSRF: bloqueia qualquer URL que não seja data: ou about:
		await page.route('**/*', (route) => {
			const url = route.request().url();
			if (url.startsWith('data:') || url.startsWith('about:')) {
				return route.continue();
			}
			blockedRequests.push(url);
			return route.abort('blockedbyclient');
		});

		await page.setContent(html, { waitUntil: 'load', timeout: 30_000 });
		await page.evaluate('document.fonts.ready');

		const rawPdf = await page.pdf({
			width: `${layout.sheetWidthMm}mm`,
			height: `${layout.sheetHeightMm}mm`,
			printBackground: true,
			preferCSSPageSize: true,
			margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
		});

		const rawPng = await page.screenshot({
			type: 'png',
			// Só a primeira folha (o viewport tem o tamanho dela); os anexos ficam no PDF
			fullPage: false,
		});

		const pdfBuffer = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);
		const pdfSha256 = createHash('sha256').update(pdfBuffer).digest('hex');
		const pngBuffer = Buffer.isBuffer(rawPng) ? rawPng : Buffer.from(rawPng);
		const pngSha256 = createHash('sha256').update(pngBuffer).digest('hex');

		return {
			pdfBuffer,
			pdfSha256,
			pdfSizeBytes: pdfBuffer.byteLength,
			pngBuffer,
			pngSha256,
			pngSizeBytes: pngBuffer.byteLength,
			blockedRequests,
		};
	} finally {
		await context.close();
	}
}

export interface RenderedSheets {
	pdfBuffer: Buffer;
	pdfSha256: string;
	sheetPngs: Buffer[];
	blockedRequests: string[];
}

// Várias pranchas `.sheet` (A4 paisagem) num único PDF e, na mesma passada do Chromium, um PNG por prancha.
// Mesma barreira Zero Trust (rede 100% bloqueada) da Carta-Imagem; `pngScale` controla a resolução dos PNGs.
export async function renderSheetsToPdfAndPngs(
	html: string,
	sheetCount: number,
	paperFormat: PaperFormat = 'A4',
	pngScale = 2,
): Promise<RenderedSheets> {
	const browser = await getCartographyBrowser();
	const layout = PAPER_LAYOUTS[paperFormat];
	const blockedRequests: string[] = [];
	const context = await browser.newContext({
		offline: true,
		deviceScaleFactor: pngScale,
		viewport: {
			width: Math.round(layout.sheetWidthMm * 3.7795275591),
			height: Math.round(layout.sheetHeightMm * 3.7795275591),
		},
	});
	try {
		const page = await context.newPage();
		await page.route('**/*', (route) => {
			const url = route.request().url();
			if (url.startsWith('data:') || url.startsWith('about:')) return route.continue();
			blockedRequests.push(url);
			return route.abort('blockedbyclient');
		});
		await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
		await page.evaluate('document.fonts.ready');

		const rawPdf = await page.pdf({
			width: `${layout.sheetWidthMm}mm`,
			height: `${layout.sheetHeightMm}mm`,
			printBackground: true,
			preferCSSPageSize: true,
			margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
		});
		const sheetPngs: Buffer[] = [];
		for (let i = 0; i < sheetCount; i++) {
			const raw = await page.locator('.sheet').nth(i).screenshot({ type: 'png' });
			sheetPngs.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
		}
		const pdfBuffer = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);
		return {
			pdfBuffer,
			pdfSha256: createHash('sha256').update(pdfBuffer).digest('hex'),
			sheetPngs,
			blockedRequests,
		};
	} finally {
		await context.close();
	}
}
