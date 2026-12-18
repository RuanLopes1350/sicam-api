import { describe, expect, it } from 'vitest';
import {
	buildDeterministicZipBuffer,
	extractZipEntriesFromBuffer,
} from '../src/utils/geo/cartography/manifestAndZipBuilder.js';

const EMITTED_AT = new Date('2026-12-17T12:00:00Z');

// Posições dos campos do ZIP que os testes adulteram
const EOCD_SIGNATURE = 0x06054b50;

async function sampleZip(): Promise<Buffer> {
	const { zipBuffer } = await buildDeterministicZipBuffer(
		[
			{ path: 'b.txt', buffer: Buffer.from('conteúdo de teste do arquivo b, repetido repetido repetido') },
			{ path: 'a.txt', buffer: Buffer.from('a') },
			{ path: 'pasta/', buffer: Buffer.alloc(0) },
		],
		EMITTED_AT,
	);
	return zipBuffer;
}

// Acha o início do diretório central e o primeiro cabeçalho dele
function locate(zip: Buffer): { eocd: number; central: number } {
	let eocd = zip.byteLength - 22;
	while (zip.readUInt32LE(eocd) !== EOCD_SIGNATURE) eocd--;
	return { eocd, central: zip.readUInt32LE(eocd + 16) };
}

describe('empacotamento e leitura do ZIP', () => {
	it('ida e volta: ordena por caminho, ignora pastas e confere hash e tamanho', async () => {
		const zip = await sampleZip();

		const entries = extractZipEntriesFromBuffer(zip);

		expect([...entries.keys()]).toEqual(['a.txt', 'b.txt']);
		expect(entries.get('a.txt')!.buffer.toString()).toBe('a');
		expect(entries.get('b.txt')!.sizeBytes).toBeGreaterThan(30);
		expect(entries.get('a.txt')!.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it('o mesmo conteúdo gera sempre o mesmo ZIP', async () => {
		const [first, second] = await Promise.all([sampleZip(), sampleZip()]);

		expect(first.equals(second)).toBe(true);
	});

	it('recusa arquivo pequeno demais e arquivo sem assinatura de fim', () => {
		expect(() => extractZipEntriesFromBuffer(Buffer.alloc(10))).toThrow('tamanho inferior');
		expect(() => extractZipEntriesFromBuffer(Buffer.alloc(100))).toThrow('EOCD');
	});

	it('recusa ZIP64', async () => {
		const zip = await sampleZip();
		const { eocd } = locate(zip);
		zip.writeUInt32LE(0xffffffff, eocd + 16);

		expect(() => extractZipEntriesFromBuffer(zip)).toThrow('ZIP64');
	});

	it('recusa cabeçalho do diretório central e cabeçalho local adulterados', async () => {
		const brokenCentral = await sampleZip();
		brokenCentral.writeUInt32LE(0, locate(brokenCentral).central);
		expect(() => extractZipEntriesFromBuffer(brokenCentral)).toThrow('Central Directory inválido no índice 0');

		const brokenLocal = await sampleZip();
		const { central } = locate(brokenLocal);
		brokenLocal.writeUInt32LE(0, brokenLocal.readUInt32LE(central + 42));
		expect(() => extractZipEntriesFromBuffer(brokenLocal)).toThrow("Cabeçalho Local inválido para entrada 'a.txt'");
	});

	it('recusa método de compressão desconhecido e tamanho divergente', async () => {
		const unknownMethod = await sampleZip();
		unknownMethod.writeUInt16LE(12, locate(unknownMethod).central + 10);
		expect(() => extractZipEntriesFromBuffer(unknownMethod)).toThrow('Método de compressão ZIP não suportado (12)');

		const wrongSize = await sampleZip();
		wrongSize.writeUInt32LE(999, locate(wrongSize).central + 24);
		expect(() => extractZipEntriesFromBuffer(wrongSize)).toThrow("Tamanho descompactado divergente em 'a.txt'");
	});

	it('lê entrada sem compressão (método 0) de um ZIP montado à mão', () => {
		const name = Buffer.from('s.txt');
		const data = Buffer.from('oi');

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(name.length, 26);
		const localPart = Buffer.concat([local, name, data]);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0, 10);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(0, 42);
		const centralPart = Buffer.concat([central, name]);

		const end = Buffer.alloc(22);
		end.writeUInt32LE(EOCD_SIGNATURE, 0);
		end.writeUInt16LE(1, 10);
		end.writeUInt32LE(localPart.length, 16);

		const entries = extractZipEntriesFromBuffer(Buffer.concat([localPart, centralPart, end]));

		expect(entries.get('s.txt')!.buffer.toString()).toBe('oi');
	});
});
