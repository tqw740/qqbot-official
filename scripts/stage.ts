/**
 * Builds `build/cortico/` from `vendor/cortico/` with only the `console` World and
 * `cormini` Persona needed by qqbot-official, plus Cortico's compiled WebUI assets.
 * The legacy OneBot `src/worlds/qq` is dropped because qqbot-official provides its own
 * QQ Open Platform API v2 World under `src/qq-official/`.
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const VENDOR = join(ROOT, 'vendor', 'cortico');
const OUT = join(ROOT, 'build', 'cortico');

if (!existsSync(join(VENDOR, 'src', 'core'))) {
  console.error('vendor/cortico is missing src/core');
  process.exit(1);
}

const DROP = new Set([
  '.git', '.github', 'node_modules', 'dist', 'tests', 'docs', 'scratch', 'deprecated', 'deployments', 'extensions',
  'runtime', 'templates', 'patches', 'scripts', 'bin', 'CortiV-DataAnalysis', 'assets',
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.web.json', 'vitest.config.ts', 'start.bat', 'start.sh',
  'AGENTS.md', 'CLAUDE.md', 'CODE_OF_CONDUCT.md', 'CONTRIBUTING.md', 'SECURITY.md', '.env', '.gitignore', '.gitattributes',
  'src/worlds/qq', 'src/worlds/minecraft', 'src/worlds/bilibili', 'src/worlds/websearch', 'src/worlds/webui-fixture',
  'src/providers/llamacpp',
  'bots/corti-soulmate', 'bots/cortiv',
]);

const t0 = Date.now();
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(VENDOR, OUT, {
  recursive: true,
  filter: (src) => {
    const rel = relative(VENDOR, src).split(sep).join('/');
    return rel === '' || !DROP.has(rel);
  },
});
writeFileSync(
  join(OUT, 'package.json'),
  JSON.stringify({ name: 'cortico', private: true, type: 'module', exports: { './*': './src/*' } }, null, 2),
);
console.log(`staged Cortico in ${Date.now() - t0} ms`);

const { buildWeb } = await import(pathToFileURL(join(VENDOR, 'scripts', 'build-web.ts')).href) as { buildWeb(root: string): Promise<unknown> };
await buildWeb(OUT);

const entry = join(OUT, 'tailwind.entry.css');
writeFileSync(entry, [
  '@import "./src/web/public/styles.css";',
  '@source "./src";',
  '@source "./bots";',
  '',
].join('\n'));
const cli = join(ROOT, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
const css = spawnSync(process.execPath, [cli, '-i', entry, '-o', join(OUT, 'dist', 'web', 'styles.css'), '--minify'], { cwd: OUT, stdio: 'inherit' });
if (css.status !== 0) process.exit(css.status ?? 1);
rmSync(entry);
console.log(`built WebUI in ${Date.now() - t0} ms`);
