import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { QQOfficialApiError, type QQOfficialClient } from '../src/qq-official/client.ts';
import { computeTypingDelayMs, QQ_OFFICIAL_DEFAULTS, QQOfficialWorld } from '../src/qq-official/world.ts';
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

    // Only 1 event delivered, containing all 15 buffered context lines + the @ message (with short debounce)
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.trigger).toBe('debounce');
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

  it('supports dynamic typing delay, same-sender @ burst follow-up, sticky group follow-up cap, name wake, aliases, and sticker listing', async () => {
    // 1. Dynamic typing delay keeps step 0 snappy and scales subsequent bubbles cleanly
    const shortFirst = computeTypingDelayMs({ kind: 'text', text: '？' }, 0, () => 0.5);
    const longFirst = computeTypingDelayMs({ kind: 'text', text: '这是一个稍微长一点的认真解答，字数超过四十个字应该会停顿更久一点才对' }, 0, () => 0.5);
    const burstSecond = computeTypingDelayMs({ kind: 'text', text: '你认真的吗' }, 1, () => 0.5);
    const stickerOnly = computeTypingDelayMs({ kind: 'image' }, 0, () => 0.5);
    expect(shortFirst).toBeGreaterThanOrEqual(100);
    expect(shortFirst).toBeLessThan(longFirst);
    expect(longFirst).toBeLessThanOrEqual(550);
    expect(burstSecond).toBeGreaterThanOrEqual(400);
    expect(burstSecond).toBeLessThanOrEqual(1400);
    expect(stickerOnly).toBeGreaterThanOrEqual(150);
    expect(stickerOnly).toBeLessThanOrEqual(350);

    // 2. Setup world with temporary stickers dir and persist hook
    const stickersDir = mkdtempSync(join(tmpdir(), 'qqbot-stickers-'));
    try {
      writeFileSync(join(stickersDir, '笑死.png'), Buffer.from([1, 2, 3]));
      writeFileSync(join(stickersDir, '无语翻白眼.jpg'), Buffer.from([4, 5, 6]));
      writeFileSync(join(stickersDir, 'notes.txt'), 'ignored');

      const { host, pushed } = makeMockHost();
      const { client, sent } = makeMockClient();
      const persisted: Array<Record<string, unknown>> = [];
      let nowMs = Date.parse('2026-12-29T22:00:00+08:00');
      const cfg = {
        ...QQ_OFFICIAL_DEFAULTS,
        pushEnabled: false,
        groupFollowupSeconds: 90,
        groupWakeOnName: true,
        botAliases: '狗子, 小酷',
        memberAliases: 'U_ALICE=阿离',
      };

      const world = new QQOfficialWorld(cfg, {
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
        stickersDir,
        persist: (patch) => persisted.push(patch as Record<string, unknown>),
      });
      activeWorlds.push(world);
      await world.start(host);

      // envPromptVars exposes sticker handles and member aliases directly
      const vars = world.envPromptVars();
      expect(vars['qq.stickers']).toContain('mem:blobs/stickers/笑死.png');
      expect(vars['qq.stickers']).toContain('mem:blobs/stickers/无语翻白眼.jpg');
      expect(vars['qq.stickers']).not.toContain('notes.txt');
      expect(vars['qq.memberAliases']).toContain('阿离(U_ALICE)');

      // qq_set_alias remembers a new member nickname and persists it
      const setAliasTool = world.tools().find((t) => t.name === 'qq_set_alias')!;
      const aliasRes = await setAliasTool.handler({ openid: 'U_BOB', name: '老王' }, { role: 'main', log: nullLogger() });
      expect(String(aliasRes)).toContain('[saved alias] U_BOB -> 老王');
      expect(persisted).toHaveLength(1);
      expect(cfg.memberAliases).toContain('U_BOB=老王');

      // @-mention followed 2s later by an unmentioned follow-up from the SAME sender -> both delivered via debounce
      world.handleDispatch({
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: 'G_AT_1',
          group_openid: 'GRP_BANTER',
          author: { member_openid: 'U_BOB' },
          content: '帮我看看这个',
          timestamp: new Date(nowMs).toISOString(),
        },
      });
      await flushQueue();
      nowMs += 2_000;
      world.handleDispatch({
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'G_AT_1_IMG',
          group_openid: 'GRP_BANTER',
          author: { member_openid: 'U_BOB' },
          content: '就是刚截的那张图',
          timestamp: new Date(nowMs).toISOString(),
        },
      });
      await flushQueue();

      expect(pushed).toHaveLength(2);
      expect(pushed[0]!.event.text).toContain('老王(U_BOB)');
      expect(pushed[1]!.event.meta?.wake_reason).toBe('burst');

      // Bot sends 3-bubble punchline reply in group -> opens 90s sticky follow-up window
      const sendTool = world.tools().find((t) => t.name === 'qq_send')!;
      await sendTool.handler(
        { to: 'group:GRP_BANTER', messages: ['？', '笑死', '图呢哥们'] },
        { role: 'main', log: nullLogger() },
      );
      expect(sent).toHaveLength(3);

      // 3 non-@ messages arrive within 90s: first 2 wake as 'followup', 3rd stays buffered (anti-spam cap)
      for (let i = 1; i <= 3; i++) {
        nowMs += 10_000;
        world.handleDispatch({
          t: 'GROUP_MESSAGE_CREATE',
          d: {
            id: `G_FUP_${i}`,
            group_openid: 'GRP_BANTER',
            author: { member_openid: 'U_ALICE' },
            content: `后续闲聊 ${i}`,
            timestamp: new Date(nowMs).toISOString(),
          },
        });
      }
      await flushQueue();

      // incoming had 2 (@ + burst) + 2 followups = 4 (3rd stayed in buffer; 3 qq.self events were deliver: false)
      const incoming = () => pushed.filter((p) => p.event.type === 'qq.message');
      expect(incoming()).toHaveLength(4);
      expect(incoming()[2]!.event.meta?.wake_reason).toBe('followup');
      expect(incoming()[2]!.event.text).toContain('end_turn');
      expect(incoming()[3]!.event.meta?.wake_reason).toBe('followup');
      expect(world.getGroupBufferStats()).toEqual({ groups: 1, messages: 1 });

      // Advance past sticky window; "this is cool" must NOT wake, but calling alias "狗子" MUST wake
      nowMs += 120_000;
      world.handleDispatch({
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'G_COOL',
          group_openid: 'GRP_BANTER',
          author: { member_openid: 'U_ALICE' },
          content: 'this is so cool',
          timestamp: new Date(nowMs).toISOString(),
        },
      });
      await flushQueue();
      expect(incoming()).toHaveLength(4);

      nowMs += 1_000;
      world.handleDispatch({
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'G_ALIAS',
          group_openid: 'GRP_BANTER',
          author: { member_openid: 'U_ALICE' },
          content: '狗子出来评价一下',
          timestamp: new Date(nowMs).toISOString(),
        },
      });
      await flushQueue();
      expect(incoming()).toHaveLength(5);
      expect(incoming()[4]!.event.meta?.wake_reason).toBe('name');
      expect(incoming()[4]!.event.text).toContain('阿离(U_ALICE)');
      expect(incoming()[4]!.event.text).toContain('this is so cool');
    } finally {
      rmSync(stickersDir, { recursive: true, force: true });
    }
  });

  it('restores passiveAnchors and msg_seq across restarts, preserves slots on 4xx, guards URLs, falls back on 50056, and exposes live qq_context', async () => {
    const stickersDir = mkdtempSync(join(tmpdir(), 'qqbot-live-stickers-'));
    try {
      const { host, pushed } = makeMockHost();
      const { client, sent } = makeMockClient();
      let nowMs = Date.parse('2026-12-30T14:00:00+08:00');
      const fakeGw = {
        state: 'online' as const,
        lastError: '',
        botUser: { id: 'BOT_1', username: 'Coo' },
        onDispatch: vi.fn(),
        onReady: vi.fn(),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };

      const world1 = new QQOfficialWorld(
        { ...QQ_OFFICIAL_DEFAULTS, pushEnabled: false, aiProactive: false, memberAliases: 'MEM_1=阿明' },
        { client, gateway: fakeGw as never, pauseMs: 0, now: () => nowMs, stickersDir },
      );
      activeWorlds.push(world1);
      await world1.start(host);

      // Incoming group @ in a brand-new group includes full group_openid on delivered line
      world1.handleDispatch({
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: 'G_IN_RESTART_1',
          group_openid: 'GRP_NEW_999',
          author: { member_openid: 'MEM_1' },
          content: '测试新群',
          timestamp: new Date(nowMs).toISOString(),
        },
      });
      await flushQueue();
      expect(pushed[0]!.event.text).toContain('group:GRP_NEW_999');

      const sendTool1 = world1.tools().find((t) => t.name === 'qq_send')!;

      // Pre-send URL guard blocks locally without hitting client.sendMessage or consuming slots
      const urlBlocked = await sendTool1.handler(
        { reply_to: '#1', messages: ['看这里 https://github.com/tqw740/qqbot-official'] },
        { role: 'main', log: nullLogger() },
      );
      expect(String(urlBlocked)).toContain('[send blocked]');
      expect(sent).toHaveLength(0);

      // Multi-bubble reply_to infers target automatically without explicit `to`
      const burstRes = await sendTool1.handler(
        { reply_to: '#1', messages: ['第一条', '第二条'] },
        { role: 'main', log: nullLogger() },
      );
      expect(String(burstRes)).toContain('[sent #');
      expect(sent).toHaveLength(2);
      expect(sent[0]!.payload.msg_seq).toBe(1);
      expect(sent[1]!.payload.msg_seq).toBe(2);

      // Simulate restart: new world instance rebuilt from the SAME EventStore 5 minutes later
      await world1.stop();
      nowMs += 5 * 60_000;
      writeFileSync(join(stickersDir, '摸鱼.png'), Buffer.from([1, 2, 3]));

      const world2 = new QQOfficialWorld(
        { ...QQ_OFFICIAL_DEFAULTS, pushEnabled: false, aiProactive: false, memberAliases: 'MEM_1=阿明' },
        { client, gateway: fakeGw as never, pauseMs: 0, now: () => nowMs, stickersDir },
      );
      activeWorlds.push(world2);
      await world2.start(host);

      // qq_context dynamically reflects newly added stickers, restored group name, and remaining slots (5 - 2 = 3)
      const ctxTool = world2.tools().find((t) => t.name === 'qq_context')!;
      const ctxText = String(await ctxTool.handler({}, { role: 'main', log: nullLogger() }));
      expect(ctxText).toContain('group:GRP_NEW_999');
      expect(ctxText).toContain('余 3 次');
      expect(ctxText).toContain('mem:blobs/stickers/摸鱼.png');

      // After restart, sending WITHOUT reply_to succeeds via restored passiveAnchors and continues at msg_seq=3!
      const sendTool2 = world2.tools().find((t) => t.name === 'qq_send')!;
      const afterRestart = await sendTool2.handler(
        { to: 'group:GRP_NEW_999', text: '重启后补一句' },
        { role: 'main', log: nullLogger() },
      );
      expect(String(afterRestart)).toContain('[sent #');
      expect(sent).toHaveLength(3);
      expect(sent[2]!.payload.msg_id).toBe('G_IN_RESTART_1');
      expect(sent[2]!.payload.msg_seq).toBe(3);

      // Simulate 50056 Markdown rejection -> auto fallback to msg_type=0 plain @阿明 on the same msg_seq=4
      const origSend = client.sendMessage as unknown as ReturnType<typeof vi.fn>;
      origSend.mockImplementationOnce(async () => {
        throw new QQOfficialApiError({
          status: 400,
          errCode: 50056,
          message: '不允许发送markdown content',
          endpoint: 'POST /v2/groups/GRP_NEW_999/messages',
        });
      });
      const mdRes = await sendTool2.handler(
        { to: 'group:GRP_NEW_999', text: '出来玩', at: ['MEM_1'] },
        { role: 'main', log: nullLogger() },
      );
      expect(String(mdRes)).toContain('[sent #');
      expect(sent[3]!.payload).toEqual({
        msg_type: 0,
        content: '@阿明 出来玩',
        msg_id: 'G_IN_RESTART_1',
        msg_seq: 4,
      });

      // Simulate 4xx content blocked -> does NOT burn msg_seq=5, so retry succeeds on msg_seq=5!
      origSend.mockImplementationOnce(async () => {
        throw new QQOfficialApiError({
          status: 400,
          errCode: 40034006,
          message: '内容违规',
          endpoint: 'POST /v2/groups/GRP_NEW_999/messages',
        });
      });
      const blockedRes = await sendTool2.handler(
        { to: 'group:GRP_NEW_999', text: '违规句' },
        { role: 'main', log: nullLogger() },
      );
      expect(String(blockedRes)).toContain('[send failed]');

      const retryRes = await sendTool2.handler(
        { to: 'group:GRP_NEW_999', text: '温和重说' },
        { role: 'main', log: nullLogger() },
      );
      expect(String(retryRes)).toContain('[sent #');
      expect(sent[4]!.payload.msg_seq).toBe(5);
    } finally {
      rmSync(stickersDir, { recursive: true, force: true });
    }
  });

  it('respects QQ_PUSH_HOST env var even when config has default pushHost', async () => {
    const prev = process.env.QQ_PUSH_HOST;
    process.env.QQ_PUSH_HOST = '0.0.0.0';
    try {
      const { host } = makeMockHost();
      const { client } = makeMockClient();
      const world = new QQOfficialWorld(
        {
          ...QQ_OFFICIAL_DEFAULTS,
          pushEnabled: true,
          pushHost: QQ_OFFICIAL_DEFAULTS.pushHost,
          pushPort: 0,
          pushToken: 'tok-push',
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
      expect(world.webUi('zh').lamps?.[1]?.hint).toContain('http://0.0.0.0:');
    } finally {
      if (prev === undefined) delete process.env.QQ_PUSH_HOST;
      else process.env.QQ_PUSH_HOST = prev;
    }
  });
});
