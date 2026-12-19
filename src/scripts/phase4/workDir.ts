// Pasta de trabalho da Fase 4 (fora do repositório): rótulos, amostra, imagens guardadas e resultados.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function parseWorkDirArg(argv: readonly string[]): string {
	const arg = argv.find((item) => item.startsWith('--dir='));
	return arg ? arg.slice('--dir='.length) : path.join(os.homedir(), 'referencia-fase4');
}

export async function writeJson(file: string, value: unknown): Promise<void> {
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(value));
}

export async function readJson<T>(file: string): Promise<T> {
	return JSON.parse(await readFile(file, 'utf8')) as T;
}
