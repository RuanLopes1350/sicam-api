// Validação e formatação de CPF e CNPJ (inclusive o CNPJ alfanumérico, emitido desde julho de 2026).
// Os valores são dados pessoais: nunca os registre em log nem em metadados de auditoria.

// Valor de cada caractere no cálculo do dígito verificador: código ASCII - 48 ('0' = 0, 'A' = 17)
function charValue(ch: string): number {
	return ch.charCodeAt(0) - 48;
}

function checkDigit(base: string, weights: readonly number[]): number {
	let sum = 0;
	for (let i = 0; i < base.length; i++) sum += charValue(base[i]!) * weights[i]!;
	const rest = sum % 11;
	return rest < 2 ? 0 : 11 - rest;
}

const CPF_WEIGHTS_1 = [10, 9, 8, 7, 6, 5, 4, 3, 2];
const CPF_WEIGHTS_2 = [11, ...CPF_WEIGHTS_1];
const CNPJ_WEIGHTS_1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS_2 = [6, ...CNPJ_WEIGHTS_1];

function hasValidCheckDigits(value: string, w1: readonly number[], w2: readonly number[]): boolean {
	const size = w1.length;
	return (
		checkDigit(value.slice(0, size), w1) === charValue(value[size]!) &&
		checkDigit(value.slice(0, size + 1), w2) === charValue(value[size + 1]!)
	);
}

/** Devolve o CPF ou CNPJ formatado, ou null quando o documento é inválido. */
export function normalizeCpfCnpj(input: string): string | null {
	const raw = input.replace(/[.\-/\s]/g, '').toUpperCase();
	// Sequências repetidas (000..., 111...) passam no cálculo, mas não são documentos válidos
	if (/^(.)\1+$/.test(raw)) return null;

	if (/^\d{11}$/.test(raw)) {
		if (!hasValidCheckDigits(raw, CPF_WEIGHTS_1, CPF_WEIGHTS_2)) return null;
		return raw.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
	}
	if (/^[0-9A-Z]{12}\d{2}$/.test(raw)) {
		if (!hasValidCheckDigits(raw, CNPJ_WEIGHTS_1, CNPJ_WEIGHTS_2)) return null;
		return raw.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
	}
	return null;
}

/** Oculta o começo e o fim do CPF. CNPJ identifica pessoa jurídica e é mantido. */
export function maskDocument(document: string): string {
	const cpf = /^\d{3}\.(\d{3}\.\d{3})-\d{2}$/.exec(document);
	return cpf ? `***.${cpf[1]}-**` : document;
}
