// Catálogo das camadas públicas do GeoServer da SEDAM/RO usadas nos cruzamentos legais.
// Só pedimos ao servidor geometria, número e data: campos com nomes de pessoas ficam de fora.

export interface LegalLayer {
	key: string;
	// Nome mostrado na carta
	label: string;
	typeName: string;
	geometryField: string;
	referenceField: string | null;
	dateField: string | null;
	// Filtro para trazer só Rondônia nas camadas nacionais
	filter: string | null;
	// Necessário para paginar camadas sem chave primária
	sortBy: string | null;
}

export const LEGAL_LAYERS: readonly LegalLayer[] = [
	{
		key: 'embargo_estadual',
		label: 'Embargo estadual (SEDAM)',
		typeName: 'copam:embargos_ativos_mv_public',
		geometryField: 'geom',
		referenceField: 'num_embarg',
		dateField: 'data',
		filter: null,
		sortBy: null,
	},
	{
		key: 'embargo_ibama',
		label: 'Embargo IBAMA',
		typeName: 'ibama:vw_ibama_embargos_publico',
		geometryField: 'geometry',
		referenceField: 'num_tad',
		dateField: 'dat_embarg',
		filter: "sigla_uf='RO'",
		sortBy: 'seq_tad',
	},
	{
		key: 'embargo_icmbio',
		label: 'Embargo ICMBio',
		typeName: 'icmbio:vw_icmbio_embargos_publico',
		geometryField: 'geometry',
		referenceField: 'numero_emb',
		dateField: 'data',
		filter: "uf='RO'",
		sortBy: 'ogc_fid',
	},
	{
		key: 'uc_federal',
		label: 'Unidade de conservação federal',
		typeName: 'icmbio:limites_ucs_federais',
		geometryField: 'geom',
		referenceField: 'nomeuc',
		dateField: null,
		filter: "ufabrang LIKE '%RO%'",
		sortBy: null,
	},
	{
		key: 'uc_estadual',
		label: 'Unidade de conservação estadual',
		typeName: 'cogeo:vw_uc_estadual',
		geometryField: 'geom',
		referenceField: 'nome',
		dateField: null,
		filter: null,
		sortBy: null,
	},
	{
		key: 'uc_municipal',
		label: 'Unidade de conservação municipal',
		typeName: 'cogeo:vw_uc_municipal',
		geometryField: 'geom',
		referenceField: 'nome',
		dateField: null,
		filter: null,
		sortBy: null,
	},
	{
		key: 'terra_indigena',
		label: 'Terra indígena',
		typeName: 'funai:tis_poligonais',
		geometryField: 'geometry',
		referenceField: 'terrai_nome',
		dateField: null,
		filter: "uf_sigla LIKE '%RO%'",
		sortBy: null,
	},
	{
		key: 'autorizacao_supressao',
		label: 'Autorização de supressão (CODEF)',
		typeName: 'codef:vw_areas_codef_asv',
		geometryField: 'geom',
		referenceField: null,
		dateField: null,
		filter: null,
		sortBy: null,
	},
];
