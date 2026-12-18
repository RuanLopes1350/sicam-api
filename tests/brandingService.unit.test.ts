import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import brandingService from '../src/service/brandingService.js';
import { DEFAULT_BRAND } from '../src/utils/geo/cartography/brand.js';

// Banco e armazenamento são de mentira; o tratamento da imagem (sharp) é de verdade
const mocks = vi.hoisted(() => ({
	branding: { get: vi.fn(), update: vi.fn() },
	audit: { insert: vi.fn() },
	storage: { getPrivateObjectBytes: vi.fn(), putPrivateObject: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: async (work: (tx: unknown) => Promise<unknown>) => work('tx') }));
vi.mock('../src/repository/brandingRepository.js', () => ({ default: mocks.branding }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));

const actor = { id: 'user-1' } as never;
const ctx = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr-1' } as never;

const row = (overrides: Record<string, unknown> = {}) => ({
	id: 1, organizationName: 'Batalhão Teste', organizationSubtitle: 'Subtítulo', defaultUf: 'RO',
	logoStorageKey: null, logoContentType: null, logoSha256: null, logoSizeBytes: null,
	updatedAt: new Date('2026-12-17T10:00:00Z'), updatedBy: null, ...overrides,
});

async function pngBase64(width = 10, height = 10): Promise<string> {
	const png = await sharp({ create: { width, height, channels: 3, background: { r: 10, g: 80, b: 40 } } }).png().toBuffer();
	return png.toString('base64');
}

describe('identidade visual', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.branding.get.mockResolvedValue(row());
		mocks.branding.update.mockImplementation(async (patch: Record<string, unknown>) => row(patch));
		mocks.storage.putPrivateObject.mockImplementation(async ({ key }: { key: string }) => ({ key }));
	});

	describe('leitura', () => {
		it('devolve os dados sem expor o caminho do logo', async () => {
			expect(await brandingService.getBranding()).toMatchObject({ organizationName: 'Batalhão Teste', hasLogo: false, updatedAt: '2026-12-17T10:00:00.000Z' });
		});

		it('sem logo cadastrado não há bytes; com logo, usa o tipo e o hash guardados (ou valores padrão)', async () => {
			expect(await brandingService.getLogoBytes()).toBeNull();

			mocks.branding.get.mockResolvedValue(row({ logoStorageKey: 'branding/logo.png', logoContentType: 'image/jpeg', logoSha256: 'abc' }));
			mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: Buffer.from('img') });
			expect(await brandingService.getLogoBytes()).toEqual({ buffer: Buffer.from('img'), contentType: 'image/jpeg', sha256: 'abc' });

			mocks.branding.get.mockResolvedValue(row({ logoStorageKey: 'branding/logo.png' }));
			expect(await brandingService.getLogoBytes()).toMatchObject({ contentType: 'image/png', sha256: '' });
		});

		it('carrega a marca com ou sem logo e cai para a marca padrão se algo falhar', async () => {
			expect(await brandingService.loadBrandInfo()).toEqual({ name: 'Batalhão Teste', subtitle: 'Subtítulo', logoDataUri: null });

			mocks.branding.get.mockResolvedValue(row({ logoStorageKey: 'branding/logo.png', logoContentType: 'image/png', logoSha256: 'abc' }));
			mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: Buffer.from('img') });
			expect((await brandingService.loadBrandInfo()).logoDataUri).toBe(`data:image/png;base64,${Buffer.from('img').toString('base64')}`);

			mocks.branding.get.mockRejectedValue(new Error('banco fora'));
			expect(await brandingService.loadBrandInfo()).toBe(DEFAULT_BRAND);
		});
	});

	describe('atualização', () => {
		it('altera só os campos informados e audita que o logo não mudou', async () => {
			await brandingService.updateBranding({ organizationName: 'Novo Nome', organizationSubtitle: '', defaultUf: 'mt' }, actor, ctx);

			expect(mocks.branding.update).toHaveBeenCalledWith({ updatedBy: 'user-1', organizationName: 'Novo Nome', organizationSubtitle: null, defaultUf: 'MT' }, 'tx');
			expect(mocks.audit.insert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ logo: 'unchanged' }) }), 'tx');
		});

		it('sem nenhum campo, só registra quem alterou', async () => {
			await brandingService.updateBranding({}, actor, ctx);

			expect(mocks.branding.update).toHaveBeenCalledWith({ updatedBy: 'user-1' }, 'tx');
		});

		it('remove o logo', async () => {
			await brandingService.updateBranding({ logo: null }, actor, ctx);

			expect(mocks.branding.update).toHaveBeenCalledWith(expect.objectContaining({ logoStorageKey: null, logoSha256: null }), 'tx');
			expect(mocks.audit.insert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ logo: 'removed' }) }), 'tx');
		});

		it('troca o logo: normaliza para PNG, guarda e audita', async () => {
			await brandingService.updateBranding({ logo: { contentType: 'image/png', dataBase64: await pngBase64(2000, 1000) } }, actor, ctx);

			const stored = mocks.storage.putPrivateObject.mock.calls[0]![0];
			const meta = await sharp(stored.body).metadata();
			expect([meta.format, meta.width]).toEqual(['png', 800]);
			expect(stored.key).toMatch(/^branding\/logo-[0-9a-f]{16}\.png$/);
			expect(mocks.audit.insert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ logo: 'replaced' }) }), 'tx');
		});

		it('aceita JPEG de verdade', async () => {
			const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();

			await brandingService.updateBranding({ logo: { contentType: 'image/jpeg', dataBase64: jpeg.toString('base64') } }, actor, ctx);

			expect(mocks.storage.putPrivateObject).toHaveBeenCalledOnce();
		});

		it('recusa logo vazio, grande demais, com tipo diferente do conteúdo ou ilegível', async () => {
			const update = (logo: { contentType: 'image/png' | 'image/jpeg'; dataBase64: string }) => brandingService.updateBranding({ logo }, actor, ctx);

			// Só caracteres de preenchimento do base64: decodifica para zero bytes
			await expect(update({ contentType: 'image/png', dataBase64: '='.repeat(16) })).rejects.toThrow('no máximo 1 MB');

			const huge = Buffer.alloc(1_048_577, 1).toString('base64');
			await expect(update({ contentType: 'image/png', dataBase64: huge })).rejects.toThrow();

			await expect(update({ contentType: 'image/jpeg', dataBase64: await pngBase64() })).rejects.toThrow('não corresponde a uma imagem');

			// Cabeçalho PNG correto, mas o resto está corrompido
			const corrupted = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('lixo lixo lixo lixo')]);
			await expect(update({ contentType: 'image/png', dataBase64: corrupted.toString('base64') })).rejects.toThrow('Não foi possível ler a imagem');
		});
	});
});
