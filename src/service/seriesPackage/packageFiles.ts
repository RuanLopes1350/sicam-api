// Lista dos arquivos que entram no .zip, na ordem em que foram adicionados.
import type { PackageFile } from './packageTypes.js';

export function createFileCollector() {
	const files: PackageFile[] = [];

	function add(path: string, buffer: Buffer, mimeType = 'image/png'): void {
		files.push({ path, buffer, mimeType });
	}

	// PNG e, logo depois, o world file (.pgw) com o mesmo nome, para abrir georreferenciado em SIG
	function addPngWithWorldFile(pngPath: string, png: Buffer, worldFile: string): void {
		add(pngPath, png);
		add(pngPath.replace(/\.png$/, '.pgw'), Buffer.from(worldFile), 'text/plain');
	}

	return { files, add, addPngWithWorldFile };
}

export type FileCollector = ReturnType<typeof createFileCollector>;
