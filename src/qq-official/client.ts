/**
 * QQ Open Platform API v2 HTTPS client:
 * - AccessToken caching and single-flight refresh (`POST /app/getAppAccessToken`)
 * - Strict error classification and bounded retries (token refresh on 40011027/401, backoff on 5xx)
 * - Direct binary upload (<= 4.5MB) and 4-step chunked upload (`upload_prepare` -> PUT -> `upload_part_finish` -> `files`)
 */
import { createHash } from 'node:crypto';
import type { Logger } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type {
  MediaUploadResponse,
  OfficialConv,
  OfficialGroupInfo,
  OfficialUserInfo,
  SendMessagePayload,
  SendMessageResponse,
  UploadPrepareResponse,
} from './types.ts';

export const DEFAULT_API_BASE_URL = 'https://api.bot.qq.com';
export const SANDBOX_API_BASE_URL = 'https://sandbox.api.bot.qq.com';
export const DEFAULT_TOKEN_URL = 'https://api.bot.qq.com/app/getAppAccessToken';

const DEFAULT_TIMEOUT_MS = 15_000;
const DIRECT_BINARY_UPLOAD_MAX_BYTES = 4_500_000;
const MD5_10M_LIMIT = 10_002_432;
const TOKEN_REFRESH_LEAD_MS = 90_000;
const MAX_SERVER_RETRIES = 2;

export const QQ_ERR_TOKEN_INVALID = 40011027;
export const QQ_ERR_CONTENT_BLOCKED = 40034006;
export const QQ_ERR_CONTENT_INTERCEPTED = 40054017;
export const QQ_ERR_MSG_SEQ_DUPLICATE = 40054005;
export const QQ_ERR_MARKDOWN_NOT_ALLOWED = new Set([50056, 40034029]);
export const QQ_ERR_URL_NOT_ALLOWED = new Set([304003, 40034028, 40034103, 40054010]);
export const QQ_ERR_PASSIVE_EXPIRED = new Set([304027, 304103, 40034005, 40034036, 40034128]);
export const QQ_ERR_PROACTIVE_DISABLED = new Set([40034035, 40034102, 40034105, 40054013, 40073004]);

export function isMarkdownNotAllowedError(err: unknown): boolean {
  if (!(err instanceof QQOfficialApiError)) return false;
  if (err.errCode !== undefined && QQ_ERR_MARKDOWN_NOT_ALLOWED.has(err.errCode)) return true;
  return /不允许发送\s*markdown|markdown.*not\s*allowed|not\s*allowed.*markdown/i.test(err.message);
}

export function isMsgSeqDuplicateError(err: unknown): boolean {
  if (!(err instanceof QQOfficialApiError)) return false;
  if (err.errCode === QQ_ERR_MSG_SEQ_DUPLICATE) return true;
  return /msg_seq|重复发送|duplicate/i.test(err.message);
}

export class QQOfficialApiError extends Error {
  readonly status: number;
  readonly errCode?: number;
  readonly traceId?: string;
  readonly endpoint: string;

  constructor(opts: {
    status: number;
    errCode?: number;
    message: string;
    traceId?: string;
    endpoint: string;
  }) {
    const codePart = opts.errCode !== undefined ? `err_code=${opts.errCode}` : `HTTP ${opts.status}`;
    const tracePart = opts.traceId ? ` (trace_id=${opts.traceId})` : '';
    super(`QQ API ${opts.endpoint} failed [${codePart}]: ${opts.message}${tracePart}`);
    this.name = 'QQOfficialApiError';
    this.status = opts.status;
    this.errCode = opts.errCode;
    this.traceId = opts.traceId;
    this.endpoint = opts.endpoint;
  }
}

export interface QQOfficialClientOptions {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  tokenUrl?: string;
  timeoutMs?: number;
  log?: Logger;
  fetchFn?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryableServerError(err: QQOfficialApiError): boolean {
  if (err.status >= 500 && err.status < 600) return true;
  return err.errCode !== undefined && err.errCode >= 50_000_000 && err.errCode <= 59_999_999;
}

function hashHex(algorithm: 'md5' | 'sha1', bytes: Uint8Array): string {
  return createHash(algorithm).update(bytes).digest('hex');
}

function convBasePath(target: OfficialConv): string {
  const id = encodeURIComponent(target.id);
  return target.kind === 'group' ? `/v2/groups/${id}` : `/v2/users/${id}`;
}

export function formatFriendlyApiError(err: unknown): string {
  if (!(err instanceof QQOfficialApiError)) {
    return err instanceof Error ? err.message : String(err);
  }
  const code = err.errCode;
  if (code === QQ_ERR_CONTENT_BLOCKED || code === QQ_ERR_CONTENT_INTERCEPTED) {
    return `平台内容安全拦截 (${code})：消息包含敏感词或违规表达，请换一种更温和的说法重试。`;
  }
  if (code !== undefined && QQ_ERR_URL_NOT_ALLOWED.has(code)) {
    return `平台拒绝发送链接 (${code})：QQ 官方机器人不允许发送未报备 URL，请去掉网址或改用文字描述后重试。`;
  }
  if (isMarkdownNotAllowedError(err)) {
    return `平台拒绝发送原生 Markdown (${code ?? err.status})：当前机器人未开通 Markdown 权限，请改发纯文本消息。`;
  }
  if (code === QQ_ERR_MSG_SEQ_DUPLICATE) {
    return `平台判定消息序号重复 (${code})：同一条被动回复的 msg_seq 已使用，可换用最新消息或稍后重试。`;
  }
  if (code !== undefined && QQ_ERR_PASSIVE_EXPIRED.has(code)) {
    return `被动回复已过期或超过回复次数上限 (${code})，当前消息无法继续回复。`;
  }
  if (code !== undefined && QQ_ERR_PROACTIVE_DISABLED.has(code)) {
    return `主动消息未开启或对方已拒收 (${code})：需要在 QQ 资料卡开启允许机器人主动发言。`;
  }
  return err.message;
}

export class QQOfficialClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly tokenUrl: string;
  private readonly timeoutMs: number;
  private readonly log: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private cachedToken: { value: string; expiresAt: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(opts: QQOfficialClientOptions) {
    this.appId = opts.appId.trim();
    this.appSecret = opts.appSecret.trim();
    this.apiBaseUrl = (opts.apiBaseUrl || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '');
    this.tokenUrl = (opts.tokenUrl || DEFAULT_TOKEN_URL).trim();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = opts.log ?? nullLogger();
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** Clears cached token (e.g. after 40011027 or gateway auth failure). */
  invalidateToken(): void {
    this.cachedToken = null;
  }

  /** Fetches or returns a valid cached AccessToken. Concurrent callers share one request. */
  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!this.appId || !this.appSecret) {
      throw new Error('QQ Official Bot appId / appSecret not configured');
    }
    const now = this.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt - now > TOKEN_REFRESH_LEAD_MS) {
      return this.cachedToken.value;
    }
    if (!forceRefresh && this.inflightToken) return this.inflightToken;

    const req = this.fetchAccessToken().finally(() => {
      if (this.inflightToken === req) this.inflightToken = null;
    });
    this.inflightToken = req;
    return req;
  }

  private async fetchAccessToken(): Promise<string> {
    const res = await this.fetchFn(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch { /* fall through */ }

    const token = typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
    if (!res.ok || !token) {
      const errCode = typeof parsed.err_code === 'number'
        ? parsed.err_code
        : (typeof parsed.code === 'number' ? parsed.code : undefined);
      const msg = typeof parsed.message === 'string' && parsed.message ? parsed.message : (raw.slice(0, 160) || `HTTP ${res.status}`);
      throw new QQOfficialApiError({
        status: res.status,
        errCode,
        message: msg,
        traceId: typeof parsed.trace_id === 'string' ? parsed.trace_id : (res.headers.get('x-tps-trace-id') ?? undefined),
        endpoint: '/app/getAppAccessToken',
      });
    }
    const expiresSec = Math.max(60, Number(parsed.expires_in) || 7200);
    this.cachedToken = {
      value: token,
      expiresAt: this.now() + expiresSec * 1000,
    };
    return token;
  }

  /** Performs an authenticated QQ Bot OpenAPI request with bounded retry on token expiry and 5xx. */
  async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let tokenRefreshed = false;
    let serverAttempt = 0;

    while (true) {
      const token = await this.getAccessToken(tokenRefreshed);
      const url = `${this.apiBaseUrl}${path}`;
      const headers: Record<string, string> = {
        Authorization: `QQBot ${token}`,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
      }

      const res = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      const raw = res.status === 204 ? '' : await res.text();
      let parsed: Record<string, unknown> | null = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }

      const errCode = parsed && typeof parsed.err_code === 'number' && parsed.err_code !== 0
        ? parsed.err_code
        : (parsed && typeof parsed.code === 'number' && parsed.code !== 0 ? parsed.code : undefined);

      if (res.ok && errCode === undefined) {
        return (parsed ?? {}) as T;
      }

      const traceId = (parsed && typeof parsed.trace_id === 'string' ? parsed.trace_id : undefined)
        ?? res.headers.get('x-tps-trace-id')
        ?? undefined;
      const message = (parsed && typeof parsed.message === 'string' && parsed.message)
        ? parsed.message
        : (raw.slice(0, 200) || `HTTP ${res.status}`);

      const apiErr = new QQOfficialApiError({
        status: res.status,
        errCode,
        message,
        traceId,
        endpoint: `${method} ${path}`,
      });

      if (!tokenRefreshed && (res.status === 401 || errCode === QQ_ERR_TOKEN_INVALID)) {
        this.invalidateToken();
        tokenRefreshed = true;
        this.log.warn('AccessToken 失效，刷新后重试一次', { path, errCode });
        continue;
      }

      if (serverAttempt < MAX_SERVER_RETRIES && isRetryableServerError(apiErr)) {
        serverAttempt++;
        const delayMs = 1000 * (2 ** (serverAttempt - 1)) + Math.floor(Math.random() * 250);
        this.log.warn('QQ OpenAPI 服务端异常，退避重试', { path, attempt: serverAttempt, delayMs, errCode: apiErr.errCode });
        await this.sleep(delayMs);
        continue;
      }

      throw apiErr;
    }
  }

  async getGateway(): Promise<{ url: string }> {
    const res = await this.request<{ url?: string }>('GET', '/gateway');
    if (!res.url) throw new Error('QQ /gateway response missing url');
    return { url: res.url };
  }

  async getMe(): Promise<{ id?: string; username?: string }> {
    return this.request<{ id?: string; username?: string }>('GET', '/users/@me');
  }

  async getGroupInfo(groupOpenId: string): Promise<OfficialGroupInfo> {
    return this.request<OfficialGroupInfo>('GET', `/v2/groups/${encodeURIComponent(groupOpenId)}/info`);
  }

  async getUserInfo(userOpenId: string): Promise<OfficialUserInfo> {
    return this.request<OfficialUserInfo>('GET', `/v2/users/${encodeURIComponent(userOpenId)}/info`);
  }

  async sendMessage(target: OfficialConv, payload: SendMessagePayload): Promise<SendMessageResponse> {
    return this.request<SendMessageResponse>('POST', `${convBasePath(target)}/messages`, payload);
  }

  /** Uploads a public HTTP(S) media URL and returns `file_info` without sending immediately. */
  async uploadMediaByUrl(
    target: OfficialConv,
    opts: { fileType: 1 | 2 | 3 | 4; url: string },
  ): Promise<string> {
    const res = await this.request<MediaUploadResponse>('POST', `${convBasePath(target)}/files`, {
      file_type: opts.fileType,
      url: opts.url,
      srv_send_msg: false,
    });
    if (!res.file_info) throw new Error('QQ media upload returned empty file_info');
    return res.file_info;
  }

  /**
   * Uploads local media bytes without requiring a public CDN:
   * - <= 4.5MB tries single-request `file_data` base64 upload first, falling back to chunked upload.
   * - > 4.5MB directly uses the 4-step chunked upload flow (`upload_prepare` -> PUT -> `upload_part_finish` -> `files`).
   */
  async uploadMediaBytes(
    target: OfficialConv,
    opts: { fileType: 1 | 2 | 3 | 4; bytes: Uint8Array; fileName: string },
  ): Promise<string> {
    if (opts.bytes.byteLength === 0) {
      throw new Error('Cannot upload empty media file');
    }
    if (opts.bytes.byteLength <= DIRECT_BINARY_UPLOAD_MAX_BYTES) {
      try {
        const res = await this.request<MediaUploadResponse>('POST', `${convBasePath(target)}/files`, {
          file_type: opts.fileType,
          srv_send_msg: false,
          file_name: opts.fileName,
          file_data: Buffer.from(opts.bytes).toString('base64'),
        });
        if (res.file_info) return res.file_info;
      } catch (err) {
        this.log.warn('直传富媒体失败，回退至分片上传', {
          target: `${target.kind}:${target.id}`,
          fileName: opts.fileName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return this.uploadMediaChunked(target, opts);
  }

  async uploadMediaChunked(
    target: OfficialConv,
    opts: { fileType: 1 | 2 | 3 | 4; bytes: Uint8Array; fileName: string },
  ): Promise<string> {
    const base = convBasePath(target);
    const md5 = hashHex('md5', opts.bytes);
    const sha1 = hashHex('sha1', opts.bytes);
    const head10m = opts.bytes.byteLength > MD5_10M_LIMIT
      ? opts.bytes.subarray(0, MD5_10M_LIMIT)
      : opts.bytes;
    const md5_10m = head10m === opts.bytes ? md5 : hashHex('md5', head10m);

    const prepared = await this.request<UploadPrepareResponse>('POST', `${base}/upload_prepare`, {
      file_type: opts.fileType,
      file_size: String(opts.bytes.byteLength),
      file_name: opts.fileName,
      md5,
      sha1,
      md5_10m,
    });

    if (!prepared.upload_id) {
      throw new Error('QQ upload_prepare response missing upload_id');
    }

    const defaultBlockSize = Math.max(1, Number(prepared.block_size) || 5 * 1024 * 1024);
    const parts = Array.isArray(prepared.parts) ? prepared.parts : [];
    let offset = 0;

    for (const part of parts) {
      const partSize = Math.max(0, Number(part.block_size) || defaultBlockSize);
      const end = Math.min(opts.bytes.byteLength, offset + partSize);
      const chunk = opts.bytes.subarray(offset, end);
      offset = end;

      const putRes = await this.fetchFn(part.presigned_url, {
        method: 'PUT',
        body: Buffer.from(chunk),
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 30_000)),
      });
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        throw new Error(`QQ chunk PUT failed for part ${part.index} (HTTP ${putRes.status}): ${errText.slice(0, 120)}`);
      }

      await this.request<Record<string, unknown>>('POST', `${base}/upload_part_finish`, {
        upload_id: prepared.upload_id,
        part_index: part.index,
        block_size: String(chunk.byteLength),
        md5: hashHex('md5', chunk),
      });
    }

    const merged = await this.request<MediaUploadResponse>('POST', `${base}/files`, {
      file_type: opts.fileType,
      srv_send_msg: false,
      file_name: opts.fileName,
      upload_id: prepared.upload_id,
    });
    if (!merged.file_info) {
      throw new Error('QQ chunked upload merge returned empty file_info');
    }
    return merged.file_info;
  }
}
