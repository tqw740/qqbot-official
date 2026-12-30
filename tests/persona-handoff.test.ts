import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { renderHandoffNote } from '../vendor/cortico/bots/cormini/persona/handoffNote.ts';
import { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import { coopanionPersona, deliveryLine, MEMORY_NOTE, PARTNER_NOTE } from '../src/persona.ts';

const ORIENTATION_ZH_FILE = fileURLToPath(new URL('../src/orientation.zh.md', import.meta.url));
const CONSOLE_ENV_PROMPT_FILE = fileURLToPath(new URL('../src/console-env-prompt.md', import.meta.url));

function mkRecord(
  item: ContextRecord['item'],
  ts = '2026-12-30T16:00:00+08:00',
): ContextRecord {
  return {
    version: 1,
    item,
    context: { ts },
  } as unknown as ContextRecord;
}

describe('persona & handoff prompt hygiene', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('strips deliveryLine() completely during renderHandoffNote() without polluting handoff entries', () => {
    const events: EventEnvelope[] = [
      {
        cursor: 1,
        type: 'qq.message',
        ts: '2026-12-30T16:05:00+08:00',
        source: 'qq',
        origin: 'external',
        text: '#1 [私聊 16:05] 阿明(U1): 今晚吃啥',
      },
    ];

    const notice = deliveryLine(events);
    expect(notice).toBe('[system] 1 条新事件,2026-12-30 周三 16:05。');

    const snapshot: ContextRecord[] = [
      mkRecord(
        {
          type: 'message',
          id: 'm1',
          status: 'completed',
          role: 'user',
          content: [{ type: 'input_text', text: notice }],
        },
        '2026-12-30T16:05:00+08:00',
      ),
      mkRecord(
        {
          type: 'function_call',
          id: 'fc1',
          call_id: 'call_frame_1',
          name: 'external_event_frame',
          arguments: '{}',
        },
        '2026-12-30T16:05:00+08:00',
      ),
      mkRecord(
        {
          type: 'function_call_output',
          id: 'fco1',
          call_id: 'call_frame_1',
          output: '#1 [私聊 16:05] 阿明(U1): 今晚吃啥',
        },
        '2026-12-30T16:05:00+08:00',
      ),
    ];

    const note = renderHandoffNote(snapshot, {
      speechTools: new Set(['qq_send']),
      now: new Date('2026-12-30T16:10:00+08:00'),
    });

    expect(note.entries).toBe(1);
    expect(note.text).toContain('今晚吃啥');
    expect(note.text).not.toContain('条新事件');
    expect(note.text).not.toContain('[system]');
  });

  it('assembles cohesive Chinese system prompts with zero VTuber stream leakage and no phantom alarm instruction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-persona-'));
    dirs.push(dir);
    const PersonaCls = coopanionPersona(Cormini);
    const persona = new PersonaCls({
      memoryDir: dir,
      orientationFile: ORIENTATION_ZH_FILE,
      seedConstitution: '# 我是谁\n我是 Coo。\n',
    });

    const consolePrompt = readFileSync(CONSOLE_ENV_PROMPT_FILE, 'utf8');
    const segments = await persona.systemSegments({
      now: new Date('2026-12-30T16:00:00+08:00'),
      timezone: 'Asia/Shanghai',
      worlds: [{ id: 'console', envPrompt: consolePrompt }],
    });
    const full = segments.map((s) => s.text).join('\n');

    expect(PARTNER_NOTE).toContain('PARTNER.md');
    expect(MEMORY_NOTE).toContain('schedule_wake');
    expect(persona.ownToolNames()).toEqual(expect.arrayContaining(['schedule_wake', 'list_wakes', 'cancel_wake']));
    expect(full).toContain('工作区现有文件');
    expect(full).toContain('你在多轮对话和不同会话之间是持续存在的');
    expect(full).not.toMatch(/on stream|subtitles|backstage|not on stage/i);
    expect(full).not.toContain('also set an alarm');
    expect(full).not.toContain('Files in your workspace:');
  });
});
