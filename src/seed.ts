/** First-run seeding for the standalone qqbot-official deployment. */
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRegion, endpointName, firstVendor, vendorEntry } from 'cortico-provider-coo/src/vendors.ts';
import type { Language } from 'cortico/core/language.ts';
import { readTextFile } from 'cortico/core/util.ts';
import { appLanguage } from './language.ts';

export const DEPLOYMENT = 'qqbot-official';
export const DEFAULT_PORT = 17788;
export const DISPLAY_NAME = 'Coo';
const CONSTITUTION = 'CONSTITUTION.md';
const SEED_DIR = fileURLToPath(new URL('./seed/', import.meta.url));

export const personaFile = (language: Language) => {
  const file = join(SEED_DIR, 'persona', `coo.${language}.md`);
  return existsSync(file) ? file : join(SEED_DIR, 'persona', 'coo.zh.md');
};

export interface SeedOptions {
  port?: number;
  host?: string;
  qqSandbox?: boolean;
  groupContextMaxMessages?: number;
  groupContextWindowMinutes?: number;
  pushHost?: string;
  pushPort?: number;
}

/**
 * Writes first-run deployment files if missing: `deployment.json`, `config.json`,
 * default provider config, and `CONSTITUTION.md`. Existing files are preserved.
 * Secrets (`QQ_APP_ID`, `QQ_APP_SECRET`, `QQ_PUSH_TOKEN`) are read directly from
 * environment variables at runtime unless explicitly configured via WebUI.
 */
export function seed(home: string, language: Language, opts: SeedOptions = {}): void {
  const deploy = join(home, DEPLOYMENT);
  const workspace = join(deploy, 'workspace');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(home, 'providers'), { recursive: true });

  const write = (file: string, value: unknown) => {
    if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  };

  write(join(deploy, 'deployment.json'), { bot: 'cormini' });

  const configPath = join(deploy, 'config.json');
  if (!existsSync(configPath)) {
    const vendor = firstVendor(language);
    const region = defaultRegion(language);
    const endpointDir = join(home, 'providers', endpointName(vendor, region));
    mkdirSync(endpointDir, { recursive: true });
    const entry = vendorEntry(vendor, vendor.model, region);
    write(join(endpointDir, 'config.json'), {
      ...entry,
      spec: { ...entry.spec, reasoningEffort: 'low' },
    });

    const web: Record<string, unknown> = { port: opts.port ?? DEFAULT_PORT };
    if (opts.host) web.host = opts.host;

    const qq: Record<string, unknown> = { enabled: true };
    if (opts.qqSandbox !== undefined) qq.sandbox = opts.qqSandbox;
    if (opts.groupContextMaxMessages !== undefined) qq.groupContextMaxMessages = opts.groupContextMaxMessages;
    if (opts.groupContextWindowMinutes !== undefined) qq.groupContextWindowMinutes = opts.groupContextWindowMinutes;
    if (opts.pushHost) qq.pushHost = opts.pushHost;
    if (opts.pushPort !== undefined) qq.pushPort = opts.pushPort;

    write(configPath, {
      displayName: DISPLAY_NAME,
      language,
      activeProvider: endpointName(vendor, region),
      providerSchemaVersion: 3,
      web,
      worlds: { qq },
    });
  }

  const configured = appLanguage((JSON.parse(readTextFile(configPath)) as { language?: unknown }).language);
  const constitutionPath = join(workspace, CONSTITUTION);
  if (!existsSync(constitutionPath)) {
    copyFileSync(personaFile(configured), constitutionPath);
  }
}

const LEGACY_PET_MARKERS = ['屏幕底边', '桌面宠物', "bottom edge of this computer's screen"];

/**
 * Inspects an existing deployment directory for legacy files from older versions
 * (old desktop-pet CONSTITUTION.md or high reasoningEffort) and returns human-readable
 * upgrade hints without silently overwriting user-customized files.
 */
export function detectLegacyDeploymentHints(home: string): string[] {
  const hints: string[] = [];
  const deploy = join(home, DEPLOYMENT);
  const constitutionPath = join(deploy, 'workspace', CONSTITUTION);
  if (existsSync(constitutionPath)) {
    try {
      const text = readTextFile(constitutionPath);
      if (LEGACY_PET_MARKERS.some((marker) => text.includes(marker))) {
        hints.push(
          `检测到旧版桌宠人设文件 ${constitutionPath}（保留未覆盖）；如需切换为新版 QQ 朋友人设，可在 WebUI 编辑 CONSTITUTION.md 或删除该文件后重启自动生成。`,
        );
      }
    } catch { /* ignore unreadable file */ }
  }

  const configPath = join(deploy, 'config.json');
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(readTextFile(configPath)) as { activeProvider?: unknown };
      const active = typeof cfg.activeProvider === 'string' ? cfg.activeProvider.trim() : '';
      if (active) {
        const providerCfgPath = join(home, 'providers', active, 'config.json');
        if (existsSync(providerCfgPath)) {
          const providerCfg = JSON.parse(readTextFile(providerCfgPath)) as {
            spec?: { reasoningEffort?: unknown };
          };
          if (providerCfg.spec?.reasoningEffort === 'high') {
            hints.push(
              `检测到当前模型端点 ${active} 仍为 reasoningEffort="high"（${providerCfgPath}）；日常闲聊建议在 WebUI 或配置中改为 "low" 以明显提速并减少客服腔。`,
            );
          }
        }
      }
    } catch { /* ignore malformed config */ }
  }

  return hints;
}
