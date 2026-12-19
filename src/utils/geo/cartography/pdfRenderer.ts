import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { type Browser, type CDPSession, chromium, type Page } from 'playwright';
import type { PaperFormat } from '../../../config/db/schema/enums.js';
import { logger } from '../../../config/loggerConfig.js';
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

// Tira a foto de uma prancha `.sheet` pelo protocolo do Chromium. Dá exatamente os mesmos pixels que o screenshot do
// Playwright, mas com `optimizeForSpeed` (compressão de PNG mais rápida): leva metade do tempo, com arquivo ~6% maior.
async function captureSheetPng(page: Page, session: CDPSession, sheetIndex: number, scale: number): Promise<Buffer> {
	// O texto roda dentro da página (o servidor não tem os tipos do navegador)
	const box = (await page.evaluate(`(() => {
		const rect = document.querySelectorAll('.sheet')[${sheetIndex}].getBoundingClientRect();
		return { x: rect.left + window.scrollX, y: rect.top + window.scrollY, width: rect.width, height: rect.height };
	})()`)) as { x: number; y: number; width: number; height: number };
	const { data } = await session.send('Page.captureScreenshot', {
		format: 'png',
		clip: { ...box, scale },
		captureBeyondViewport: true,
		optimizeForSpeed: true,
	});
	return Buffer.from(data, 'base64');
}

// Várias pranchas `.sheet` (A4 paisagem) num único PDF e, na mesma passada do Chromium, um PNG por prancha.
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
		const loadStart = Date.now();
		await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
		await page.evaluate('document.fonts.ready');

		const pdfStart = Date.now();
		const rawPdf = await page.pdf({
			width: `${layout.sheetWidthMm}mm`,
			height: `${layout.sheetHeightMm}mm`,
			printBackground: true,
			preferCSSPageSize: true,
			margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
		});

		const screenshotsStart = Date.now();
		const session = await context.newCDPSession(page);
		const sheetPngs: Buffer[] = [];
		for (let i = 0; i < sheetCount; i++) {
			sheetPngs.push(await captureSheetPng(page, session, i, pngScale));
		}
		const pdfBuffer = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);
		logger.info(
			{ sheetCount, htmlMb: Number((html.length / 1048576).toFixed(1)), loadMs: pdfStart - loadStart, pdfMs: screenshotsStart - pdfStart, screenshotsMs: Date.now() - screenshotsStart },
			'Pranchas renderizadas pelo Chromium.',
		);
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
