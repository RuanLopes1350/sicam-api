import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWorkDirArg, readJson, writeJson } from '../src/scripts/phase4/workDir.js';

describe('pasta de trabalho da Fase 4', () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	it('usa a pasta do argumento ou, sem ele, referencia-fase4 na pasta pessoal', () => {
		expect(parseWorkDirArg(['--dir=/tmp/x'])).toBe('/tmp/x');
		expect(parseWorkDirArg(['--outro'])).toBe(path.join(os.homedir(), 'referencia-fase4'));
	});

	it('grava JSON criando as pastas que faltam e relê o mesmo conteúdo', async () => {
		const base = await mkdtemp(path.join(os.tmpdir(), 'fase4-'));
		dirs.push(base);
		const file = path.join(base, 'a', 'b', 'dados.json');

		await writeJson(file, { id: 'x', lista: [1, 2, 3] });

		expect(await readJson(file)).toEqual({ id: 'x', lista: [1, 2, 3] });
	});
});
