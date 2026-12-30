/**
 * QQ Open Platform WebSocket Gateway driver:
 * - Connects to `/gateway` WSS URL, performs Identify (Op 2) or Resume (Op 6)
 * - Maintains heartbeat loop with missed-ACK detection
 * - Deduplicates repeated event deliveries and reconnects with exponential backoff
 */
import WebSocket from 'ws';
import type { Logger } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { QQOfficialClient } from './client.ts';
import {
  GATEWAY_OP,
  INTENT_GROUP_AND_C2C,
  type GatewayPayload,
  type OfficialDispatchEvent,
  type ReadyEventData,
} from './types.ts';

export type GatewayState = 'offline' | 'connecting' | 'online' | 'error';

export interface QQOfficialGatewayOptions {
  client: QQOfficialClient;
  intents?: number;
  log?: Logger;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  handshakeTimeoutMs?: number;
  dedupMaxSize?: number;
  createWebSocket?: (url: string) => WebSocket;
}

const NON_RESUMABLE_CLOSE_CODES = new Set([4004, 4006, 4007, 4009, 4010, 4011, 4012, 4013, 4014]);
const AUTH_FAILURE_CLOSE_CODE = 4004;
const DEFAULT_DEDUP_MAX = 4096;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

export class QQOfficialGateway {
  private readonly client: QQOfficialClient;
  private readonly intents: number;
  private readonly log: Logger;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly dedupMaxSize: number;
  private readonly createWebSocket: (url: string) => WebSocket;

  private ws?: WebSocket;
  private stopped = true;
  private backoffMs: number;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private missedAcks = 0;

  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private seenIds = new Set<string>();

  private dispatchCbs: Array<(ev: OfficialDispatchEvent) => void> = [];
  private readyCbs: Array<(ready: ReadyEventData) => void> = [];

  state: GatewayState = 'offline';
  lastError = '';
  botUser?: { id: string; username: string };

  constructor(opts: QQOfficialGatewayOptions) {
    this.client = opts.client;
    this.intents = opts.intents ?? INTENT_GROUP_AND_C2C;
    this.log = opts.log ?? nullLogger();
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 1500;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 30_000;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.dedupMaxSize = opts.dedupMaxSize ?? DEFAULT_DEDUP_MAX;
    this.backoffMs = this.reconnectBaseMs;
    this.createWebSocket = opts.createWebSocket ?? ((url) => new WebSocket(url));
  }

  onDispatch(cb: (ev: OfficialDispatchEvent) => void): void {
    this.dispatchCbs.push(cb);
  }

  onReady(cb: (ready: ReadyEventData) => void): void {
    this.readyCbs.push(cb);
  }

  /** Starts connecting to the gateway; returns after the initial connect attempt settles. */
  async start(): Promise<void> {
    this.stopped = false;
    this.backoffMs = this.reconnectBaseMs;
    this.state = 'connecting';
    this.lastError = '';
    await this.connectAttempt();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = undefined;
    this.state = 'offline';
    if (ws) {
      try { ws.close(1000, 'shutdown'); } catch { ws.terminate(); }
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private async connectAttempt(): Promise<void> {
    if (this.stopped) return;
    this.state = 'connecting';
    let url: string;
    let token: string;
    try {
      token = await this.client.getAccessToken();
      const gw = await this.client.getGateway();
      url = gw.url;
    } catch (err) {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.warn('获取 QQ 官方网关地址或 AccessToken 失败', { error: this.lastError });
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = undefined;
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const ws = this.createWebSocket(url);
      this.ws = ws;

      if (this.handshakeTimeoutMs > 0) {
        handshakeTimer = setTimeout(() => {
          if (settled || this.stopped || this.ws !== ws) return;
          this.ws = undefined;
          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
          }
          this.state = 'error';
          this.lastError = `WS handshake timeout (${this.handshakeTimeoutMs}ms)`;
          this.log.warn('QQ 官方网关握手超时，转入后台重连', { timeoutMs: this.handshakeTimeoutMs });
          try { ws.terminate(); } catch { /* ignore */ }
          settle();
          this.scheduleReconnect();
        }, this.handshakeTimeoutMs);
      }

      ws.on('open', () => {
        if (this.stopped || this.ws !== ws) {
          ws.terminate();
          settle();
          return;
        }
        this.log.info('QQ 官方网关 WS 已建立连接', { url });
      });

      ws.on('message', (raw) => {
        if (this.stopped || this.ws !== ws) return;
        this.handleRawFrame(ws, String(raw), token, settle);
      });

      ws.on('error', (err) => {
        this.lastError = err.message;
        this.log.warn('QQ 官方网关 WS 错误', { error: err.message });
      });

      ws.on('close', (code, reasonBuf) => {
        const isCurrent = this.ws === ws;
        const reason = reasonBuf?.toString?.() ?? '';
        if (isCurrent) {
          this.ws = undefined;
          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
          }
          if (!this.stopped) {
            this.state = 'error';
            this.lastError = `WS closed (${code}${reason ? `: ${reason}` : ''})`;
            this.log.warn('QQ 官方网关 WS 已断开', { code, reason });
          }
          if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
            this.sessionId = null;
            this.lastSeq = null;
          }
          if (code === AUTH_FAILURE_CLOSE_CODE) {
            this.client.invalidateToken();
          }
        }
        settle();
        if (isCurrent && !this.stopped) this.scheduleReconnect();
      });
    });
  }

  private handleRawFrame(ws: WebSocket, raw: string, token: string, onReadyOrFail: () => void): void {
    let payload: GatewayPayload;
    try {
      payload = JSON.parse(raw) as GatewayPayload;
    } catch {
      this.log.warn('收到无法解析的网关帧');
      return;
    }

    if (typeof payload.s === 'number') {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case GATEWAY_OP.HELLO: {
        const d = (payload.d ?? {}) as { heartbeat_interval?: number };
        const intervalMs = Math.max(5_000, Number(d.heartbeat_interval) || 45_000);
        this.startHeartbeat(ws, intervalMs);
        if (this.sessionId && this.lastSeq !== null) {
          this.sendJson(ws, {
            op: GATEWAY_OP.RESUME,
            d: {
              token: `QQBot ${token}`,
              session_id: this.sessionId,
              seq: this.lastSeq,
            },
          });
        } else {
          this.sendJson(ws, {
            op: GATEWAY_OP.IDENTIFY,
            d: {
              token: `QQBot ${token}`,
              intents: this.intents,
              shard: [0, 1],
              properties: {
                $os: process.platform,
                $browser: 'qqbot-official',
                $device: 'qqbot-official',
              },
            },
          });
        }
        return;
      }
      case GATEWAY_OP.HEARTBEAT_ACK: {
        this.missedAcks = 0;
        return;
      }
      case GATEWAY_OP.RECONNECT: {
        this.log.info('QQ 网关请求重连 (Op 7)');
        try { ws.close(4000, 'reconnect requested'); } catch { ws.terminate(); }
        return;
      }
      case GATEWAY_OP.INVALID_SESSION: {
        const resumable = payload.d === true;
        this.log.warn('QQ 网关会话无效 (Op 9)', { resumable });
        if (!resumable) {
          this.sessionId = null;
          this.lastSeq = null;
        }
        try { ws.close(4000, 'invalid session'); } catch { ws.terminate(); }
        return;
      }
      case GATEWAY_OP.DISPATCH: {
        const t = payload.t ?? '';
        if (t === 'READY') {
          const ready = payload.d as ReadyEventData;
          if (ready?.session_id) this.sessionId = ready.session_id;
          if (ready?.user) {
            this.botUser = { id: String(ready.user.id ?? ''), username: String(ready.user.username ?? '') };
          }
          this.state = 'online';
          this.lastError = '';
          this.backoffMs = this.reconnectBaseMs;
          this.log.info('QQ 官方机器人鉴权就绪', {
            botId: this.botUser?.id,
            username: this.botUser?.username,
          });
          onReadyOrFail();
          for (const cb of [...this.readyCbs]) {
            try { cb(ready); } catch (err) { this.log.error('onReady 回调异常', { err: String(err) }); }
          }
          return;
        }
        if (t === 'RESUMED') {
          this.state = 'online';
          this.lastError = '';
          this.backoffMs = this.reconnectBaseMs;
          this.log.info('QQ 官方机器人会话已恢复');
          onReadyOrFail();
          return;
        }

        const dedupKey = this.dedupKeyFor(t, payload);
        if (dedupKey && this.isDuplicate(dedupKey)) {
          this.log.debug('忽略重复推送的官方事件', { t, dedupKey });
          return;
        }

        const ev: OfficialDispatchEvent = {
          t,
          id: payload.id,
          s: typeof payload.s === 'number' ? payload.s : undefined,
          d: payload.d,
        };
        for (const cb of [...this.dispatchCbs]) {
          try {
            cb(ev);
          } catch (err) {
            this.log.error('事件处理器异常', { t, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private startHeartbeat(ws: WebSocket, intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.missedAcks = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.missedAcks >= 2) {
        this.log.warn('QQ 网关连续丢失心跳 ACK，主动断开重连');
        ws.terminate();
        return;
      }
      this.missedAcks++;
      this.sendJson(ws, { op: GATEWAY_OP.HEARTBEAT, d: this.lastSeq });
    }, intervalMs);
  }

  private sendJson(ws: WebSocket, value: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(value));
    } catch (err) {
      this.log.warn('发送网关帧失败', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.reconnectMaxMs);
    this.log.info(`${delay}ms 后重连 QQ 官方网关`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.stopped) void this.connectAttempt();
    }, delay);
  }

  private dedupKeyFor(t: string, payload: GatewayPayload): string | null {
    const d = payload.d as { id?: unknown } | undefined;
    if (typeof d?.id === 'string' && d.id) return `${t}:${d.id}`;
    if (typeof payload.id === 'string' && payload.id) return `${t}:${payload.id}`;
    return null;
  }

  private isDuplicate(key: string): boolean {
    if (this.seenIds.has(key)) return true;
    this.seenIds.add(key);
    if (this.seenIds.size > this.dedupMaxSize) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    return false;
  }
}
