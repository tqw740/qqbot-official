import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  formatFriendlyApiError,
  isMarkdownNotAllowedError,
  isMsgSeqDuplicateError,
  QQ_ERR_CONTENT_BLOCKED,
  QQ_ERR_MSG_SEQ_DUPLICATE,
  QQ_ERR_TOKEN_INVALID,
  QQOfficialApiError,
  QQOfficialClient,
} from '../src/qq-official/client.ts';
import { QQOfficialGateway } from '../src/qq-official/gateway.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('QQOfficialClient', () => {
  it('caches AccessToken and refreshes automatically once on 40011027', async () => {
    let tokenFetches = 0;
    let sendCalls = 0;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/app/getAppAccessToken')) {
        tokenFetches++;
        return jsonResponse({ access_token: `tok-${tokenFetches}`, expires_in: '7200' });
      }
      if (url.endsWith('/v2/users/U1/messages')) {
        sendCalls++;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (sendCalls === 1) {
          expect(auth).toBe('QQBot tok-1');
          return jsonResponse({ err_code: QQ_ERR_TOKEN_INVALID, message: 'token expired', trace_id: 'tr-1' }, 401);
        }
        expect(auth).toBe('QQBot tok-2');
        return jsonResponse({ id: 'ROBOT1.0_OK', timestamp: '2026-12-29T10:00:00+08:00' });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof fetch;

    const client = new QQOfficialClient({
      appId: '10001',
      appSecret: 'secret-xyz',
      fetchFn,
      sleep: async () => {},
    });

    const res = await client.sendMessage({ kind: 'private', id: 'U1' }, { msg_type: 0, content: 'hi' });
    expect(res.id).toBe('ROBOT1.0_OK');
    expect(tokenFetches).toBe(2);
    expect(sendCalls).toBe(2);
  });

  it('does not retry non-retryable business errors and formats friendly hints', async () => {
    let calls = 0;
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/app/getAppAccessToken')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      }
      calls++;
      return jsonResponse({ err_code: QQ_ERR_CONTENT_BLOCKED, message: '消息内容违规', trace_id: 'tr-block' }, 400);
    }) as unknown as typeof fetch;

    const client = new QQOfficialClient({
      appId: '10001',
      appSecret: 'secret-xyz',
      fetchFn,
      sleep: async () => {},
    });

    await expect(
      client.sendMessage({ kind: 'group', id: 'G1' }, { msg_type: 0, content: 'bad' }),
    ).rejects.toBeInstanceOf(QQOfficialApiError);
    expect(calls).toBe(1);

    const err = new QQOfficialApiError({
      status: 400,
      errCode: 40054010,
      message: '不允许发送url',
      endpoint: 'POST /v2/groups/G1/messages',
    });
    expect(formatFriendlyApiError(err)).toContain('URL');

    const mdErr = new QQOfficialApiError({
      status: 400,
      errCode: 50056,
      message: '不允许发送markdown content',
      endpoint: 'POST /v2/groups/G1/messages',
    });
    expect(isMarkdownNotAllowedError(mdErr)).toBe(true);
    expect(formatFriendlyApiError(mdErr)).toContain('Markdown');

    const seqErr = new QQOfficialApiError({
      status: 400,
      errCode: QQ_ERR_MSG_SEQ_DUPLICATE,
      message: 'msg_seq duplicate',
      endpoint: 'POST /v2/users/U1/messages',
    });
    expect(isMsgSeqDuplicateError(seqErr)).toBe(true);
    expect(formatFriendlyApiError(seqErr)).toContain('序号重复');
  });

  it('settles QQOfficialGateway.start() on handshake timeout instead of hanging indefinitely', async () => {
    const fakeWs = Object.assign(new EventEmitter(), {
      readyState: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    const fakeClient = {
      getAccessToken: vi.fn(async () => 'tok-1'),
      getGateway: vi.fn(async () => ({ url: 'wss://gateway.test/ws' })),
      invalidateToken: vi.fn(),
    } as unknown as QQOfficialClient;

    const gw = new QQOfficialGateway({
      client: fakeClient,
      handshakeTimeoutMs: 40,
      reconnectBaseMs: 60_000,
      createWebSocket: () => fakeWs as never,
    });

    await gw.start();
    expect(gw.state).toBe('error');
    expect(gw.lastError).toContain('handshake timeout');
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
    await gw.stop();
  });

  it('uploads small media via direct file_data and falls back to 4-step chunked upload when needed', async () => {
    const sample = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const putChunks: Uint8Array[] = [];
    const finishPayloads: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/app/getAppAccessToken')) {
        return jsonResponse({ access_token: 'tok', expires_in: 7200 });
      }
      if (url.endsWith('/v2/groups/G1/files')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.file_data) {
          // Force fallback to chunked upload path
          return jsonResponse({ err_code: 10000, message: 'direct unsupported' }, 400);
        }
        expect(body.upload_id).toBe('up-123');
        expect(body.srv_send_msg).toBe(false);
        return jsonResponse({ file_info: 'FILE_INFO_CHUNKED' });
      }
      if (url.endsWith('/v2/groups/G1/upload_prepare')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.file_size).toBe('10');
        expect(body.md5).toBe(createHash('md5').update(sample).digest('hex'));
        expect(body.sha1).toBe(createHash('sha1').update(sample).digest('hex'));
        return jsonResponse({
          upload_id: 'up-123',
          block_size: '6',
          parts: [
            { index: 0, presigned_url: 'https://cos.test/p0', block_size: '6' },
            { index: 1, presigned_url: 'https://cos.test/p1', block_size: '4' },
          ],
        });
      }
      if (url.startsWith('https://cos.test/')) {
        putChunks.push(new Uint8Array(init?.body as Buffer));
        return new Response('', { status: 200 });
      }
      if (url.endsWith('/v2/groups/G1/upload_part_finish')) {
        finishPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse({});
      }
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof fetch;

    const client = new QQOfficialClient({
      appId: '10001',
      appSecret: 'secret-xyz',
      fetchFn,
      sleep: async () => {},
    });

    const fileInfo = await client.uploadMediaBytes(
      { kind: 'group', id: 'G1' },
      { fileType: 1, bytes: sample, fileName: 'sticker.png' },
    );

    expect(fileInfo).toBe('FILE_INFO_CHUNKED');
    expect(putChunks.map((c) => [...c])).toEqual([
      [1, 2, 3, 4, 5, 6],
      [7, 8, 9, 10],
    ]);
    expect(finishPayloads).toHaveLength(2);
    expect(finishPayloads[0]?.part_index).toBe(0);
    expect(finishPayloads[1]?.part_index).toBe(1);
  });
});
