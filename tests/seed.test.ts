import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEPLOYMENT, seed } from '../src/seed.ts';

describe('seed', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('creates initial deployment config without overwriting existing files', () => {
    const home = mkdtempSync(join(tmpdir(), 'qqbot-official-seed-'));
    dirs.push(home);

    seed(home, 'zh', {
      port: 18080,
      host: '0.0.0.0',
      groupContextMaxMessages: 30,
      groupContextWindowMinutes: 45,
      pushPort: 18081,
    });

    const deploy = join(home, DEPLOYMENT);
    expect(existsSync(join(deploy, 'deployment.json'))).toBe(true);
    expect(existsSync(join(deploy, 'workspace', 'CONSTITUTION.md'))).toBe(true);

    const cfg = JSON.parse(readFileSync(join(deploy, 'config.json'), 'utf8')) as {
      activeProvider: string;
      web: { port: number; host: string };
      worlds: { qq: { enabled: boolean; groupContextMaxMessages: number; pushPort: number } };
    };
    expect(cfg.web.port).toBe(18080);
    expect(cfg.web.host).toBe('0.0.0.0');
    expect(cfg.worlds.qq.enabled).toBe(true);
    expect(cfg.worlds.qq.groupContextMaxMessages).toBe(30);
    expect(cfg.worlds.qq.pushPort).toBe(18081);

    // Default provider starts with low thinking effort for snappy conversational replies
    const providerCfg = JSON.parse(
      readFileSync(join(home, 'providers', cfg.activeProvider, 'config.json'), 'utf8'),
    ) as { spec: { reasoningEffort: string } };
    expect(providerCfg.spec.reasoningEffort).toBe('low');

    // Default Chinese persona is QQ-native snarky-friend style (no desktop-pet leftovers)
    const initialConstitution = readFileSync(join(deploy, 'workspace', 'CONSTITUTION.md'), 'utf8');
    expect(initialConstitution).toContain('损友');
    expect(initialConstitution).not.toContain('桌面宠物');
    expect(initialConstitution).not.toContain('屏幕底边');

    // Second seed preserves edited CONSTITUTION.md
    const constitution = join(deploy, 'workspace', 'CONSTITUTION.md');
    writeFileSync(constitution, '# custom persona\n', 'utf8');
    seed(home, 'zh', { port: 19999 });
    expect(readFileSync(constitution, 'utf8')).toBe('# custom persona\n');
  });
});
