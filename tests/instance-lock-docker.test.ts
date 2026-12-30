import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireInstanceLock,
  INSTANCE_LOCK_FILE,
  InstanceLockedError,
} from 'cortico/core/instance-lock.ts';
import { nullLogger } from 'cortico/core/util.ts';

describe('acquireInstanceLock (Docker stale lock recovery)', () => {
  const dirs: string[] = [];
  const held: Array<{ release(): void }> = [];

  afterEach(() => {
    while (held.length > 0) held.pop()!.release();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('auto-recovers stale lock left by previous Docker container with the same PID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-lock-docker-'));
    dirs.push(dir);

    // Simulate a leftover lock written by a previous container that happened to share process.pid
    writeFileSync(
      join(dir, INSTANCE_LOCK_FILE),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        argv: ['src/boot.ts'],
        execPath: process.execPath,
      }),
      'utf8',
    );

    const lock = acquireInstanceLock(dir, { log: nullLogger() });
    held.push(lock);
    expect(lock.owns).toBe(true);
    const saved = JSON.parse(readFileSync(lock.file, 'utf8')) as { pid: number; hostname?: string };
    expect(saved.pid).toBe(process.pid);
    expect(saved.hostname).toBe(hostname());

    // While actively held by this process, a second acquire still throws InstanceLockedError
    expect(() => acquireInstanceLock(dir, { log: nullLogger() })).toThrow(InstanceLockedError);
  });

  it('auto-recovers stale lock from a different container hostname even if PID is alive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-lock-host-'));
    dirs.push(dir);

    writeFileSync(
      join(dir, INSTANCE_LOCK_FILE),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        argv: ['src/boot.ts'],
        execPath: process.execPath,
        hostname: 'other-container-id-12345',
      }),
      'utf8',
    );

    const lock = acquireInstanceLock(dir, { log: nullLogger() });
    held.push(lock);
    expect(lock.owns).toBe(true);
  });
});
