import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { withTransaction } from '../config/dbConfig.js';
import auditRepository from '../repository/auditRepository.js';
import brandingRepository, { type BrandingRow } from '../repository/brandingRepository.js';
import { storageRepository } from '../repository/storageRepository.js';
import { type BrandInfo, DEFAULT_BRAND } from '../utils/geo/cartography/brand.js';
import { DomainError } from '../utils/helpers/domainError.js';
import type { AuthenticatedUser, RequestClientContext } from '../utils/helpers/requestGuard.js';
import { MAX_LOGO_BYTES, UpdateBrandingBodySchema } from '../utils/validation/brandingValidation.js';

const LOGO_MAX_SIDE_PX = 800;

const toDto = (r: BrandingRow) => ({
	organizationName: r.organizationName,
	organizationSubtitle: r.organizationSubtitle,
	defaultUf: r.defaultUf,
	hasLogo: Boolean(r.logoStorageKey),
	logoSha256: r.logoSha256,
	updatedAt: r.updatedAt.toISOString(),
});

function isPng(b: Buffer) {
	return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}
function isJpeg(b: Buffer) {
	return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

class BrandingService {
	async getBranding() {
		return toDto(await brandingRepository.get());
	}

	// Logo normalizado (PNG, metadados removidos, no máximo 800 px) para embutir nos cabeçalhos
	async getLogoBytes(): Promise<{ buffer: Buffer; contentType: string; sha256: string } | null> {
		const row = await brandingRepository.get();
		if (!row.logoStorageKey) return null;
		const obj = await storageRepository.getPrivateObjectBytes(row.logoStorageKey);
		return { buffer: obj.buffer, contentType: row.logoContentType ?? 'image/png', sha256: row.logoSha256 ?? '' };
	}

	async loadBrandInfo(): Promise<BrandInfo> {
		try {
			const row = await brandingRepository.get();
			const logo = row.logoStorageKey ? await this.getLogoBytes() : null;
			return {
				name: row.organizationName,
				subtitle: row.organizationSubtitle,
				logoDataUri: logo ? `data:${logo.contentType};base64,${logo.buffer.toString('base64')}` : null,
			};
		} catch {
			// Identidade visual nunca impede a emissão do documento
			return DEFAULT_BRAND;
		}
	}

	async updateBranding(rawBody: unknown, actor: AuthenticatedUser, ctx: RequestClientContext) {
		const body = UpdateBrandingBodySchema.parse(rawBody);
		const patch: Partial<Omit<BrandingRow, 'id'>> = { updatedBy: actor.id };
		if (body.organizationName !== undefined) patch.organizationName = body.organizationName;
		if (body.organizationSubtitle !== undefined) patch.organizationSubtitle = body.organizationSubtitle || null;

		if (body.defaultUf !== undefined) patch.defaultUf = body.defaultUf;

		let logoChange: 'replaced' | 'removed' | undefined;
		if (body.logo === null) {
			patch.logoStorageKey = null;
			patch.logoContentType = null;
			patch.logoSha256 = null;
			patch.logoSizeBytes = null;
			logoChange = 'removed';
		} else if (body.logo) {
			const raw = Buffer.from(body.logo.dataBase64, 'base64');
			if (raw.length === 0 || raw.length > MAX_LOGO_BYTES) {
				throw new DomainError('ERR_VALIDATION_FAILED', 'O logo deve ter no máximo 1 MB.');
			}
			const okMagic = body.logo.contentType === 'image/png' ? isPng(raw) : isJpeg(raw);
			if (!okMagic) {
				throw new DomainError('ERR_VALIDATION_FAILED', 'O conteúdo do arquivo não corresponde a uma imagem PNG/JPEG válida.');
			}
			let normalized: Buffer;
			try {
				normalized = await sharp(raw, { limitInputPixels: 25_000_000 })
					.rotate()
					.resize({ width: LOGO_MAX_SIDE_PX, height: LOGO_MAX_SIDE_PX, fit: 'inside', withoutEnlargement: true })
					.png({ compressionLevel: 9 })
					.toBuffer();
			} catch {
				throw new DomainError('ERR_VALIDATION_FAILED', 'Não foi possível ler a imagem do logo.');
			}
			const sha = createHash('sha256').update(normalized).digest('hex');
			const stored = await storageRepository.putPrivateObject({
				key: `branding/logo-${sha.slice(0, 16)}.png`,
				body: normalized,
				contentType: 'image/png',
				sha256Hex: sha,
				metadata: { artifact: 'branding-logo' },
			});
			patch.logoStorageKey = stored.key;
			patch.logoContentType = 'image/png';
			patch.logoSha256 = sha;
			patch.logoSizeBytes = normalized.byteLength;
			logoChange = 'replaced';
		}

		const row = await withTransaction(async (tx) => {
			const updated = await brandingRepository.update(patch, tx);
			await auditRepository.insert(
				{
					actorUserId: actor.id,
					action: 'branding_updated',
					entityType: 'app_branding',
					entityId: '00000000-0000-0000-0000-000000000001',
					ipAddress: ctx.ipAddress,
					userAgent: ctx.userAgent,
					correlationId: ctx.correlationId,
					metadata: {
						organizationName: updated.organizationName,
						organizationSubtitle: updated.organizationSubtitle,
						defaultUf: updated.defaultUf,
						logo: logoChange ?? 'unchanged',
						logoSha256: updated.logoSha256,
					},
				},
				tx,
			);
			return updated;
		});
		return toDto(row);
	}
}

export default new BrandingService();
