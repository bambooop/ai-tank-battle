import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';

const [, , tool, ...args] = process.argv;

const localNm = resolve('node_modules');
const cacheNm = join(homedir(), '.cache', 'ai-tank-battle-deps', 'node_modules');
const nm = existsSync(join(localNm, 'vite')) ? localNm : cacheNm;

if (!existsSync(nm)) {
  console.error(`Dependencies not found in:\n  - ${localNm}\n  - ${cacheNm}\nRun npm install first.`);
  process.exit(1);
}

const toolMap = {
  vite: join(nm, 'vite', 'bin', 'vite.js'),
  tsc: join(nm, 'typescript', 'bin', 'tsc'),
  vitest: join(nm, 'vitest', 'vitest.mjs'),
  tsx: join(nm, 'tsx', 'dist', 'cli.mjs'),
};

const entry = toolMap[tool];
if (!entry) {
  console.error(`Unknown tool: ${tool}`);
  process.exit(1);
}

const env = {
  ...process.env,
  NODE_PATH: process.env.NODE_PATH ? `${nm}:${process.env.NODE_PATH}` : nm,
};

const res = spawnSync(process.execPath, [entry, ...args], {
  stdio: 'inherit',
  env,
});

process.exit(res.status ?? 1);
