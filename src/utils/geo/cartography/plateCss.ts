// Folha de estilo da carta-imagem (PDF 300 DPI). Todas as medidas vêm do layout travado em milímetros.
import { DAMAGE_COLOR, LOT_COLOR, REFERENCE_COLOR } from './annotationStyle.js';
import { ANNEX_CSS } from './plateAnnex.js';
import type { LockedCartographicFrame } from './scaleAndLayout.js';

// A4 usa fontes e espaços menores que A3 (fator 0,76 nas fontes)
const A4_FONT_SCALE = 0.76;

export function buildPlateCss(layout: LockedCartographicFrame['layout'], isA3: boolean): string {
	const presetFontScale = isA3 ? 1 : A4_FONT_SCALE;
	// Converte um tamanho de fonte do A3 para o tamanho do papel em uso
	const px = (pt: number) => (pt * presetFontScale).toFixed(2);

	return `    @page {
      size: ${layout.sheetWidthMm}mm ${layout.sheetHeightMm}mm;
      margin: 0;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    html, body {
      width: ${layout.sheetWidthMm}mm;
      background: #FFFFFF;
      color: #0F172A;
      font-family: 'Liberation Sans', 'DejaVu Sans', sans-serif;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .sheet {
      width: ${layout.sheetWidthMm}mm;
      height: ${layout.sheetHeightMm}mm;
      padding: ${layout.pageMarginMm}mm;
      background: #FFFFFF;
      overflow: hidden;
    }
    .frame {
      width: ${layout.frameWidthMm}mm;
      height: ${layout.frameHeightMm}mm;
      outline: 0.45mm solid #0F172A;
      outline-offset: -0.45mm;
      box-shadow: inset 0 0 0 0.90mm #FFFFFF, inset 0 0 0 1.15mm #334155;
      padding: 0.5mm;
      display: flex;
      flex-direction: column;
      background: #FFFFFF;
    }
    .header-band {
      height: ${layout.headerHeightMm - 0.5}mm;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 ${isA3 ? '4mm' : '3mm'};
      background: #0F172A;
      color: #F8FAFC;
      border-bottom: 0.35mm solid #1E293B;
      margin-bottom: ${layout.gap1Mm}mm;
    }
    .header-left {
      display: flex;
      flex-direction: column;
      gap: 0.5mm;
      min-width: 0;
    }
    .header-kicker {
      font-size: ${px(7.2)}pt;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #93C5FD;
      font-weight: 700;
    }
    .header-title {
      font-size: ${px(11.5)}pt;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: ${isA3 ? '280mm' : '195mm'};
    }
    .header-right {
      text-align: right;
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
      flex-shrink: 0;
    }
    .protocol-badge {
      font-size: ${px(10.5)}pt;
      font-weight: 700;
      color: #FDE047;
    }
    .protocol-sub {
      font-size: ${px(7.0)}pt;
      color: #CBD5E1;
    }
    .panels-band {
      height: ${layout.panelsRowHeightMm}mm;
      display: flex;
      flex-direction: row;
      gap: ${layout.panelGapMm}mm;
      margin-bottom: ${layout.gap2Mm}mm;
    }
    .panel-wrapper {
      width: ${layout.panelOuterWidthMm - 0.5}mm;
      height: ${layout.panelsRowHeightMm}mm;
      position: relative;
      border: 0.25mm solid #334155;
      background: #FFFFFF;
      overflow: hidden;
    }
    .panel-banner {
      position: absolute;
      top: 0.8mm;
      left: ${layout.gridGutterMm}mm;
      right: ${layout.gridGutterMm}mm;
      display: flex;
      justify-content: space-between;
      font-size: ${px(7.0)}pt;
      font-weight: 700;
      color: #0F172A;
      z-index: 2;
      pointer-events: none;
    }
    .panel-banner span.tag-t0 {
      color: #1D4ED8;
    }
    .panel-banner span.tag-t1 {
      color: #B91C1C;
    }
    .footer-band {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: row;
      border-top: 0.35mm solid #0F172A;
      background: #FFFFFF;
    }
    .footer-block {
      height: 100%;
      padding: ${isA3 ? '2.2mm 2.6mm' : '1.5mm 1.8mm'};
      border-right: 0.25mm solid #334155;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
    }
    .footer-block:last-child {
      border-right: none;
    }
    .block-title {
      font-size: ${px(7.2)}pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #0F172A;
      border-bottom: 0.2mm solid #CBD5E1;
      padding-bottom: 0.7mm;
      margin-bottom: 1.0mm;
    }
    .legend-grid {
      display: flex;
      flex-direction: column;
      gap: ${isA3 ? '1.3mm' : '0.8mm'};
    }
    .legend-row {
      display: flex;
      align-items: center;
      gap: 1.8mm;
      font-size: ${px(6.8)}pt;
    }
    .swatch {
      width: ${isA3 ? '5.5mm' : '4.0mm'};
      height: ${isA3 ? '3.0mm' : '2.2mm'};
      flex-shrink: 0;
      border: 0.2mm solid #1E293B;
    }
    .swatch-aoi {
      background: #FFD600;
      border: 0.45mm solid #000000;
    }
    .damage-line { font-size: ${px(8)}pt; border: 0.5mm solid ${DAMAGE_COLOR}; padding: 0.6mm 1.2mm; margin-bottom: 0.6mm; }
    .lot-line, .auto-title { font-size: ${px(6.6)}pt; margin-bottom: 0.4mm; }
    .auto-title { font-weight: 700; }
    .auto-note { font-size: ${px(5.6)}pt; color: #475569; margin-top: 0.4mm; line-height: 1.15; }
    .unreviewed-note { color: #92400e; }
    .swatch-damage { background: #FFFFFF; border: 0.55mm solid ${DAMAGE_COLOR}; }
    .swatch-lot { background: #FFFFFF; border: 0.45mm dashed ${LOT_COLOR}; }
    .swatch.swatch-ref { width: ${isA3 ? '3.0mm' : '2.2mm'}; margin: 0 ${isA3 ? '1.25mm' : '0.9mm'}; border-radius: 50%; background: ${REFERENCE_COLOR}; }
    .swatch-def {
      background: repeating-linear-gradient(45deg, rgba(211,47,47,0.55), rgba(211,47,47,0.55) 1px, rgba(183,28,28,0.85) 1px, rgba(183,28,28,0.85) 2px);
      border-color: #B71C1C;
    }
    .swatch-deg {
      background: rgba(245,124,0,0.45);
      border-color: #E65100;
    }
    .swatch-reg {
      background: rgba(0,200,83,0.40);
      border-color: #00E676;
    }
    .swatch-cloud {
      background: rgba(148,163,184,0.45);
      border-color: #64748B;
    }
    .scale-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 2mm;
      margin-top: 1mm;
      padding-top: 1mm;
      border-top: 0.15mm solid #E2E8F0;
    }
    .scale-numeric {
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
      font-size: ${px(8.0)}pt;
      font-weight: 700;
      color: #0F172A;
    }
    .inset-container {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 0;
    }
    .inset-coords {
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
      font-size: ${px(6.1)}pt;
      color: #334155;
      line-height: 1.3;
      margin-top: 0.8mm;
    }
    table.quant-table {
      width: 100%;
      border-collapse: collapse;
      font-size: ${px(6.6)}pt;
    }
    table.quant-table th {
      background: #F1F5F9;
      color: #0F172A;
      text-align: left;
      padding: ${isA3 ? '0.9mm 1.2mm' : '0.5mm 0.8mm'};
      border-bottom: 0.2mm solid #64748B;
      font-weight: 700;
    }
    table.quant-table th.num,
    table.quant-table td.num {
      text-align: right;
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
    }
    table.quant-table td {
      padding: ${isA3 ? '0.8mm 1.2mm' : '0.3mm 0.8mm'};
      border-bottom: 0.12mm solid #E2E8F0;
    }
    .warnings-stack {
      display: flex;
      flex-direction: column;
      gap: 0.8mm;
      margin-top: 0.8mm;
    }
    .warn-pill {
      font-size: ${px(6.0)}pt;
      font-weight: 700;
      padding: 0.6mm 1.2mm;
      border-radius: 0.6mm;
      text-align: center;
    }
    .warn-cloud {
      background: #FEE2E2;
      color: #991B1B;
      border: 0.2mm solid #DC2626;
    }
    .warn-season {
      background: #FEF3C7;
      color: #92400E;
      border: 0.2mm solid #D97706;
    }
    .stamp-grid {
      display: grid;
      grid-template-columns: 1fr ${isA3 ? '21mm' : '15mm'};
      gap: 2mm;
      height: 100%;
      align-items: start;
    }
    .stamp-meta {
      font-size: ${px(6.1)}pt;
      line-height: 1.32;
      color: #1E293B;
      display: flex;
      flex-direction: column;
      gap: ${isA3 ? '0.65mm' : '0.4mm'};
      overflow: hidden;
    }
    .stamp-meta strong {
      color: #0F172A;
    }
    .mono {
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
    }
    .qr-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-start;
      gap: 0.8mm;
    }
    .qr-box svg {
      width: ${isA3 ? '19mm' : '13.5mm'};
      height: ${isA3 ? '19mm' : '13.5mm'};
      border: 0.2mm solid #CBD5E1;
    }
    .qr-caption {
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace;
      font-size: ${px(5.2)}pt;
      color: #475569;
      text-align: center;
      word-break: break-all;
    }
    .obs-box {
      margin-top: 0.6mm;
      padding: 0.8mm 1.2mm;
      background: #F8FAFC;
      border-left: 0.5mm solid #334155;
      font-size: ${px(5.8)}pt;
      color: #334155;
      max-height: ${isA3 ? '11mm' : '7.5mm'};
      overflow: hidden;
    }
${ANNEX_CSS}`;
}
