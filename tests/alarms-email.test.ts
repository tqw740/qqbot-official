import { mkdtempSync, rmSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoreApi, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { TimerStore } from '../vendor/cortico/src/core/timers.ts';
import { AlarmManager, parseAlarmTime } from '../src/alarms.ts';
import { buildRfc5322Message, parseMemberEmails, sendSmtpEmail } from '../src/email-notify.ts';
import type { QQOfficialClient } from '../src/qq-official/client.ts';
import { QQ_OFFICIAL_DEFAULTS, QQOfficialWorld } from '../src/qq-official/world.ts';

function startMockSmtpServer(opts: { failAuth?: boolean } = {}) {
  const received: { commands: string[]; data: string } = { commands: [], data: '' };
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    let step: 'cmd' | 'auth_user' | 'auth_pass' | 'data' = 'cmd';
    socket.write('220 smtp.qq.test ESMTP ready\r\n');

    socket.on('data', (chunk: string) => {
      buf += chunk;
      while (true) {
        if (step === 'data') {
          const endIdx = buf.indexOf('\r\n.\r\n');
          if (endIdx < 0) return;
          received.data = buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          step = 'cmd';
          socket.write('250 OK queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        received.commands.push(line);

        if (step === 'auth_user') {
          step = 'auth_pass';
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (step === 'auth_pass') {
          step = 'cmd';
          if (opts.failAuth) {
            socket.write('535 Login fail. Authorization code invalid\r\n');
          } else {
            socket.write('235 Authentication successful\r\n');
          }
        } else if (line.startsWith('EHLO ')) {
          socket.write('250-smtp.qq.test\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 73400320\r\n');
        } else if (line === 'AUTH LOGIN') {
          step = 'auth_user';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) {
          socket.write('250 OK\r\n');
        } else if (line === 'DATA') {
          step = 'data';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('500 Unknown command\r\n');
        }
      }
    });
  });

  return new Promise<{ server: net.Server; port: number; received: typeof received }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port, received });
    });
  });
}

function makeMockHost() {
  const pushed: EventEnvelope[] = [];
  let cursor = 0;
  const host: WorldHost = {
    pushEvent: vi.fn(async (e) => {
      const env: EventEnvelope = { ...e, cursor: ++cursor, origin: e.origin ?? 'external' };
      pushed.push(env);
      return env;
    }),
    pushDeferred: vi.fn(),
    store: {
      get: (c) => pushed.find((e) => e.cursor === c),
      latestCursor: () => cursor,
      range: (q) => pushed.filter((e) => (!q.source || e.source === q.source)),
      around: () => [],
      grep: () => [],
    },
    drainPendingEvents: vi.fn(async () => []),
    modelFacts: { model: () => 'test', contextWindow: () => 128_000, accepts: () => true },
    blob: () => null,
    reportUsage: vi.fn(),
    log: nullLogger(),
  };
  return { host, pushed };
}

describe('QQ Mail SMTP notifier & persisted AlarmManager', () => {
  const dirs: string[] = [];
  const servers: net.Server[] = [];
  const worlds: QQOfficialWorld[] = [];

  afterEach(async () => {
    while (worlds.length > 0) await worlds.pop()!.stop();
    while (servers.length > 0) {
      await new Promise<void>((r) => servers.pop()!.close(() => r()));
    }
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('completes full SMTP AUTH LOGIN + UTF-8 base64 email delivery against a mock SMTP server', async () => {
    const mock = await startMockSmtpServer();
    servers.push(mock.server);

    await sendSmtpEmail(
      {
        host: '127.0.0.1',
        port: mock.port,
        secure: false,
        user: '123456@qq.com',
        pass: 'authcode16charsx',
        fromName: 'Coo',
      },
      {
        to: '123456@qq.com',
        subject: '四点有实验别忘啦',
        body: '快四点了，别忘了等会儿有计科实验，记得带电脑！😂',
      },
    );

    expect(mock.received.commands).toContain('AUTH LOGIN');
    expect(mock.received.commands).toContain(Buffer.from('123456@qq.com').toString('base64'));
    expect(mock.received.commands).toContain(Buffer.from('authcode16charsx').toString('base64'));
    expect(mock.received.commands).toContain('MAIL FROM:<123456@qq.com>');
    expect(mock.received.commands).toContain('RCPT TO:<123456@qq.com>');

    const bodyB64 = mock.received.data.split('\r\n\r\n')[1]!.replace(/\r\n/g, '');
    const decoded = Buffer.from(bodyB64, 'base64').toString('utf8');
    expect(decoded).toBe('快四点了，别忘了等会儿有计科实验，记得带电脑！😂');
    expect(mock.received.data).toContain('From: Coo <123456@qq.com>');
    expect(mock.received.data).toContain('Subject: =?UTF-8?B?');

    // Auth failure throws a descriptive error
    const badAuth = await startMockSmtpServer({ failAuth: true });
    servers.push(badAuth.server);
    await expect(
      sendSmtpEmail(
        { host: '127.0.0.1', port: badAuth.port, secure: false, user: '123456@qq.com', pass: 'wrong' },
        { to: '123456@qq.com', subject: 'test', body: 'hi' },
      ),
    ).rejects.toThrow(/邮箱授权码登录 失败 \(535\)/);

    const rawMsg = buildRfc5322Message({
      from: 'a@qq.com',
      fromName: '小酷',
      to: 'b@qq.com',
      subject: '提醒',
      body: '测试',
      date: new Date('2026-12-30T08:00:00Z'),
    });
    expect(rawMsg).toContain('From: =?UTF-8?B?');
    expect(parseMemberEmails('USER_01=alice@qq.com\nUSER_02: bob@qq.com\n# ignore\nBAD_ID=notanemail').get('USER_02')).toBe('bob@qq.com');
  });

  it('schedules, lists, cancels, persists alarms across restarts, and switches delivery guidance from QQ passive to QQ Mail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-alarms-'));
    dirs.push(dir);

    // Naive local time interprets in Asia/Shanghai (+08:00)
    const parsed = parseAlarmTime('2026-12-31 16:00', 'Asia/Shanghai');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.iso).toMatch(/^2026-12-31T16:00:00(?:\.000)?\+08:00$/);
    }

    const baseMs = Date.parse('2026-12-30T17:30:00+08:00');
    let nowMs = baseMs;
    const { host } = makeMockHost();
    const sentEmails: Array<{ to: string; subject: string; body: string }> = [];

    const world = new QQOfficialWorld(
      {
        ...QQ_OFFICIAL_DEFAULTS,
        pushEnabled: false,
        aiProactive: false,
        mailUser: 'owner@qq.com',
        mailPass: 'secret-auth-code',
        memberEmails: 'USER_A=owner@qq.com\nUSER_B=friend@qq.com',
      },
      {
        client: {
          getGroupInfo: vi.fn(async () => ({})),
          getUserInfo: vi.fn(async () => ({})),
        } as unknown as QQOfficialClient,
        gateway: {
          state: 'online',
          lastError: '',
          botUser: { id: 'BOT_1', username: 'Coo' },
          onDispatch: vi.fn(),
          onReady: vi.fn(),
          start: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        } as never,
        sendEmail: vi.fn(async (_cfg, mail) => {
          sentEmails.push(mail);
        }),
        pauseMs: 0,
        now: () => nowMs,
      },
    );
    worlds.push(world);
    await world.start(host);

    // User A sends a C2C message -> passive window is open for 58 min
    world.handleDispatch({
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'C2C_IN_1',
        author: { user_openid: 'USER_A', username: '小陈' },
        content: '明天十六点提醒我有实验',
        timestamp: new Date(nowMs).toISOString(),
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Inside passive window: passiveAvailable = true
    const hintNow = world.describeAlarmDelivery('private:USER_A', 'USER_A');
    expect(hintNow.passiveAvailable).toBe(true);
    expect(hintNow.emailConfigured).toBe(true);

    // Setup persisted TimerStore + AlarmManager
    const timers1 = new TimerStore(dir, nullLogger());
    const injected: Array<{ text: string; kind?: string }> = [];
    const mockCore = {
      timers: timers1,
      injectInternal: vi.fn((text: string, kind?: string) => injected.push({ text, kind })),
      log: nullLogger(),
    } as unknown as CoreApi;

    const mgr1 = new AlarmManager(mockCore, {
      timezone: () => 'Asia/Shanghai',
      now: () => nowMs,
      describeDelivery: (t, s) => world.describeAlarmDelivery(t, s),
    });

    // Reject past time
    const pastRes = mgr1.schedule({ note: '过期测试', at: '2026-12-30T15:00:00+08:00' });
    expect(pastRes).toContain('[bad input]');

    // Schedule two alarms: one in 20 min, one tomorrow at 16:00
    const res1 = mgr1.schedule({
      note: '提醒去写实验报告',
      after_minutes: 20,
      target: 'private:USER_A',
    });
    expect(res1).toContain('[alarm set]');
    const res2 = mgr1.schedule({
      note: '提醒明天下午四点有实验',
      at: '2026-12-31T16:00:00+08:00',
      target: 'private:USER_A',
      subject: '四点有实验别忘啦',
    });
    expect(res2).toContain('[alarm set]');
    expect(res2).toContain('QQ 邮箱提醒');

    const listed = mgr1.list();
    expect(listed).toContain('当前共有 2 个待触发闹钟');
    expect(listed).toContain('提醒明天下午四点有实验');

    // Cancel first alarm
    const id1 = /wake_[A-Za-z0-9_-]+/.exec(res1)![0];
    expect(mgr1.cancel({ id: id1 })).toContain('[alarm cancelled]');
    expect(mgr1.list()).toContain('当前共有 1 个待触发闹钟');

    // Simulate container restart: new TimerStore loads persisted tomorrow alarm from disk!
    timers1.stop();
    const timers2 = new TimerStore(dir, nullLogger());
    expect(timers2.list()).toHaveLength(1);

    // Advance virtual clock to tomorrow 16:00 (past 58-min passive window!) and trigger due handler
    nowMs = Date.parse('2026-12-31T16:00:00+08:00');
    const mockCore2 = {
      timers: timers2,
      injectInternal: vi.fn((text: string, kind?: string) => injected.push({ text, kind })),
      log: nullLogger(),
    } as unknown as CoreApi;

    let capturedOnDue: ((entry: import('cortico/core/types.ts').TimerEntry) => void) | null = null;
    const origOnDue = timers2.onDue.bind(timers2);
    timers2.onDue = (fn) => {
      capturedOnDue = fn;
      origOnDue(fn);
    };

    new AlarmManager(mockCore2, {
      timezone: () => 'Asia/Shanghai',
      now: () => nowMs,
      describeDelivery: (t, s) => world.describeAlarmDelivery(t, s),
    });

    capturedOnDue!(timers2.list()[0]!);
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('qq_send_email');
    expect(injected[0]!.text).toContain('四点有实验别忘啦');

    // Bot calls qq_send_email -> delivers to USER_A's email, blocks unknown USER_C when memberEmails is populated
    const emailTool = world.tools().find((t) => t.name === 'qq_send_email')!;
    const okEmail = String(
      await emailTool.handler(
        { subject: '四点有实验别忘啦', body: '快四点了，别忘了等会儿有实验呀', to_openid: 'USER_A' },
        { role: 'main', log: nullLogger() },
      ),
    );
    expect(okEmail).toContain('[email sent → owner@qq.com]');
    expect(sentEmails).toHaveLength(1);

    const friendEmail = String(
      await emailTool.handler(
        { subject: '提醒', body: '叫你吃饭', to_openid: 'USER_B' },
        { role: 'main', log: nullLogger() },
      ),
    );
    expect(friendEmail).toContain('[email sent → friend@qq.com]');

    const unknownMember = String(
      await emailTool.handler(
        { subject: '提醒', body: 'hi', to_openid: 'USER_UNKNOWN' },
        { role: 'main', log: nullLogger() },
      ),
    );
    expect(unknownMember).toContain('[email unavailable]');

    // qq_context and WebUI lamps expose live QQ Mail readiness
    const ctxTool = world.tools().find((t) => t.name === 'qq_context')!;
    expect(String(await ctxTool.handler({}, { role: 'main', log: nullLogger() }))).toContain('QQ 邮箱提醒通道：已就绪');
    expect(world.webUi('zh').lamps?.[2]?.state).toBe('online');
  });
});
