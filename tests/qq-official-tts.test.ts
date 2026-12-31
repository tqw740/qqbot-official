import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { isSilk } from 'silk-wasm';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { QQOfficialClient } from '../src/qq-official/client.ts';
import {
  buildDashScopeTtsWsUrl,
  DashScopeTtsError,
  DEFAULT_TTS_MODEL,
  encodePcmToSilk,
  formatFriendlyTtsError,
  sanitizeTtsText,
  synthesizeVoiceSilk,
  unwrapWavIfPresent,
} from '../src/qq-official/tts.ts';

const TEST_VOICE_ID = 'qwen-audio-3.1-tts-plus-demo-voice001';
import type { SendMessagePayload } from '../src/qq-official/types.ts';
import { QQ_OFFICIAL_DEFAULTS, QQOfficialWorld } from '../src/qq-official/world.ts';

function makeSinePcm(durationMs: number, sampleRate = 24_000): Buffer {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
  }
  return Buffer.from(pcm.buffer);
}

function wrapPcmInWav(pcm: Buffer, sampleRate = 24_000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function makeMockHost() {
  const pushed: Array<{ event: EventEnvelope; trigger?: string; deliver?: boolean }> = [];
  let cursor = 0;
  const host: WorldHost = {
    pushEvent: vi.fn(async (e, opts) => {
      const env: EventEnvelope = { ...e, cursor: ++cursor, origin: e.origin ?? 'external' };
      pushed.push({ event: env, trigger: opts?.trigger, deliver: opts?.deliver });
      return env;
    }),
    pushDeferred: vi.fn(),
    store: {
      get: (c) => pushed.find((p) => p.event.cursor === c)?.event,
      latestCursor: () => cursor,
      range: (q) => pushed
        .map((p) => p.event)
        .filter((e) => (!q.source || e.source === q.source)),
      around: () => [],
      grep: () => [],
    },
    drainPendingEvents: vi.fn(async () => []),
    modelFacts: { model: () => 'test-model', contextWindow: () => 128_000, accepts: () => true },
    blob: () => null,
    reportUsage: vi.fn(),
    log: nullLogger(),
  };
  return { host, pushed };
}

function makeMockClient() {
  const sent: Array<{ target: { kind: string; id: string }; payload: SendMessagePayload }> = [];
  const uploads: Array<{ target: { kind: string; id: string }; fileType: number; fileName: string; bytes: Uint8Array }> = [];
  let seq = 0;
  const client = {
    getGroupInfo: vi.fn(async (id: string) => ({ group_openid: id, group_name: '测试群' })),
    getUserInfo: vi.fn(async () => ({ username: '阿明' })),
    sendMessage: vi.fn(async (target: { kind: string; id: string }, payload: SendMessagePayload) => {
      sent.push({ target, payload });
      return { id: `ROBOT1.0_SENT_${++seq}`, timestamp: '2026-12-31T17:00:00+08:00', ext_info: { ref_idx: `REF_${seq}` } };
    }),
    uploadMediaBytes: vi.fn(async (target: { kind: string; id: string }, opts: { fileType: number; fileName: string; bytes: Uint8Array }) => {
      uploads.push({ target, ...opts });
      return `FILE_INFO_${opts.fileType}_${uploads.length}`;
    }),
    uploadMediaByUrl: vi.fn(async () => 'FILE_INFO_URL'),
  } as unknown as QQOfficialClient;
  return { client, sent, uploads };
}

async function startMockDashScopeServer(opts: {
  failCode?: string;
  failMessage?: string;
  audioChunks?: Buffer[];
} = {}) {
  const receivedHeaders: Record<string, string | string[] | undefined> = {};
  const frames: Array<Record<string, unknown>> = [];

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (ws, req) => {
    Object.assign(receivedHeaders, req.headers);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        header: { action: string; task_id: string };
        payload?: Record<string, unknown>;
      };
      frames.push(msg);

      if (msg.header.action === 'run-task') {
        if (opts.failCode) {
          ws.send(JSON.stringify({
            header: {
              task_id: msg.header.task_id,
              event: 'task-failed',
              error_code: opts.failCode,
              error_message: opts.failMessage ?? 'denied',
              request_id: 'req-fail-1',
            },
            payload: {},
          }));
          return;
        }
        ws.send(JSON.stringify({
          header: {
            task_id: msg.header.task_id,
            event: 'task-started',
            request_id: 'req-ok-1',
          },
          payload: {},
        }));
      } else if (msg.header.action === 'finish-task') {
        const chunks = opts.audioChunks ?? [makeSinePcm(300), makeSinePcm(300)];
        for (const chunk of chunks) {
          ws.send(chunk);
        }
        ws.send(JSON.stringify({
          header: {
            task_id: msg.header.task_id,
            event: 'task-finished',
            request_id: 'req-ok-1',
          },
          payload: {},
        }));
      }
    });
  });

  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const port = (wss.address() as AddressInfo).port;
  return { wss, url: `ws://127.0.0.1:${port}/api-ws/v1/inference`, receivedHeaders, frames };
}

describe('DashScope TTS + SILK encoding + QQOfficialWorld voice integration', () => {
  const servers: WebSocketServer[] = [];
  const worlds: QQOfficialWorld[] = [];

  afterEach(async () => {
    while (worlds.length > 0) await worlds.pop()!.stop();
    while (servers.length > 0) {
      await new Promise<void>((r) => servers.pop()!.close(() => r()));
    }
  });

  it('builds workspace-scoped and legacy DashScope WebSocket URLs and sanitizes TTS text cleanly', () => {
    expect(buildDashScopeTtsWsUrl({ workspace: 'llm-abc123', region: 'cn-beijing' }))
      .toBe('wss://llm-abc123.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
    expect(buildDashScopeTtsWsUrl({ region: 'cn-beijing' }))
      .toBe('wss://dashscope.aliyuncs.com/api-ws/v1/inference');
    expect(() => buildDashScopeTtsWsUrl({ workspace: 'bad.host/evil', region: 'cn-beijing' }))
      .toThrow(/无效的百炼业务空间 ID/);

    const cleaned = sanitizeTtsText('**你好呀** 😂 [表情:呲牙] 看[这里](https://example.com)\n记得早点睡喔！');
    expect(cleaned).toBe('你好呀 看这里，记得早点睡喔！');
    expect(cleaned).not.toContain('https://');
    expect(cleaned).not.toContain('😂');

    const wav = wrapPcmInWav(makeSinePcm(200, 24_000), 24_000);
    const unwrapped = unwrapWavIfPresent(wav, 16_000);
    expect(unwrapped.sampleRate).toBe(24_000);
    expect(unwrapped.pcm.byteLength).toBe(makeSinePcm(200, 24_000).byteLength);
  });

  it('streams DashScope duplex WebSocket TTS protocol and encodes real Tencent SILK v3 bytes', async () => {
    const mock = await startMockDashScopeServer();
    servers.push(mock.wss);

    const res = await synthesizeVoiceSilk(
      {
        apiKey: 'sk-test-key',
        workspace: 'llm-myws01',
        region: 'cn-beijing',
        model: DEFAULT_TTS_MODEL,
        voice: TEST_VOICE_ID,
        wsUrl: mock.url,
      },
      '你好呀！✨\n今天开心吗？',
    );

    expect(mock.receivedHeaders.authorization).toBe('Bearer sk-test-key');
    expect(mock.receivedHeaders['x-dashscope-workspace']).toBe('llm-myws01');
    expect(mock.frames.map((f) => (f.header as { action: string }).action)).toEqual([
      'run-task',
      'continue-task',
      'finish-task',
    ]);
    const runPayload = mock.frames[0]!.payload as { model: string; parameters: Record<string, unknown> };
    expect(runPayload.model).toBe('qwen-audio-3.1-tts-plus');
    expect(runPayload.parameters.voice).toBe(TEST_VOICE_ID);
    expect(runPayload.parameters.format).toBe('pcm');
    expect(runPayload.parameters.sample_rate).toBe(24000);

    expect(res.spokenText).toBe('你好呀！今天开心吗？');
    expect(res.requestId).toBe('req-ok-1');
    expect(isSilk(res.silk)).toBe(true);
    expect(res.durationMs).toBeGreaterThanOrEqual(500);

    // Also verifies WAV-wrapped PCM transparently encodes to SILK
    const wavSilk = await encodePcmToSilk(wrapPcmInWav(makeSinePcm(400, 24_000), 24_000), 16_000);
    expect(isSilk(wavSilk.silk)).toBe(true);
    expect(wavSilk.sampleRate).toBe(24_000);

    // Verifies task-failed translates into friendly DashScopeTtsError
    const failMock = await startMockDashScopeServer({
      failCode: 'Model.AccessDenied',
      failMessage: 'Model access denied',
    });
    servers.push(failMock.wss);
    await expect(
      synthesizeVoiceSilk(
        {
          apiKey: 'sk-test-key',
          workspace: 'llm-myws01',
          model: DEFAULT_TTS_MODEL,
          voice: TEST_VOICE_ID,
          wsUrl: failMock.url,
        },
        '测试权限失败',
      ),
    ).rejects.toBeInstanceOf(DashScopeTtsError);

    expect(formatFriendlyTtsError(new DashScopeTtsError({ message: 'denied', code: 'Model.AccessDenied' })))
      .toContain('百炼语音合成无权限');
  });

  it('sends voice bubbles via qq_send and POST /push, rolls back passive slot on TTS error, and reports TTS status', async () => {
    const { host, pushed } = makeMockHost();
    const { client, sent, uploads } = makeMockClient();
    const fakeSilk = (await encodePcmToSilk(makeSinePcm(500, 24_000), 24_000)).silk;
    const synthMock = vi.fn(async (_cfg, rawText: string) => ({
      silk: fakeSilk,
      durationMs: 2400,
      sampleRate: 24_000,
      spokenText: sanitizeTtsText(rawText),
      requestId: 'req-mock',
    }));

    const nowMs = Date.parse('2026-12-31T17:00:00+08:00');
    const cfg = {
      ...QQ_OFFICIAL_DEFAULTS,
      pushEnabled: true,
      pushHost: '127.0.0.1',
      pushPort: 0,
      pushToken: 'push-voice-tok',
      ttsEnabled: true,
      ttsApiKey: 'sk-live-test',
      ttsWorkspace: 'llm-ws123',
      ttsVoice: TEST_VOICE_ID,
      ttsPreferVoice: false,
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
      synthesizeVoice: synthMock,
      pauseMs: 0,
      now: () => nowMs,
    });
    worlds.push(world);
    await world.start(host);

    // Default voice is left blank for public repo hygiene; configured voice turns lamp[3] online
    expect(QQ_OFFICIAL_DEFAULTS.ttsModel).toBe('qwen-audio-3.1-tts-plus');
    expect(QQ_OFFICIAL_DEFAULTS.ttsVoice).toBe('');
    expect(world.webUi('zh').lamps?.[3]?.state).toBe('online');
    expect(world.envPromptVars()['qq.tts']).toContain('语音合成已就绪');

    const ctxTool = world.tools().find((t) => t.name === 'qq_context')!;
    const ctxOut = String(await ctxTool.handler({}, { role: 'main', log: nullLogger() }));
    expect(ctxOut).toContain('语音合成 (TTS)：已就绪');
    expect(ctxOut).toContain(TEST_VOICE_ID);

    // Incoming C2C message establishes passive reply window
    world.handleDispatch({
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'C2C_VOICE_IN_1',
        author: { user_openid: 'USER_V1', username: '阿明' },
        content: '发段语音哄我睡觉',
        timestamp: new Date(nowMs).toISOString(),
        message_scene: { ext: ['msg_idx=REF_V1'] },
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const sendTool = world.tools().find((t) => t.name === 'qq_send')!;

    // 1. TTS error rolls back passive slot without consuming msg_seq=1
    synthMock.mockRejectedValueOnce(new DashScopeTtsError({ message: 'temporary err', code: 'Timeout' }));
    const failed = String(
      await sendTool.handler({ reply_to: '#1', voice: '晚安啦早点睡' }, { role: 'main', log: nullLogger() }),
    );
    expect(failed).toContain('[send failed]');
    expect(sent).toHaveLength(0);

    // 2. Retry succeeds on msg_seq=1, uploads SILK as file_type=3, sends msg_type=7, and records qq.self
    const ok = String(
      await sendTool.handler({ reply_to: '#1', voice: '晚安啦，快盖好被子早点睡哦！😊' }, { role: 'main', log: nullLogger() }),
    );
    expect(ok).toContain('[sent #');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.fileType).toBe(3);
    expect(uploads[0]!.fileName).toBe('voice.silk');
    expect(isSilk(uploads[0]!.bytes)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toEqual({
      msg_type: 7,
      media: { file_info: 'FILE_INFO_3_1' },
      msg_id: 'C2C_VOICE_IN_1',
      msg_seq: 1,
      message_reference: { message_id: 'REF_V1' },
    });
    const selfEv = pushed.find((p) => p.event.type === 'qq.self')!;
    expect(selfEv.event.text).toContain('[语音(2秒): 晚安啦，快盖好被子早点睡哦！]');

    // 3. Script Push API supports proactive voiceText
    const pushRes = await fetch(`http://127.0.0.1:${world.pushBoundPort!}/push`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer push-voice-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to: 'private:USER_V1', voiceText: '四点有实验别忘啦' }),
    });
    expect(pushRes.status).toBe(200);
    const pushBody = (await pushRes.json()) as { ok: boolean; results: Array<{ kind: string }> };
    expect(pushBody.ok).toBe(true);
    expect(pushBody.results[0]?.kind).toBe('voice');
    expect(uploads).toHaveLength(2);
    expect(uploads[1]!.fileType).toBe(3);

    // 4. Disabling TTS blocks voice calls cleanly without touching QQ API
    cfg.ttsEnabled = false;
    const unavail = String(
      await sendTool.handler({ reply_to: '#1', voice: '再说一句' }, { role: 'main', log: nullLogger() }),
    );
    expect(unavail).toContain('[voice unavailable]');
    expect(world.webUi('zh').lamps?.[3]?.state).toBe('offline');
  });
});
