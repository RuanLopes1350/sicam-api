import { describe, expect, it } from 'vitest';
import { maskDocument, normalizeCpfCnpj } from '../src/utils/validation/documentValidation.js';

// Documentos fictícios, usados apenas para exercitar os dígitos verificadores
describe('CPF e CNPJ do responsável', () => {
	it('formata documentos válidos, com ou sem pontuação', () => {
		expect(normalizeCpfCnpj('52998224725')).toBe('529.982.247-25');
		expect(normalizeCpfCnpj(' 529.982.247-25 ')).toBe('529.982.247-25');
		expect(normalizeCpfCnpj('11222333000181')).toBe('11.222.333/0001-81');
	});

	it('aceita o CNPJ alfanumérico (exemplo oficial da Receita Federal)', () => {
		expect(normalizeCpfCnpj('12.abc.345/01de-35')).toBe('12.ABC.345/01DE-35');
	});

	it('recusa dígito errado, sequência repetida e tamanho inválido', () => {
		for (const bad of ['52998224724', '11222333000180', '12ABC34501DE36', '11111111111', '00000000000000', '123', '']) {
			expect(normalizeCpfCnpj(bad), bad).toBeNull();
		}
	});

	it('mascara o CPF e mantém o CNPJ', () => {
		expect(maskDocument('529.982.247-25')).toBe('***.982.247-**');
		expect(maskDocument('11.222.333/0001-81')).toBe('11.222.333/0001-81');
	});
});
