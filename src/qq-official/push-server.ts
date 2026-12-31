/**
 * Lightweight authenticated HTTP push API for external scripts / cron / Spring Boot services
 * to proactively send QQ group or C2C messages WITHOUT involving the LLM.
 *
 * Endpoints:
 *   GET  /health   - Connection status & known targets count
 *   GET  /targets  - Discovered group_openid / user_openid list (handy for scripting)
 *   POST /push     - Send proactive text / markdown / image message directly via QQ Official API
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { QQOfficialApiError } from './client.ts';
import { parseOfficialConv, type OfficialConv } from './types.ts';

export interface PushRequestInput {
  target: OfficialConv;
  text?: string;
  markdown?: boolean;
  imageUrl?: string;
  imageBase64?: string;
  imageName?: string;
  voiceText?: string;
  recordHistory?: boolean;
}

export interface PushResultItem {
  kind: 'text' | 'image' | 'voice';
  id?: string;
  timestamp?: string;
}

export interface PushServerDeps {
  host: string;
  port: number;
  getToken: () => string;
  getHealth: () => Record<string, unknown>;
  getTargets: () => {
    groups: Array<{ id: string; name: string; lastActiveAt?: string }>;
    privates: Array<{ id: string; name: string; lastActiveAt?: string }>;
  };
  sendProactive: (req: PushRequestInput) => Promise<PushResultItem[]>;
  log?: Logger;
}

const MAX_BODY_BYTES = 12 * 1024 * 1024;

function constantTimeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractRequestToken(req: IncomingMessage): string {
  const headerToken = req.headers['x-push-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { status: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('JSON body must be an object'), { status: 400 });
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err;
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

export class PushHttpServer {
  private readonly deps: PushServerDeps;
  private readonly log: Logger;
  private server: Server | null = null;
  boundPort: number | null = null;

  constructor(deps: PushServerDeps) {
    this.deps = deps;
    this.log = deps.log ?? nullLogger();
  }

  get listening(): boolean {
    return this.server !== null && this.server.listening;
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort ?? this.deps.port;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        this.log.error('推送 HTTP 接口处理异常', { error: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal server error' });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.deps.port, this.deps.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo | null;
    this.boundPort = addr?.port ?? this.deps.port;
    this.log.info('脚本主动推送 HTTP 服务已启动', { host: this.deps.host, port: this.boundPort });
    return this.boundPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = (req.url ?? '/').split('?')[0]!;

    const expectedToken = this.deps.getToken().trim();
    if (!expectedToken) {
      sendJson(res, 503, { ok: false, error: 'Push API token is not configured' });
      return;
    }
    const provided = extractRequestToken(req);
    if (!provided || !constantTimeMatch(expectedToken, provided)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing push token' });
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, ...this.deps.getHealth() });
      return;
    }

    if (method === 'GET' && pathname === '/targets') {
      sendJson(res, 200, { ok: true, ...this.deps.getTargets() });
      return;
    }

    if (method === 'POST' && pathname === '/push') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 400;
        sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }

      const target = this.parseTarget(body);
      if (!target) {
        sendJson(res, 400, {
          ok: false,
          error: 'Invalid target: provide "to" ("group:<group_openid>" or "private:<user_openid>") or "targetType" + "targetId"',
        });
        return;
      }

      const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : undefined;
      const imageUrl = typeof body.imageUrl === 'string' && body.imageUrl.trim() ? body.imageUrl.trim() : undefined;
      const imageBase64 = typeof body.imageBase64 === 'string' && body.imageBase64.trim()
        ? body.imageBase64.trim()
        : undefined;
      const imageName = typeof body.imageName === 'string' && body.imageName.trim()
        ? body.imageName.trim()
        : undefined;
      const voiceText = typeof body.voiceText === 'string' && body.voiceText.trim()
        ? body.voiceText.trim()
        : undefined;
      const markdown = body.markdown === true;
      const recordHistory = body.recordHistory === true;

      if (!text && !imageUrl && !imageBase64 && !voiceText) {
        sendJson(res, 400, { ok: false, error: 'Provide at least one of text, imageUrl, imageBase64, or voiceText' });
        return;
      }

      try {
        const results = await this.deps.sendProactive({
          target,
          text,
          markdown,
          imageUrl,
          imageBase64,
          imageName,
          voiceText,
          recordHistory,
        });
        sendJson(res, 200, { ok: true, target: `${target.kind}:${target.id}`, results });
      } catch (err) {
        if (err instanceof QQOfficialApiError) {
          sendJson(res, 502, {
            ok: false,
            error: err.message,
            errCode: err.errCode,
            traceId: err.traceId,
          });
          return;
        }
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
  }

  private parseTarget(body: Record<string, unknown>): OfficialConv | null {
    if (typeof body.to === 'string') return parseOfficialConv(body.to);
    if (typeof body.targetType === 'string' && typeof body.targetId === 'string') {
      return parseOfficialConv(`${body.targetType.trim()}:${body.targetId.trim()}`);
    }
    return null;
  }
}
