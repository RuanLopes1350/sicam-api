import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, getPool } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import brandingService from '../src/service/brandingService.js';
import { brandHeaderHtml } from '../src/utils/geo/cartography/brand.js';

describe('Identidade visual editável (painel mestre do administrador)', () => {
	let app: FastifyInstance;
	const tokens: Record<string, string> = {};
	let ip = 0;

	async function login(email: string, password: string) {
		const res = await app.inject({
			method: 'POST',
			url: '/api/v1/auth/login',
			remoteAddress: `10.95.0.${++ip}`,
			payload: { email, password },
		});
		return res.json().accessToken as string;
	}
	const put = (token: string, payload: unknown) =>
		app.inject({
			method: 'PUT',
			url: '/api/v1/admin/branding',
			remoteAddress: `10.95.1.${++ip}`,
			headers: { authorization: `Bearer ${token}` },
			payload: payload as Record<string, unknown>,
		});

	beforeAll(async () => {
		await runMigrations();
		await runSeed();
		app = await buildApp();
		await app.ready();
		tokens.admin = await login('admin@sicam.gov.br', 'Sicam@Admin2026!');
		tokens.analyst = await login('analista@sicam.gov.br', 'Sicam@Analista2026!');
	});

	afterAll(async () => {
		await put(tokens.admin!, { organizationName: 'SICAM', organizationSubtitle: null, logo: null });
		await app.close();
		await closeRedis();
		closeS3();
		await closeDb();
	});

	it('CORS libera PUT para o front (preflight do painel admin)', async () => {
		const origin = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',')[0]!.trim();
		const res = await app.inject({
			method: 'OPTIONS',
			url: '/api/v1/admin/branding',
			headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization,content-type' },
		});
		expect(res.statusCode).toBeLessThan(300);
		expect(String(res.headers['access-control-allow-methods'])).toContain('PUT');
	});

	it('somente o administrador altera; operadores só leem', async () => {
		expect((await put(tokens.analyst!, { organizationName: 'X Y' })).statusCode).toBe(403);
		const read = await app.inject({ method: 'GET', url: '/api/v1/branding', headers: { authorization: `Bearer ${tokens.analyst}` } });
		expect(read.statusCode).toBe(200);
		expect(read.json()).toMatchObject({ organizationName: expect.any(String), hasLogo: expect.any(Boolean) });
	});

	it('grava nome, subtítulo e logo (normalizado em PNG), serve o logo e audita', async () => {
		const png = await sharp({ create: { width: 1200, height: 600, channels: 4, background: { r: 10, g: 80, b: 40, alpha: 1 } } }).png().toBuffer();
		const res = await put(tokens.admin!, {
			organizationName: 'Batalhão de Polícia Ambiental',
			organizationSubtitle: 'Polícia Militar',
			logo: { contentType: 'image/png', dataBase64: png.toString('base64') },
		});
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toMatchObject({ organizationName: 'Batalhão de Polícia Ambiental', hasLogo: true });
		expect(res.json().logoSha256).toMatch(/^[0-9a-f]{64}$/);

		const logo = await app.inject({ method: 'GET', url: '/api/v1/branding/logo', headers: { authorization: `Bearer ${tokens.analyst}` } });
		expect(logo.statusCode).toBe(200);
		expect(logo.headers['content-type']).toBe('image/png');
		const meta = await sharp(logo.rawPayload).metadata();
		expect(meta.width).toBe(800); // reduzido para o máximo de 800 px

		const brand = await brandingService.loadBrandInfo();
		expect(brand.logoDataUri).toMatch(/^data:image\/png;base64,/);
		expect(brandHeaderHtml(brand, 8)).toContain('Batalhão de Polícia Ambiental');
		expect(brandHeaderHtml(brand, 8)).toContain('<img');

		const audit = await getPool().query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'branding_updated'");
		expect(audit.rows[0].n).toBeGreaterThanOrEqual(1);
	});

	it('recusa arquivos que não são imagem, tipo divergente e logo grande demais', async () => {
		const fake = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>' + ' '.repeat(40));
		expect((await put(tokens.admin!, { logo: { contentType: 'image/png', dataBase64: fake.toString('base64') } })).statusCode).toBe(400);
		const jpeg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).jpeg().toBuffer();
		expect((await put(tokens.admin!, { logo: { contentType: 'image/png', dataBase64: jpeg.toString('base64') } })).statusCode).toBe(400);
		expect((await put(tokens.admin!, { logo: { contentType: 'image/jpeg', dataBase64: jpeg.toString('base64') } })).statusCode).toBe(200);
		expect((await put(tokens.admin!, { logo: { contentType: 'image/png', dataBase64: 'A'.repeat(1_500_000) } })).statusCode).toBe(400);
	});

	it('remove o logo com null e mantém o cabeçalho padrão sem marca', async () => {
		const res = await put(tokens.admin!, { organizationName: 'SICAM', organizationSubtitle: null, logo: null });
		expect(res.statusCode).toBe(200);
		expect(res.json().hasLogo).toBe(false);
		const gone = await app.inject({ method: 'GET', url: '/api/v1/branding/logo', headers: { authorization: `Bearer ${tokens.analyst}` } });
		expect(gone.statusCode).toBe(404);
		expect(brandHeaderHtml(await brandingService.loadBrandInfo(), 8)).toBe('');
	});
});
