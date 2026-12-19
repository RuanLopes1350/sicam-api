// Tipos da Fase 4: rótulos públicos de desmatamento e o recorte (chip) medido em cada amostra.

export interface GeoJsonGeometry {
	type: 'Polygon' | 'MultiPolygon';
	coordinates: unknown;
}

// Um polígono de desmatamento de uma base pública (só geometria, ano e datas: nada de proprietário ou processo)
export interface LabelPolygon {
	id: string;
	// Ano PRODES (agosto do ano anterior a julho do ano)
	year: number;
	// Data da imagem em que o polígono foi detectado (aaaa-mm-dd), quando a base informa
	imageDate: string | null;
	areaHa: number;
	// SIRGAS 2000 (EPSG:4674)
	geometry: GeoJsonGeometry;
}

export type SampleSplit = 'train' | 'test';

// Faixas de tamanho em hectares: o PRODES só mapeia a partir de 6,25 ha
export type SizeStratum = '6-10 ha' | '10-20 ha' | '20-50 ha' | '50 ha ou mais';

export interface ChipSpec {
	id: string;
	// "positive" tem desmatamento de referência; "negative" é mata estável (mede falso alarme)
	kind: 'positive' | 'negative';
	split: SampleSplit;
	stratum: SizeStratum | null;
	// Ano do evento (PRODES); nulo nos negativos
	year: number | null;
	// Data da imagem em que o evento foi detectado
	imageDate: string | null;
	// Centro do recorte, [lon, lat] em SIRGAS 2000
	center: [number, number];
	sideM: number;
	utmSrid: number;
	// Id do polígono de referência (positivos)
	labelId: string | null;
}
