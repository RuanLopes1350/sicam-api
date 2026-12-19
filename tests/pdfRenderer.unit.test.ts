import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// O Chromium é de mentira: aqui só se testa o ciclo de vida do navegador e a barreira que bloqueia a rede
const pw = vi.hoisted(() => ({
	executablePath: vi.fn(() => '/nao/existe/chromium'),
	launch: vi.fn(),
	access: vi.fn(),
}));
vi.mock('playwright', () => ({ chromium: { executablePath: pw.executablePath, launch: pw.launch } }));
vi.mock('node:fs/promises', () => ({ access: pw.access }));

type Handler = (route: { request: () => { url: () => string }; continue: () => string; abort: (reason: string) => string }) => unknown;

// Devolve um PNG de mentira (em base64) a cada captura e guarda os pedidos para os testes conferirem
const cdpSend = vi.fn(async (_method: string, _params: unknown) => ({ data: Buffer.from('png').toString('base64') }));

function fakeBrowser() {
	let routeHandler: Handler | null = null;
	const context = {
		close: vi.fn(),
		newPage: vi.fn(async () => ({
			route: vi.fn(async (_pattern: string, handler: Handler) => { routeHandler = handler; }),
			setContent: vi.fn(),
			// Sem argumento de texto conhecido, devolve a posição de uma prancha (usada na captura rápida)
			evaluate: vi.fn(async () => ({ x: 0, y: 0, width: 794, height: 1123 })),
			pdf: vi.fn(async () => new Uint8Array([1, 2, 3])),
			screenshot: vi.fn(async () => new Uint8Array([4, 5])),
		})),
		// Sessão do protocolo do Chromium: a captura rápida de PNG usa Page.captureScreenshot
		newCDPSession: vi.fn(async () => ({ send: cdpSend })),
	};
	const listeners: Record<string, () => void> = {};
	const browser = {
		isConnected: vi.fn(() => true),
		newContext: vi.fn(async () => context),
		close: vi.fn(),
		on: vi.fn((event: string, listener: () => void) => { listeners[event] = listener; }),
	};
	return { browser, context, listeners, route: (url: string) => routeHandler!({ request: () => ({ url: () => url }), continue: () => 'continuou', abort: (reason) => `abortou:${reason}` }) };
}

let renderer: typeof import('../src/utils/geo/cartography/pdfRenderer.js');
beforeEach(async () => {
	vi.resetModules();
	renderer = await import('../src/utils/geo/cartography/pdfRenderer.js');
});
afterEach(() => vi.clearAllMocks());

describe('navegador da carta', () => {
	it('confirma se o Chromium está instalado', async () => {
		pw.access.mockResolvedValueOnce(undefined);
		await expect(renderer.assertCartographyBrowserInstalled()).resolves.toBeUndefined();

		pw.access.mockRejectedValueOnce(new Error('sumiu'));
		await expect(renderer.assertCartographyBrowserInstalled()).rejects.toThrow('Chromium do Playwright não encontrado');
	});

	it('abre o navegador uma vez, reaproveita enquanto conectado e abre outro depois que ele cai', async () => {
		const first = fakeBrowser();
		pw.launch.mockResolvedValue(first.browser);

		await Promise.all([renderer.renderHtmlToCartographicPdf('<p/>', 'A4'), renderer.renderHtmlToCartographicPdf('<p/>', 'A3')]);
		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');
		expect(pw.launch).toHaveBeenCalledTimes(1);

		first.listeners.disconnected!();
		const second = fakeBrowser();
		pw.launch.mockResolvedValue(second.browser);
		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');
		expect(pw.launch).toHaveBeenCalledTimes(2);

		first.listeners.disconnected!();
	});

	it('abre outro navegador quando o atual perdeu a conexão', async () => {
		const stale = fakeBrowser();
		stale.browser.isConnected.mockReturnValue(false);
		const fresh = fakeBrowser();
		pw.launch.mockResolvedValueOnce(stale.browser).mockResolvedValueOnce(fresh.browser);

		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');
		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');

		expect(pw.launch).toHaveBeenCalledTimes(2);
	});

	it('falha na abertura é repassada e a próxima tentativa abre de novo', async () => {
		pw.launch.mockRejectedValueOnce(new Error('sem display'));
		await expect(renderer.renderHtmlToCartographicPdf('<p/>', 'A4')).rejects.toThrow('sem display');

		pw.launch.mockResolvedValueOnce(fakeBrowser().browser);
		await expect(renderer.renderHtmlToCartographicPdf('<p/>', 'A4')).resolves.toBeDefined();
	});

	it('fecha o navegador aberto, ignora falha de abertura em andamento e não faz nada sem navegador', async () => {
		await renderer.closeCartographyBrowser();

		const open = fakeBrowser();
		pw.launch.mockResolvedValue(open.browser);
		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');
		await renderer.closeCartographyBrowser();
		expect(open.browser.close).toHaveBeenCalledTimes(1);

		pw.launch.mockRejectedValueOnce(new Error('sem display'));
		const failing = renderer.renderHtmlToCartographicPdf('<p/>', 'A4').catch(() => undefined);
		await renderer.closeCartographyBrowser();
		await failing;
	});

	it('fecha o navegador que ainda estava abrindo quando o pedido de fechar chegou', async () => {
		const opening = fakeBrowser();
		pw.launch.mockResolvedValue(opening.browser);
		const rendering = renderer.renderHtmlToCartographicPdf('<p/>', 'A4');

		await renderer.closeCartographyBrowser();
		await rendering.catch(() => undefined);

		expect(opening.browser.close).toHaveBeenCalled();
	});

	it('mesmo se o fechamento falhar, o navegador é esquecido', async () => {
		const open = fakeBrowser();
		open.browser.close.mockRejectedValueOnce(new Error('já morreu'));
		pw.launch.mockResolvedValue(open.browser);
		await renderer.renderHtmlToCartographicPdf('<p/>', 'A4');

		await expect(renderer.closeCartographyBrowser()).rejects.toThrow('já morreu');
		await renderer.closeCartographyBrowser();
		expect(open.browser.close).toHaveBeenCalledTimes(1);
	});
});

describe('geração do PDF', () => {
	it('gera PDF e PNG da primeira folha e bloqueia toda requisição de rede', async () => {
		const open = fakeBrowser();
		pw.launch.mockResolvedValue(open.browser);

		const result = await renderer.renderHtmlToCartographicPdf('<p/>', 'A3');

		expect(result).toMatchObject({ pdfSizeBytes: 3, pngSizeBytes: 2, blockedRequests: [] });
		expect(result.pdfSha256).toHaveLength(64);
		expect(open.route('data:image/png;base64,AA')).toBe('continuou');
		expect(open.route('about:blank')).toBe('continuou');
		expect(open.route('https://internet.exemplo/a.png')).toBe('abortou:blockedbyclient');
		expect(open.context.close).toHaveBeenCalled();
	});

	it('aceita buffers do Playwright que já vêm como Buffer', async () => {
		const open = fakeBrowser();
		open.context.newPage.mockResolvedValueOnce({
			route: vi.fn(), setContent: vi.fn(), evaluate: vi.fn(),
			pdf: vi.fn(async () => Buffer.from('pdf')), screenshot: vi.fn(async () => Buffer.from('png')),
		} as never);
		pw.launch.mockResolvedValue(open.browser);

		expect((await renderer.renderHtmlToCartographicPdf('<p/>', 'A4')).pdfSizeBytes).toBe(3);
	});

	it('gera várias pranchas num PDF e um PNG por prancha, também com a rede bloqueada', async () => {
		const open = fakeBrowser();
		pw.launch.mockResolvedValue(open.browser);

		const result = await renderer.renderSheetsToPdfAndPngs('<p/>', 2, 'A4', 3);

		expect(result.sheetPngs).toHaveLength(2);
		// Cada prancha é capturada pelo protocolo, na escala pedida, com a compressão rápida de PNG
		expect(cdpSend).toHaveBeenCalledTimes(2);
		expect(cdpSend).toHaveBeenCalledWith('Page.captureScreenshot', {
			format: 'png',
			clip: { x: 0, y: 0, width: 794, height: 1123, scale: 3 },
			captureBeyondViewport: true,
			optimizeForSpeed: true,
		});
		expect(result.sheetPngs[0]!.toString()).toBe('png');
		expect(result.pdfSha256).toHaveLength(64);
		expect(open.route('data:x')).toBe('continuou');
		expect(open.route('about:blank')).toBe('continuou');
		expect(open.route('https://internet.exemplo')).toBe('abortou:blockedbyclient');
		expect(result.blockedRequests).toEqual(['https://internet.exemplo']);

		open.context.newPage.mockResolvedValueOnce({
			route: vi.fn(), setContent: vi.fn(), evaluate: vi.fn(async () => ({ x: 0, y: 100, width: 1, height: 1 })),
			pdf: vi.fn(async () => Buffer.from('pdf')),
		} as never);
		const bytes = await renderer.renderSheetsToPdfAndPngs('<p/>', 1, 'A3', 1);
		expect(Buffer.isBuffer(bytes.sheetPngs[0])).toBe(true);
	});
});
