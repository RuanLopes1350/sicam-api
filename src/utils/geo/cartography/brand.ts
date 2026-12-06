import { escapeHtmlStrict } from './plateTemplateHtml.js';

// Identidade visual dos cabeçalhos (editável pelo administrador): nome, subtítulo e logo embutido (data URI)
export interface BrandInfo {
	name: string;
	subtitle: string | null;
	logoDataUri: string | null;
}

export const DEFAULT_BRAND: BrandInfo = { name: 'SICAM', subtitle: null, logoDataUri: null };

export function brandHeaderHtml(brand: BrandInfo | null | undefined, logoHeightMm: number): string {
	if (!brand || (!brand.logoDataUri && brand.name === 'SICAM' && !brand.subtitle)) return '';
	const logo = brand.logoDataUri
		? `<span style="display:inline-flex;align-items:center;background:#fff;border-radius:1mm;padding:.6mm;margin-right:2.2mm"><img src="${brand.logoDataUri}" style="height:${logoHeightMm}mm;width:auto;display:block" alt=""/></span>`
		: '';
	const text = `<span style="display:inline-flex;flex-direction:column;line-height:1.15;max-width:58mm;margin-right:4mm"><b style="font-size:2.9mm;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtmlStrict(brand.name)}</b>${brand.subtitle ? `<span style="font-size:2.3mm;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtmlStrict(brand.subtitle)}</span>` : ''}</span>`;
	return `<span style="display:inline-flex;align-items:center;flex-shrink:0">${logo}${text}</span>`;
}
