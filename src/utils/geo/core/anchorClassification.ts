// Cruza a área hoje sem mata (máscara da referência, valor 1) com a máscara do ano-âncora (2008):
//  - sem mata em 2008 → já estava desmatada no marco legal (consolidada)
//  - mata em 2008 → desmatada depois do marco
//  - âncora inválida (nuvem/NoData) → indeterminada
export interface AnchorSplit {
	clearedNowPx: number;
	consolidatedPx: number;
	afterCutoffPx: number;
	// Pixels em que o Landsat de controle (ano de referência) ainda vê mata onde o Sentinel-2 vê sem mata:
	// discordância de sensor, não dá para afirmar nem consolidada nem desmatada depois
	ambiguousPx: number;
	undeterminedPx: number;
}

// `controlMask` (opcional) é a máscara do MESMO sensor da âncora (Landsat) perto do ano de referência.
// Com ele, a comparação é Landsat × Landsat: o viés de sensor (30 m, calibração) se cancela, e só entram como
// "consolidada"/"desmatada depois" os pixels em que o Landsat de hoje também confirma a ausência de mata.
export function classifyAgainstAnchor(
	referenceMask: Uint8Array,
	anchorMask: Uint8Array,
	controlMask?: Uint8Array,
): AnchorSplit {
	const out: AnchorSplit = { clearedNowPx: 0, consolidatedPx: 0, afterCutoffPx: 0, ambiguousPx: 0, undeterminedPx: 0 };
	for (let i = 0; i < referenceMask.length; i++) {
		if (referenceMask[i] !== 1) continue;
		out.clearedNowPx++;
		if (controlMask) {
			const c = controlMask[i];
			if (c === 2) {
				out.ambiguousPx++;
				continue;
			}
			if (c !== 1) {
				out.undeterminedPx++;
				continue;
			}
		}
		const a = anchorMask[i];
		if (a === 1) out.consolidatedPx++;
		else if (a === 2) out.afterCutoffPx++;
		else out.undeterminedPx++;
	}
	return out;
}

export function pixelsToHa(px: number, pixelSizeM: number): number {
	return Number(((px * pixelSizeM * pixelSizeM) / 10_000).toFixed(4));
}

// Ano do marco legal do Código Florestal; é a única âncora que separa a área consolidada
export const LEGAL_ANCHOR_YEAR = 2008;

// Dias entre a data da cena e o marco legal (22/07 do ano-âncora); positivo = depois do marco
export function daysFromCutoff(acquiredAtIso: string, anchorYear: number): number {
	const cutoff = Date.UTC(anchorYear, 6, 22);
	const d = new Date(acquiredAtIso);
	const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
	return Math.round((day - cutoff) / 86_400_000);
}
