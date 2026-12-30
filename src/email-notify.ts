/**
 * Zero-dependency SMTPS / SMTP email notifier tailored for QQ Mail (`smtp.qq.com:465`).
 * Sends plain UTF-8 reminder emails via RFC 5321 + AUTH LOGIN + base64 body encoding so
 * QQ's built-in "QQ 邮箱提醒" pops reminders right inside the user's QQ message list
 * without consuming QQ Official Bot's monthly proactive message quota.
 */
import { randomBytes } from 'node:crypto';
import net, { type Socket } from 'node:net';
import tls from 'node:tls';

export const DEFAULT_QQ_SMTP_HOST = 'smtp.qq.com';
export const DEFAULT_QQ_SMTP_PORT = 465;
const DEFAULT_SMTP_TIMEOUT_MS = 15_000;

export interface SmtpMailConfig {
  host: string;
  port: number;
  /** True for implicit TLS (port 465, QQ Mail default); false for plain TCP / STARTTLS. */
  secure?: boolean;
  user: string;
  pass: string;
  fromName?: string;
}

export interface SendMailInput {
  to: string;
  subject: string;
  body: string;
}

export interface SendMailOptions {
  timeoutMs?: number;
  now?: () => Date;
  /** Injectable socket factory for unit tests. */
  connect?: (opts: { host: string; port: number; secure: boolean }) => Socket;
}

const EMAIL_ADDR_RE = /^[^\s<>@,;:"()[\]]+@[^\s<>@,;:"()[\]]+\.[^\s<>@,;:"()[\]]+$/;
const MEMBER_EMAIL_LINE_RE = /^([A-Za-z0-9_-]{4,128})\s*[=:：]\s*([^\s,;；]+)$/;

export function isValidEmailAddress(addr: string): boolean {
  return EMAIL_ADDR_RE.test(addr.trim());
}

/** Parses `OpenID=xxx@qq.com` lines into an OpenID -> email map. */
export function parseMemberEmails(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  for (const part of raw.split(/[\r\n;；]+/)) {
    const line = part.trim();
    if (!line || line.startsWith('#')) continue;
    const m = MEMBER_EMAIL_LINE_RE.exec(line);
    if (!m) continue;
    const openId = m[1]!.trim();
    const email = m[2]!.trim();
    if (openId && isValidEmailAddress(email)) {
      out.set(openId, email);
    }
  }
  return out;
}

/** Encodes a UTF-8 header value with RFC 2047 Base64 so Chinese/emoji display cleanly in QQ Mail. */
export function encodeMimeWord(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  if (/^[\x20-\x7E]+$/.test(clean) && !clean.includes('=?')) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function wrapBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join('\r\n');
}

/** Builds a clean RFC 5322 UTF-8 email message with base64 body transfer encoding. */
export function buildRfc5322Message(opts: {
  from: string;
  fromName?: string;
  to: string;
  subject: string;
  body: string;
  date: Date;
}): string {
  const fromDomain = opts.from.split('@')[1] || 'qqbot.local';
  const msgId = `<${Date.now()}.${randomBytes(6).toString('hex')}@${fromDomain}>`;
  const fromHeader = opts.fromName?.trim()
    ? `${encodeMimeWord(opts.fromName)} <${opts.from}>`
    : `<${opts.from}>`;
  const encodedBody = wrapBase64(Buffer.from(opts.body, 'utf8').toString('base64'));

  return [
    `From: ${fromHeader}`,
    `To: <${opts.to}>`,
    `Subject: ${encodeMimeWord(opts.subject)}`,
    `Date: ${opts.date.toUTCString()}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodedBody,
  ].join('\r\n');
}

interface SmtpReply {
  code: number;
  lines: string[];
  raw: string;
}

class SmtpLineReader {
  private buffer = '';
  private lines: string[] = [];
  private closed = false;
  private failure: Error | null = null;
  private waiter: { resolve: (reply: SmtpReply) => void; reject: (err: Error) => void } | null = null;
  private pendingReplyLines: string[] = [];

  constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.flushLines();
    });
    socket.on('error', (err) => {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    });
    socket.on('close', () => {
      this.closed = true;
      this.fail(new Error('SMTP 连接提前关闭'));
    });
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  private flushLines(): void {
    while (true) {
      const idx = this.buffer.indexOf('\n');
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this.lines.push(line);
    }
    this.tryResolveWaiter();
  }

  private tryResolveWaiter(): void {
    if (!this.waiter) return;
    while (this.lines.length > 0) {
      const line = this.lines.shift()!;
      this.pendingReplyLines.push(line);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (m && m[2] === ' ') {
        const reply: SmtpReply = {
          code: Number(m[1]),
          lines: this.pendingReplyLines,
          raw: this.pendingReplyLines.join('\n'),
        };
        this.pendingReplyLines = [];
        const w = this.waiter;
        this.waiter = null;
        w.resolve(reply);
        return;
      }
    }
  }

  nextReply(timeoutMs: number): Promise<SmtpReply> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<SmtpReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new Error(`SMTP 响应超时 (${timeoutMs}ms)`));
        }
      }, timeoutMs);

      this.waiter = {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.tryResolveWaiter();
      if (this.closed && this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(timer);
        w.reject(this.failure ?? new Error('SMTP 连接已关闭'));
      }
    });
  }
}

function writeSocket(socket: Socket, data: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.write(data, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function assertSmtpCode(reply: SmtpReply, expected: readonly number[], stage: string): void {
  if (!expected.includes(reply.code)) {
    throw new Error(`SMTP ${stage} 失败 (${reply.code}): ${reply.raw.slice(0, 200)}`);
  }
}

/**
 * Sends a single UTF-8 plain-text email over SMTPS (implicit TLS on port 465 by default).
 * Tested for QQ Mail (`smtp.qq.com:465`) using user email + 16-char SMTP authorization code.
 */
export async function sendSmtpEmail(
  cfg: SmtpMailConfig,
  mail: SendMailInput,
  opts: SendMailOptions = {},
): Promise<void> {
  const host = cfg.host.trim() || DEFAULT_QQ_SMTP_HOST;
  const port = Number.isInteger(cfg.port) && cfg.port > 0 ? cfg.port : DEFAULT_QQ_SMTP_PORT;
  const secure = cfg.secure ?? (port === 465);
  const user = cfg.user.trim();
  const pass = cfg.pass.trim();
  const to = mail.to.trim();
  const subject = mail.subject.replace(/[\r\n]+/g, ' ').trim();
  const body = mail.body.trim();

  if (!isValidEmailAddress(user)) throw new Error('发件邮箱格式无效（请填写完整 QQ 邮箱，如 123456@qq.com）');
  if (!pass) throw new Error('未配置邮箱 SMTP 授权码');
  if (!isValidEmailAddress(to)) throw new Error(`收件邮箱格式无效: ${to}`);
  if (!subject) throw new Error('邮件主题不能为空');
  if (!body) throw new Error('邮件正文不能为空');

  const timeoutMs = opts.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
  const socket: Socket = opts.connect
    ? opts.connect({ host, port, secure })
    : (secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port }));

  const reader = new SmtpLineReader(socket);

  const command = async (line: string, expected: readonly number[], stage: string): Promise<SmtpReply> => {
    await writeSocket(socket, `${line}\r\n`);
    const reply = await reader.nextReply(timeoutMs);
    assertSmtpCode(reply, expected, stage);
    return reply;
  };

  try {
    // 1. Server greeting
    const greeting = await reader.nextReply(timeoutMs);
    assertSmtpCode(greeting, [220], '连接握手');

    // 2. EHLO
    await command('EHLO qqbot-official', [250], 'EHLO');

    // 3. AUTH LOGIN
    await command('AUTH LOGIN', [334], 'AUTH LOGIN');
    await command(Buffer.from(user, 'utf8').toString('base64'), [334], '邮箱账号校验');
    await command(Buffer.from(pass, 'utf8').toString('base64'), [235], '邮箱授权码登录');

    // 4. Envelope
    await command(`MAIL FROM:<${user}>`, [250], 'MAIL FROM');
    await command(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO');

    // 5. Data
    await command('DATA', [354], 'DATA');
    const message = buildRfc5322Message({
      from: user,
      fromName: cfg.fromName,
      to,
      subject,
      body,
      date: (opts.now ?? (() => new Date()))(),
    });
    await writeSocket(socket, `${message}\r\n.\r\n`);
    const sent = await reader.nextReply(timeoutMs);
    assertSmtpCode(sent, [250], '发送正文');

    // 6. Polite QUIT (ignore errors if server closes immediately)
    await writeSocket(socket, 'QUIT\r\n').catch(() => {});
  } finally {
    try { socket.end(); } catch { /* ignore */ }
    setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    }, 200).unref();
  }
}
