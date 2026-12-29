/**
 * Entry point for QQBot (`tsx src/boot.ts`). Registers the `cortico/*` resolver
 * from `build/cortico` before loading `src/main.ts`.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = fileURLToPath(new URL('../', import.meta.url));
const CORTICO = process.env.CORTICO_ROOT ?? join(APP, 'build', 'cortico');

if (!existsSync(join(CORTICO, 'src', 'core'))) {
  console.error(`Cortico not found at ${CORTICO}. Run "pnpm run build" first.`);
  process.exit(2);
}

process.env.CORTICO_HOME ??= join(APP, 'data', 'home');
process.env.CORTICO_EXTENSIONS_DIR ??= join(APP, 'data', 'extensions');

await import(pathToFileURL(join(CORTICO, 'src', 'extensions', 'runtime.ts')).href);
const { main } = await import('./main.ts');
await main();
