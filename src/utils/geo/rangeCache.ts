// Guarda na memória os pedaços de arquivos GeoTIFF já baixados. O mesmo arquivo é aberto várias vezes numa análise
// (nuvem, fumaça, mata, comparação), e os arquivos dos catálogos não mudam: o que já veio não precisa vir de novo.
import { env } from '../../config/env.js';

export interface CachedRange {
	bytes: Uint8Array;
	// Tamanho do arquivo inteiro, que o leitor usa para não pedir além do fim
	fileSize: number;
}

export class RangeCache {
	// A ordem do Map é a ordem de uso: o primeiro é o usado há mais tempo, e é o que sai quando falta espaço
	private readonly entries = new Map<string, { range: Promise<CachedRange | null>; size: number }>();
	private totalBytes = 0;

	constructor(private readonly maxBytes: number) {}

	// `download` devolve null quando a resposta não serve para guardar (o servidor não mandou um pedaço do arquivo)
	load(key: string, download: () => Promise<CachedRange | null>): Promise<CachedRange | null> {
		const known = this.entries.get(key);
		if (known) {
			this.entries.delete(key);
			this.entries.set(key, known);
			return known.range;
		}
		const entry = { range: download(), size: 0 };
		this.entries.set(key, entry);
		entry.range.then(
			(range) => {
				if (!range) {
					this.entries.delete(key);
					return;
				}
				entry.size = range.bytes.byteLength;
				this.totalBytes += entry.size;
				this.evict();
			},
			() => this.entries.delete(key),
		);
		return entry.range;
	}

	private evict(): void {
		for (const [key, entry] of this.entries) {
			if (this.totalBytes <= this.maxBytes) {
				return;
			}
			this.entries.delete(key);
			this.totalBytes -= entry.size;
		}
	}
}

// Desligado com tamanho zero e nos testes, em que o mesmo endereço serve arquivos diferentes
export function rangeCacheFor(nodeEnv: string, sizeMb: number): RangeCache | null {
	return nodeEnv === 'test' || sizeMb === 0 ? null : new RangeCache(sizeMb * 1024 * 1024);
}

// Um só por processo
export const sharedRangeCache = rangeCacheFor(env.NODE_ENV, env.SCENE_CACHE_MB);
