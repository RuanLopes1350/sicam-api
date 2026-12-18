import { type BrandInfo, brandHeaderHtml } from './brand.js';
import { LOT_LEGEND_LABEL, REFERENCE_LEGEND_LABEL } from './annotationStyle.js';
import { buildPlateAnnexPages } from './plateAnnex.js';
import { buildPlateCss } from './plateCss.js';
import QRCode from 'qrcode';
import type { PaperFormat, StacProvider } from '../../../config/db/schema/enums.js';
import type { CartographyRunBundle } from '../../../repository/cartographyRepository.js';
import {
	formatAreaPtBr,
	formatDmsCoordinate,
	formatPctPtBr,
	formatScaleRatio,
	formatUtmMetersLabel,
	type LockedCartographicFrame,
} from './scaleAndLayout.js';
import { SUPPORT_MATERIAL_NOTE } from './areaStatements.js';
import { buildPlateAreaBlockHtml } from './plateAreaBlock.js';
import {
	computeGraphicScaleBar,
	renderGraphicScaleBarSvg,
	renderTrueNorthArrowSvg,
} from './scaleBarSvg.js';

const PROVIDER_LABELS: Record<StacProvider, string> = {
	aws_earth_search: 'Sentinel-2 L2A (AWS Earth Search)',
	inpe_bdc: 'Sentinel-2 L2A (INPE BDC)',
};

// Zero Trust (Matriz + Spec 7.1): Escape HTML estrito contra XSS/HTML Injection
export function escapeHtmlStrict(value: string | null | undefined): string {
	if (!value) {
		return '';
	}
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

export async function generateOfflineQrCodeSvg(payload: string): Promise<string> {
	return QRCode.toString(payload, {
		type: 'svg',
		margin: 1,
		errorCorrectionLevel: 'M',
		color: {
			dark: '#0F172A',
			light: '#FFFFFF',
		},
	});
}

function formatIsoToUtcCompact(date: Date): string {
	const iso = date.toISOString();
	const dPart = iso.slice(0, 10).split('-').reverse().join('/');
	const tPart = iso.slice(11, 19);
	return `${dPart} ${tPart} UTC`;
}

function formatDatePtBr(date: Date): string {
	return date.toISOString().slice(0, 10).split('-').reverse().join('/');
}

export interface BuildCartographicPlateHtmlInput {
	bundle: CartographyRunBundle;
	frame: LockedCartographicFrame;
	paperFormat: PaperFormat;
	t0PanelSvg: string;
	t1PanelSvg: string;
	ibgeInsetSvg: string;
	issuer: {
		fullName: string;
		registrationCode: string;
	};
	observations?: string | null;
	brand?: BrandInfo | null;
	visualBasemapSource?: {
		t0Label: string;
		t1Label: string;
		isHiRes: boolean;
	} | null;
	datasetFingerprintSha256: string;
	emittedAt: Date;
}

interface LegendBlockInput {
	lotLegend: string;
	referenceLegend: string;
	scaleLabel: string;
	paperFormat: PaperFormat;
	scaleBarSvg: string;
	northArrowSvg: string;
	widthPct: string;
}

// Bloco 1 do rodapé: legenda temática, escala numérica, barra gráfica e seta do norte
function buildLegendBlockHtml(input: LegendBlockInput): string {
	const { lotLegend, referenceLegend, scaleLabel, paperFormat, scaleBarSvg, northArrowSvg, widthPct } = input;
	return `
<div class="footer-block" style="width:${widthPct}%;">
  <div>
    <div class="block-title">Legenda Temática &amp; Escala</div>
    <div class="legend-grid">
      ${lotLegend}
      ${referenceLegend}
      <div class="legend-row"><span class="swatch swatch-def"></span><span>Desmatamento / Supressão (Classe 1)</span></div>
      <div class="legend-row"><span class="swatch swatch-deg"></span><span>Degradação / Perda Parcial (Classe 2)</span></div>
      <div class="legend-row"><span class="swatch swatch-reg"></span><span>Regeneração Florestal (Classe 3)</span></div>
      <div class="legend-row"><span class="swatch swatch-cloud"></span><span>Área Obstruída (Nuvens / Sombra SCL)</span></div>
    </div>
  </div>
  <div class="scale-row">
    <div style="display:flex;flex-direction:column;gap:0.8mm;">
      <div class="scale-numeric">Escala: ${scaleLabel} (${paperFormat})</div>
      ${scaleBarSvg}
    </div>
    <div>${northArrowSvg}</div>
  </div>
</div>`;
}

interface LocationBlockInput {
	ibgeInsetSvg: string;
	centroidLabel: string;
	centerDmsLat: string;
	centerDmsLon: string;
	utmZoneLabel: string;
	centroidUtm: readonly [number, number];
	widthPct: string;
}

// Bloco 2 do rodapé: encarte de localização regional e coordenadas do centroide
function buildLocationBlockHtml(input: LocationBlockInput): string {
	const { ibgeInsetSvg, centroidLabel, centerDmsLat, centerDmsLon, utmZoneLabel, centroidUtm, widthPct } = input;
	return `
<div class="footer-block" style="width:${widthPct}%;">
  <div class="block-title">Localização Regional (IBGE)</div>
  <div class="inset-container">${ibgeInsetSvg}</div>
  <div class="inset-coords">
    <div>${centroidLabel} (SIRGAS 2000): ${centerDmsLat}, ${centerDmsLon}</div>
    <div>UTM Fuso ${utmZoneLabel}: ${formatUtmMetersLabel(centroidUtm[0], 'E')} / ${formatUtmMetersLabel(centroidUtm[1], 'N')}</div>
  </div>
</div>`;
}

interface AreasBlockInput {
	bundle: CartographyRunBundle;
	visibilityCompromised: boolean;
	widthPct: string;
}

// Bloco 3 do rodapé: quadro de áreas e os avisos de nuvem e de sazonalidade
function buildAreasBlockHtml(input: AreasBlockInput): string {
	const { bundle, visibilityCompromised, widthPct } = input;
	return `
<div class="footer-block" style="width:${widthPct}%;">
  <div>
    <div class="block-title">Quadro de Áreas (SIRGAS UTM)</div>
    ${buildPlateAreaBlockHtml(bundle)}
  </div>
  <div class="warnings-stack">
    ${visibilityCompromised ? '<div class="warn-pill warn-cloud">AVISO RN-04: VISIBILIDADE COMPROMETIDA (&gt; 50% NUVENS)</div>' : ''}
    ${bundle.seasonalityWarning ? '<div class="warn-pill warn-season">AVISO RF-14: DIFERENÇA SAZONAL &gt; 60 DIAS ENTRE T0 E T1</div>' : ''}
  </div>
</div>`;
}

interface StampBlockInput {
	bundle: CartographyRunBundle;
	utmZoneLabel: string;
	visualBasemapSource: BuildCartographicPlateHtmlInput['visualBasemapSource'];
	emittedAt: Date;
	qrSvg: string;
	widthPct: string;
	// Textos do usuário já passados por escapeHtmlStrict
	safe: {
		protocol: string;
		extRef: string;
		t0Ids: string;
		t1Ids: string;
		engine: string;
		issuer: string;
		fingerprint: string;
		observations: string;
	};
}

// Bloco 4 do rodapé: carimbo técnico, cenas usadas, emissor e QR code da cadeia de custódia
function buildStampBlockHtml(input: StampBlockInput): string {
	const { bundle, utmZoneLabel, visualBasemapSource, emittedAt, qrSvg, widthPct, safe } = input;
	return `
<div class="footer-block" style="width:${widthPct}%;">
  <div class="block-title">Carimbo Técnico &amp; Cadeia de Custódia</div>
  <div class="stamp-grid">
    <div class="stamp-meta">
      <div><strong>${SUPPORT_MATERIAL_NOTE}</strong> · <strong>Protocolo:</strong> <span class="mono">${safe.protocol} (v${bundle.version})</span> · <strong>Ref:</strong> ${safe.extRef}</div>
      <div><strong>Referencial:</strong> SIRGAS 2000 / UTM ${utmZoneLabel} (EPSG:${bundle.utmSrid})</div>
      <div><strong>Cena T0:</strong> <span class="mono">${safe.t0Ids}</span> (${formatIsoToUtcCompact(bundle.t0AcquiredAt)}, ${formatPctPtBr(bundle.t0CloudPctAoi)}% nuvem)</div>
      <div><strong>Cena T1:</strong> <span class="mono">${safe.t1Ids}</span> (${formatIsoToUtcCompact(bundle.t1AcquiredAt)}, ${formatPctPtBr(bundle.t1CloudPctAoi)}% nuvem)</div>
      ${visualBasemapSource?.isHiRes ? `<div><strong>Mosaico Visual PDF:</strong> ${escapeHtmlStrict(visualBasemapSource.t0Label)} / ${escapeHtmlStrict(visualBasemapSource.t1Label)}</div>` : ''}
      <div><strong>Parâmetros / Motor:</strong> ${safe.engine}</div>
      <div><strong>Emissor:</strong> ${safe.issuer} · <strong>Emissão:</strong> ${formatIsoToUtcCompact(emittedAt)}</div>
      <div><strong>Fingerprint Dados:</strong> <span class="mono">${safe.fingerprint.slice(0, 24)}…</span></div>
      ${safe.observations ? `<div class="obs-box"><strong>Obs.:</strong> ${safe.observations}</div>` : ''}
    </div>
    <div class="qr-box">
      ${qrSvg}
      <div class="qr-caption">SHA-256 Dados<br/>${safe.fingerprint.slice(0, 12)}</div>
    </div>
  </div>
</div>`;
}

// Spec Parte II - Seções 1, 6 e 7: Template HTML/CSS milimétrico 100% offline para Playwright 300 DPI
export async function buildCartographicPlateHtml(
	input: BuildCartographicPlateHtmlInput,
): Promise<string> {
	const {
		bundle,
		frame,
		paperFormat,
		t0PanelSvg,
		t1PanelSvg,
		ibgeInsetSvg,
		issuer,
		observations,
		visualBasemapSource,
		datasetFingerprintSha256,
		emittedAt,
	} = input;

	const layout = frame.layout;
	const isA3 = paperFormat === 'A3';
	const totalAoi = bundle.aoiAreaHa > 0 ? bundle.aoiAreaHa : 1;
	const pctOf = (ha: number) => Math.min(100, (ha / totalAoi) * 100);
	const cloudPct = pctOf(bundle.cloudMaskedHa);
	const visibilityCompromised = cloudPct > 50;

	const scaleBarSpec = computeGraphicScaleBar(frame.scaleDenominator, paperFormat);
	const scaleBarSvg = renderGraphicScaleBarSvg(scaleBarSpec);
	const northArrowSvg = renderTrueNorthArrowSvg(isA3 ? 13.0 : 9.5);

	const qrPayload = `SICAM - ${bundle.protocolCode} - v${bundle.version} - ${datasetFingerprintSha256}`;
	const qrSvg = await generateOfflineQrCodeSvg(qrPayload);

	const pctWidths = layout.footerBlocksMm.map((w) => ((w / layout.frameWidthMm) * 100).toFixed(4));

	const municipalitiesLabel =
		bundle.intersectedMunicipalities.length > 0
			? bundle.intersectedMunicipalities.map((m) => `${m.name}/${m.ufCode}`).join(', ')
			: bundle.primaryMunicipalityName && bundle.stateUf
				? `${bundle.primaryMunicipalityName}/${bundle.stateUf}`
				: 'Território SIRGAS 2000 (sem malha IBGE local)';

	// Como nas cartas de campo, o centroide informado é o do dano quando ele está marcado
	const centroid = bundle.damage
		? { label: 'Centroide do dano', lonLat: bundle.damage.centroidLonLat, utm: bundle.damage.centroidUtm }
		: { label: 'Centroide', lonLat: bundle.aoiCentroidLonLat, utm: bundle.aoiCentroidUtm };
	const centerDmsLat = formatDmsCoordinate(centroid.lonLat[1], 'lat');
	const centerDmsLon = formatDmsCoordinate(centroid.lonLat[0], 'lon');
	const lotLegend = bundle.damage
		? `<div class="legend-row"><span class="swatch swatch-damage"></span><span>Dano ambiental de ${formatAreaPtBr(bundle.damage.areaHa, 4)} hectares</span></div>
              <div class="legend-row"><span class="swatch swatch-lot"></span><span>${LOT_LEGEND_LABEL}</span></div>`
		: `<div class="legend-row"><span class="swatch swatch-aoi"></span><span>Perímetro da Área de Interesse (AOI)</span></div>`;
	const referenceLegend = bundle.referencePoint
		? `<div class="legend-row"><span class="swatch swatch-ref"></span><span>${REFERENCE_LEGEND_LABEL}</span></div>`
		: '';
	const utmZoneLabel =
		bundle.utmSrid >= 31977
			? `${bundle.utmSrid - 31960}S`
			: `${bundle.utmSrid - 31954}N`;

	const sanitizedTitle = escapeHtmlStrict(bundle.title);
	const sanitizedProtocol = escapeHtmlStrict(bundle.protocolCode);
	const sanitizedExtRef = bundle.externalRef ? escapeHtmlStrict(bundle.externalRef) : '-';
	const sanitizedMun = escapeHtmlStrict(municipalitiesLabel);
	const sanitizedObs = observations ? escapeHtmlStrict(observations.trim()) : '';
	const sanitizedIssuer = escapeHtmlStrict(`${issuer.fullName} (${issuer.registrationCode})`);
	const sanitizedT0Ids = escapeHtmlStrict(bundle.t0ItemIds.join(', '));
	const sanitizedT1Ids = escapeHtmlStrict(bundle.t1ItemIds.join(', '));
	const sanitizedEngine = escapeHtmlStrict(
		`${bundle.presetName}${bundle.isCustomParams ? ' [CUSTOM]' : ' [PADRÃO]'} · ${bundle.engineVersion}`,
	);
	const sanitizedFingerprint = escapeHtmlStrict(datasetFingerprintSha256);

	return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Carta-Imagem ${sanitizedProtocol} v${bundle.version}</title>
  <style>
${buildPlateCss(layout, isA3)}
  </style>
</head>
<body>
  <div class="sheet">
    <div class="frame">
      <!-- FAIXA SUPERIOR -->
      <header class="header-band">
        ${brandHeaderHtml(input.brand, 7.2)}
        <div class="header-left" style="flex:1">
          <div class="header-kicker">SICAM - Sistema de Carta-Imagem e Análise Multitemporal (SIRGAS 2000)</div>
          <div class="header-title">CARTA-IMAGEM COMPARATIVA: ${sanitizedTitle}</div>
        </div>
        <div class="header-right">
          <div class="protocol-badge">${sanitizedProtocol} · v${bundle.version}</div>
          <div class="protocol-sub">${sanitizedMun} · Escala ${formatScaleRatio(frame.scaleDenominator)}</div>
        </div>
      </header>

      <!-- FAIXA CENTRAL: QUADROS SINCRONIZADOS T0 E T1 -->
      <section class="panels-band">
        <div class="panel-wrapper">
          <div class="panel-banner">
            <span class="tag-t0">T0 - CENÁRIO ANTERIOR: ${formatDatePtBr(bundle.t0AcquiredAt)}</span>
            <span>${escapeHtmlStrict(visualBasemapSource?.t0Label ?? PROVIDER_LABELS[bundle.t0Provider])}</span>
          </div>
          ${t0PanelSvg}
        </div>
        <div class="panel-wrapper">
          <div class="panel-banner">
            <span class="tag-t1">T1 - CENÁRIO ALVO: ${formatDatePtBr(bundle.t1AcquiredAt)}</span>
            <span>${escapeHtmlStrict(visualBasemapSource?.t1Label ?? PROVIDER_LABELS[bundle.t1Provider])}</span>
          </div>
          ${t1PanelSvg}
        </div>
      </section>

      <!-- FAIXA INFERIOR: 4 BLOCOS TÉCNICOS -->
      <footer class="footer-band">
        ${buildLegendBlockHtml({ lotLegend, referenceLegend, scaleLabel: formatScaleRatio(frame.scaleDenominator), paperFormat, scaleBarSvg, northArrowSvg, widthPct: pctWidths[0]! })}
      ${buildLocationBlockHtml({ ibgeInsetSvg, centroidLabel: centroid.label, centerDmsLat, centerDmsLon, utmZoneLabel, centroidUtm: centroid.utm, widthPct: pctWidths[1]! })}
      ${buildAreasBlockHtml({ bundle, visibilityCompromised, widthPct: pctWidths[2]! })}
      ${buildStampBlockHtml({
				bundle,
				utmZoneLabel,
				visualBasemapSource,
				emittedAt,
				qrSvg,
				widthPct: pctWidths[3]!,
				safe: {
					protocol: sanitizedProtocol,
					extRef: sanitizedExtRef,
					t0Ids: sanitizedT0Ids,
					t1Ids: sanitizedT1Ids,
					engine: sanitizedEngine,
					issuer: sanitizedIssuer,
					fingerprint: sanitizedFingerprint,
					observations: sanitizedObs,
				},
			})}
      </footer>
    </div>
  </div>
  ${buildPlateAnnexPages({ bundle, paperFormat, fingerprint: datasetFingerprintSha256 }).join('\n')}
</body>
</html>`;
}
