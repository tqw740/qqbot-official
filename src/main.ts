/**
 * Standalone QQ Official Bot Core process:
 * - Cormini Persona wrapped with `coopanionPersona` (`PARTNER.md`, `MEMORY_NOTE`, git history)
 * - `console` WebUI, `qq` Official Bot World (API v2 WebSocket gateway, in-memory group context buffer,
 *   local rich-media upload, and authenticated script push HTTP API), and `websearch` (DeepSeek / Brave)
 * - `cortico-provider-coo` model presets + ChatGPT sign-in + extension providers
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BotDefinition } from 'cortico/bot.ts';
import { createBot } from 'cortico/bot.ts';
import { announceDataDir, consumeBootFlags } from 'cortico/boot.ts';
import { isLanguage, type Language } from 'cortico/core/language.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { loadExtensions } from 'cortico/extensions.ts';
import { deploymentRoot, providersRoot, repoRoot } from 'cortico/paths.ts';
import { providerModules, registerProviderModules } from 'cortico/providers/registry.ts';
import { withWorlds, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import type { WebSearchConfigSection } from 'cortico/worlds/websearch/config.ts';
import { WEBSEARCH } from 'cortico/worlds/websearch/definition.ts';
import COO, { CHATGPT_PROVIDER } from 'cortico-provider-coo';
import type { CorminiConfig } from '../vendor/cortico/bots/cormini/index.ts';
import type { contextStageConfigGroup } from '../vendor/cortico/bots/cormini/persona/config.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import { appLanguage } from './language.ts';
import { coopanionPersona } from './persona.ts';
import { qqOfficialDefinition } from './qq-official/world.ts';
import { DEFAULT_PORT, DEPLOYMENT, DISPLAY_NAME, seed } from './seed.ts';

async function cormini() {
  const load = <T>(...path: string[]) => import(pathToFileURL(join(repoRoot(), 'bots', 'cormini', ...path)).href) as Promise<T>;
  const [definition, persona, config] = await Promise.all([
    load<{ default: BotDefinition<CorminiConfig> }>('index.ts'),
    load<{ Cormini: typeof Cormini }>('persona', 'persona.ts'),
    load<{ contextStageConfigGroup: typeof contextStageConfigGroup }>('persona', 'config.ts'),
  ]);
  return {
    definition: definition.default,
    Persona: coopanionPersona(persona.Cormini),
    contextGroup: (language: Language) => config.contextStageConfigGroup('cormini', language),
  };
}

function optionalIntEnv(name: string, min: number, max: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

export async function main(): Promise<void> {
  let config: CoreConfig | null = null;
  const language = () => appLanguage(config?.language);

  const home = deploymentRoot();
  const portEnv = Number(process.env.QQBOT_PORT);
  const port = Number.isInteger(portEnv) && portEnv > 0 ? portEnv : DEFAULT_PORT;
  const host = process.env.QQBOT_HOST || '127.0.0.1';
  const systemLang = process.env.QQBOT_LANGUAGE;

  seed(home, isLanguage(systemLang) ? systemLang : 'zh', {
    port,
    host,
    qqSandbox: process.env.QQ_SANDBOX === 'true' ? true : undefined,
    groupContextMaxMessages: optionalIntEnv('QQ_GROUP_CONTEXT_MAX', 0, 100),
    groupContextWindowMinutes: optionalIntEnv('QQ_GROUP_CONTEXT_WINDOW_MINUTES', 1, 180),
    pushHost: process.env.QQ_PUSH_HOST || undefined,
    pushPort: optionalIntEnv('QQ_PUSH_PORT', 1, 65535),
  });

  const deployDir = join(home, DEPLOYMENT);
  const QQ_OFFICIAL = qqOfficialDefinition({ language });
  const WEBSEARCH_OFFICIAL: WorldDefinition<WebSearchConfigSection> = {
    ...WEBSEARCH,
    defaults: () => ({ ...WEBSEARCH.defaults(), provider: 'deepseek' }),
  };

  const base = await cormini();
  const definitionBase: BotDefinition<CorminiConfig> = {
    ...base.definition,
    declares: [CONSOLE.id, QQ_OFFICIAL.id, WEBSEARCH_OFFICIAL.id],
    defaults: () => ({
      ...base.definition.defaults(),
      displayName: DISPLAY_NAME,
      web: { port, host, theme: 'mint' },
      rounds: { soft: 20, hard: 40 },
      context: { ...base.definition.defaults().context, maxTokens: 128_000, keepRatio: 0.25 },
    }),
    build: (loaded, worlds) => {
      const cfg = loaded.config;
      const persona = new base.Persona({
        memoryDir: loaded.memoryDir,
        context: () => cfg.context,
        rounds: { ...cfg.rounds },
        worlds,
        orientationOverrideFile: join(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
        firstTurnDir: join(loaded.rootDir, 'prompts'),
        tickDelayMs: () => (cfg.tick.intervalMinutes === null ? null : cfg.tick.intervalMinutes * 60_000),
      });
      persona.snapshot('qqbot-official');
      return {
        persona,
        onStart: () => persona.startRhythm(),
        onStop: () => persona.stopRhythm(),
        webUi: {
          configGroups: (lang) => [base.contextGroup(lang)],
          status: () => ({ context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio } }),
        },
      };
    },
  };

  const bundled = [CONSOLE, QQ_OFFICIAL, WEBSEARCH_OFFICIAL] as WorldDefinition<WorldSection>[];
  const extensions = await loadExtensions(repoRoot(), {
    reserved: bundled.map((w) => w.id),
    reservedProviders: [...providerModules.map((m) => m.id), COO.id, CHATGPT_PROVIDER.id],
  });
  registerProviderModules([COO, CHATGPT_PROVIDER, ...extensions.providers]);

  const definition = withWorlds(definitionBase, [...bundled, ...extensions.worlds]);
  const loaded = loadDeployment(definition, deployDir, repoRoot(), join(repoRoot(), 'bots', 'cormini'), providersRoot());
  config = loaded.config;

  announceDataDir(loaded.dataDir);
  consumeBootFlags(loaded.dataDir);

  const bot = createBot(loaded, definition, { extensions });
  const { port: boundPort } = await bot.start();
  console.log(`[qqbot-official] WebUI listening on http://${loaded.config.web.host ?? '127.0.0.1'}:${boundPort}/`);

  let stopping = false;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    try {
      const report = await bot.shutdown(reason);
      process.exit(report.complete ? 0 : 1);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
