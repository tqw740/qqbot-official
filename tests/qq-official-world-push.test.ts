import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { QQOfficialClient } from '../src/qq-official/client.ts';
import { QQ_OFFICIAL_DEFAULTS, QQOfficialWorld } from '../src/qq-official/world.ts';
import type { SendMessagePayload } from '../src/qq-official/types.ts';

function makeMockHost(blobs: Record<string, { bytes: Uint8Array; mime: string }> = {}) {
  const pushed: Array<{ event: EventEnvelope; trigger?: string; deliver?: boolean }> = [];
  let cursor = 0;
  const host: WorldHost = {
    pushEvent: vi.fn(async (e, opts) => {
      const env: EventEnvelope = {
        ...e,
        cursor: ++cursor,
        origin: e.origin ?? 'external',
        blobs: e.blobs?.map((b: import('cortico/core/types.ts').BlobInput, i: number) => ({
          handle: 'handle' in b ? b.handle : `log:b-${cursor}-${i}`,
          mime: 'mime' in b ? b.mime : 'image/png',
          fallbackText: b.fallbackText,
        })),
      };
      pushed.push({ event: env, trigger: opts?.trigger, deliver: opts?.deliver });
      return env;
    }),
    pushDeferred: vi.fn(),
    store: {
      get: (c) => pushed.find((p) => p.event.cursor === c)?.event,
      latestCursor: () => cursor,
      range: (q) => pushed
        .map((p) => p.event)
        .filter((e) => (!q.source || e.source === q.source) && (!q.origin || e.origin === q.origin)),
      around: () => [],
      grep: () => [],
    },
    drainPendingEvents: vi.fn(async () => []),
    modelFacts: {
      model: () => 'test-model',
      contextWindow: () => 128_000,
      accepts: (mime: string) => mime.startsWith('image/'),
    },
    blob: (handle) => blobs[handle] ?? null,
    reportUsage: vi.fn(),
    log: nullLogger(),
  };
  return { host, pushed };
}

function makeMockClient() {
  const sent: Array<{ target: { kind: string; id: string }; payload: SendMessagePayload }> = [];
  let seq = 0;
  const client = {
    getGroupInfo: vi.fn(async (id: string) => ({ group_openid: id, group_name: '测试群' })),
    getUserInfo: vi.fn(async () => ({ username: '阿明' })),
    sendMessage: vi.fn(async (target: { kind: string; id: string }, payload: SendMessagePayload) => {
      sent.push({ target, payload });
      return { id: `ROBOT1.0_SENT_${++seq}`, timestamp: '2026-12-29T12:00:00+08:00', ext_info: { ref_idx: `REF_SENT_${seq}` } };
    }),
    uploadMediaBytes: vi.fn(async () => 'FILE_INFO_BYTES'),
    uploadMediaByUrl: vi.fn(async () => 'FILE_INFO_URL'),
  } as unknown as QQOfficialClient;
  return { client, sent };
}

async function flushQueue() {
  await new Promise((r) => setTimeout(r, 20));
}

describe('QQOfficialWorld + PushHttpServer', () => {
  const activeWorlds: QQOfficialWorld[] = [];

  afterEach(async () => {
    while (activeWorlds.length > 0) {
      await activeWorlds.pop()!.stop();
    }
  });

  it('buffers non-@ group messages strictly in memory and delivers up to 25 msgs only on @-mention', async () => {
    const { host, pushed } = makeMockHost();
    const { client } = makeMockClient();
    const baseMs = Date.parse('2026-12-29T12:00:00+08:00');
    const world = new QQOfficialWorld(
      { ...QQ_OFFICIAL_DEFAULTS, pushEnabled: false, groupContextMaxMessages: 20 },
      {
        client,
        gateway: {
          state: 'online',
          lastError: '',
          botUser: { id: 'BOT_1', username: 'Coo' },
          onDispatch: vi.fn(),
          onReady: vi.fn(),
          start: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        } as never,
        pauseMs: 0,
        now: () => baseMs + 60_000,
      },
    );
    activeWorlds.push(world);
    await world.start(host);

    // Send 15 non-@ group messages: none should touch host.pushEvent (disk / LLM)
    for (let i = 1; i <= 15; i++) {
      world.handleDispatch({
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: `GMSG_${i}`,
          group_openid: 'GRP_ALPHA',
          author: { member_openid: `U_${i}`, member_nickname: `群友${i}` },
          content: `普通聊天第${i}句`,
          timestamp: new Date(baseMs + i * 1000).toISOString(),
        },
      });
    }
    await flushQueue();

    expect(pushed).toHaveLength(0);
    expect(world.getGroupBufferStats()).toEqual({ groups: 1, messages: 15 });

    // Now an @-mention arrives, followed by a duplicate GROUP_MESSAGE_CREATE with the same id
    world.handleDispatch({
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'GMSG_AT_1',
        group_openid: 'GRP_ALPHA',
        author: { member_openid: 'U_99', member_nickname: '小王' },
        content: '刚刚聊了啥总结一下',
        timestamp: new Date(baseMs + 20_000).toISOString(),
        message_scene: { ext: ['msg_idx=REF_AT_1'] },
      },
    });
    world.handleDispatch({
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'GMSG_AT_1',
        group_openid: 'GRP_ALPHA',
        author: { member_openid: 'U_99', member_nickname: '小王' },
        content: '<@BOT_1> 刚刚聊了啥总结一下',
        mentions: [{ member_openid: 'BOT_1', is_you: true }],
        timestamp: new Date(baseMs + 20_000).toISOString(),
      },
    });
    await flushQueue();

    // Only 1 event delivered, containing all 15 buffered context lines + the @ message
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.trigger).toBe('flush');
    expect(pushed[0]!.event.text).toContain('共 15 条');
    expect(pushed[0]!.event.text).toContain('普通聊天第1句');
    expect(pushed[0]!.event.text).toContain('普通聊天第15句');
    expect(pushed[0]!.event.text).toContain('刚刚聊了啥总结一下');
    expect(world.getGroupBufferStats()).toEqual({ groups: 0, messages: 0 });
  });

  it('sends burst messages and splits text + image with incrementing msg_seq, and blocks AI proactive by default', async () => {
    const { host } = makeMockHost({
      'mem:blobs/stickers/lol.png': { bytes: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' },
    });
    const { client, sent } = makeMockClient();
    let nowMs = Date.parse('2026-12-29T12:00:00+08:00');
    const world = new QQOfficialWorld(
      { ...QQ_OFFICIAL_DEFAULTS, pushEnabled: false, aiProactive: false },
      {
        client,
        gateway: {
          state: 'online',
          lastError: '',
          botUser: { id: 'BOT_1', username: 'Coo' },
          onDispatch: vi.fn(),
          onReady: vi.fn(),
          start: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        } as never,
        pauseMs: 0,
        now: () => nowMs,
      },
    );
    activeWorlds.push(world);
    await world.start(host);

    const sendTool = world.tools().find((t) => t.name === 'qq_send')!;

    // Without any incoming message, AI proactive send is blocked
    const blocked = await sendTool.handler({ to: 'private:USER_A', text: '主动打招呼' }, { role: 'main', log: nullLogger() });
    expect(String(blocked)).toContain('[send blocked]');
    expect(sent).toHaveLength(0);

    // Incoming C2C message establishes passive reply window
    world.handleDispatch({
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'ROBOT1.0_IN_1',
        author: { user_openid: 'USER_A', username: '阿明' },
        content: '在吗',
        timestamp: new Date(nowMs).toISOString(),
        message_scene: { ext: ['msg_idx=REF_IN_1'] },
      },
    });
    await flushQueue();

    // Send 2 burst texts + 1 image -> 3 sequential calls with msg_seq 1, 2, 3
    const res = await sendTool.handler(
      {
        to: 'private:USER_A',
        messages: ['在呀', '刚泡完茶'],
        image: 'mem:blobs/stickers/lol.png',
        reply_to: '#1',
      },
      { role: 'main', log: nullLogger() },
    );

    expect(String(res)).toContain('[sent #');
    expect(sent).toHaveLength(3);
    expect(sent[0]!.payload).toEqual({
      msg_type: 0,
      content: '在呀',
      msg_id: 'ROBOT1.0_IN_1',
      msg_seq: 1,
      message_reference: { message_id: 'REF_IN_1' },
    });
    expect(sent[1]!.payload).toEqual({
      msg_type: 0,
      content: '刚泡完茶',
      msg_id: 'ROBOT1.0_IN_1',
      msg_seq: 2,
    });
    expect(sent[2]!.payload).toEqual({
      msg_type: 7,
      media: { file_info: 'FILE_INFO_BYTES' },
      msg_id: 'ROBOT1.0_IN_1',
      msg_seq: 3,
    });

    // Advance clock past 60 min passive window -> blocked again
    nowMs += 61 * 60_000;
    const expired = await sendTool.handler({ to: 'private:USER_A', text: '过了一小时' }, { role: 'main', log: nullLogger() });
    expect(String(expired)).toContain('[send blocked]');
  });

  it('serves authenticated script HTTP push API to send proactive messages without invoking LLM', async () => {
    const { host, pushed } = makeMockHost();
    const { client, sent } = makeMockClient();
    const world = new QQOfficialWorld(
      {
        ...QQ_OFFICIAL_DEFAULTS,
        aiProactive: false,
        pushEnabled: true,
        pushHost: '127.0.0.1',
        pushPort: 0,
        pushToken: 'super-secret-push-token',
      },
      {
        client,
        gateway: {
          state: 'online',
          lastError: '',
          botUser: { id: 'BOT_1', username: 'Coo' },
          onDispatch: vi.fn(),
          onReady: vi.fn(),
          start: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        } as never,
        pauseMs: 0,
      },
    );
    activeWorlds.push(world);
    await world.start(host);

    const port = world.pushBoundPort!;
    expect(port).toBeGreaterThan(0);

    // Reject missing/wrong token
    const unauth = await fetch(`http://127.0.0.1:${port}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'group:GRP_1', text: 'hi' }),
    });
    expect(unauth.status).toBe(401);

    // Register a group via GROUP_ADD_ROBOT and query /targets
    world.handleDispatch({ t: 'GROUP_ADD_ROBOT', d: { group_openid: 'GRP_SCRIPT_1' } });
    await flushQueue();

    const targetsRes = await fetch(`http://127.0.0.1:${port}/targets`, {
      headers: { Authorization: 'Bearer super-secret-push-token' },
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = (await targetsRes.json()) as { groups: Array<{ id: string }> };
    expect(targetsJson.groups.some((g) => g.id === 'GRP_SCRIPT_1')).toBe(true);

    // Push proactive message directly from script (no msg_id, no LLM event)
    const pushRes = await fetch(`http://127.0.0.1:${port}/push`, {
      method: 'POST',
      headers: {
        'X-Push-Token': 'super-secret-push-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: 'group:GRP_SCRIPT_1',
        text: '定时脚本播报：博客有新文章发布！',
        imageUrl: 'https://blog.example.com/cover.png',
      }),
    });
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { ok: boolean; results: unknown[] };
    expect(pushJson.ok).toBe(true);
    expect(pushJson.results).toHaveLength(2);

    // Verify proactive payloads have NO msg_id and LLM received ZERO events
    expect(sent).toHaveLength(2);
    expect(sent[0]!.payload).toEqual({ msg_type: 0, content: '定时脚本播报：博客有新文章发布！' });
    expect(sent[1]!.payload).toEqual({ msg_type: 7, media: { file_info: 'FILE_INFO_URL' } });
    expect(pushed).toHaveLength(0);
  });
});
