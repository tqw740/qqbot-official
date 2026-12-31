/**
 * Alibaba Cloud Model Studio (DashScope) WebSocket TTS + pure-WASM Tencent SILK v3 encoder
 * for sending playable native voice bubbles (`file_type: 3`) via QQ Official Bot API v2.
 *
 * Wire protocol mirrors DashScope Python SDK 2.0 (`dashscope.resources.audio.tts.Tts` +
 * `dashscope.transport.ws.WsSession`):
 *   - Endpoint: `wss://{workspace}.{region}.maas.aliyuncs.com/api-ws/v1/inference`
 *     (falls back to legacy `wss://dashscope.aliyuncs.com/api-ws/v1/inference` when workspace is blank)
 *   - Headers: `Authorization: Bearer <apiKey>` and optional `X-DashScope-WorkSpace: <workspace>`
 *   - Handshake: `run-task` -> wait `task-started` -> `continue-task` + `finish-task` -> collect
 *     binary PCM/WAV frames until `task-finished` (or reject on `task-failed`)
 *   - Encoding: 24kHz mono 16-bit PCM -> Tencent `\x02#!SILK_V3` via `silk-wasm` (no ffmpeg required)
 */
import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import { encode as encodeSilk, isSilk, isWav } from 'silk-wasm';
import { stripQQFaceTags } from './qface-map.ts';

export const DEFAULT_TTS_REGION = 'cn-beijing';
export const DEFAULT_TTS_MODEL = 'qwen-audio-3.1-tts-plus';
export const DEFAULT_TTS_VOICE = '';
export const DEFAULT_TTS_SAMPLE_RATE = 24_000;
export const DEFAULT_TTS_TIMEOUT_MS = 30_000;
export const MAX_TTS_TEXT_CHARS = 240;
export const MAX_QQ_VOICE_DURATION_MS = 59_000;

const SAFE_DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const WS_INFERENCE_PATH = '/api-ws/v1/inference';

const LEGACY_WS_HOSTS: Record<string, string> = {
  'cn-beijing': 'wss://dashscope.aliyuncs.com',
  'cn-hongkong': 'wss://cn-hongkong.dashscope.aliyuncs.com',
  'ap-southeast-1': 'wss://dashscope-intl.aliyuncs.com',
  'us-east-1': 'wss://dashscope-intl.aliyuncs.com',
  'eu-central-1': 'wss://dashscope-intl.aliyuncs.com',
  'ap-northeast-1': 'wss://dashscope-intl.aliyuncs.com',
};

export interface DashScopeTtsConfig {
  apiKey: string;
  workspace?: string;
  region?: string;
  model: string;
  voice: string;
  sampleRate?: number;
  /** Speech rate multiplier (0.5 - 2.0); omitted on wire when 1. */
  rate?: number;
  /** Pitch multiplier (0.5 - 2.0); omitted on wire when 1. */
  pitch?: number;
  /** Output volume (0 - 100); omitted on wire when 50. */
  volume?: number;
  /** Optional WebSocket URL override (e.g. private gateway or unit tests). */
  wsUrl?: string;
  timeoutMs?: number;
}

export interface DashScopePcmResult {
  audio: Uint8Array;
  sampleRate: number;
  taskId: string;
  requestId?: string;
}

export interface SynthesizedVoiceResult {
  silk: Uint8Array;
  durationMs: number;
  sampleRate: number;
  spokenText: string;
  requestId?: string;
}

export class DashScopeTtsError extends Error {
  readonly code?: string;
  readonly requestId?: string;
  readonly statusCode?: number;

  constructor(opts: { message: string; code?: string; requestId?: string; statusCode?: number }) {
    const codePart = opts.code
      ? `code=${opts.code}`
      : (opts.statusCode ? `HTTP ${opts.statusCode}` : 'TTS_ERROR');
    const reqPart = opts.requestId ? ` (request_id=${opts.requestId})` : '';
    super(`DashScope TTS failed [${codePart}]: ${opts.message}${reqPart}`);
    this.name = 'DashScopeTtsError';
    this.code = opts.code;
    this.requestId = opts.requestId;
    this.statusCode = opts.statusCode;
  }
}

export function formatFriendlyTtsError(err: unknown): string {
  if (err instanceof DashScopeTtsError) {
    if (err.code === 'Model.AccessDenied' || err.statusCode === 403) {
      return `百炼语音合成无权限 (${err.code ?? 403})：请确认业务空间已授权对应 TTS 模型，且 API Key 属于该空间。`;
    }
    if (err.code === 'InvalidApiKey' || err.statusCode === 401) {
      return `百炼 API Key 无效或未配置 (${err.code ?? 401})：请检查 DASHSCOPE_API_KEY / WebUI 中的百炼密钥。`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves the DashScope WebSocket inference endpoint using the same gateway rules as
 * DashScope Python SDK 2.0 (`workspace_ws_url`).
 */
export function buildDashScopeTtsWsUrl(opts: {
  workspace?: string;
  region?: string;
  wsUrl?: string;
}): string {
  const explicit = opts.wsUrl?.trim();
  if (explicit) return explicit;

  const region = (opts.region?.trim() || DEFAULT_TTS_REGION).toLowerCase();
  if (!SAFE_DNS_LABEL_RE.test(region)) {
    throw new Error(`无效的百炼地域 "${opts.region}"，例如应为 cn-beijing`);
  }

  const workspace = opts.workspace?.trim().toLowerCase() || '';
  if (workspace) {
    if (!SAFE_DNS_LABEL_RE.test(workspace)) {
      throw new Error(`无效的百炼业务空间 ID "${opts.workspace}"，应为类似 llm-xxxx 的小写字母数字与短横线`);
    }
    return `wss://${workspace}.${region}.maas.aliyuncs.com${WS_INFERENCE_PATH}`;
  }

  const legacyHost = LEGACY_WS_HOSTS[region];
  if (!legacyHost) {
    throw new Error(`地域 "${region}" 未配置业务空间 ID 时无默认共享网关，请填写 DASHSCOPE_WORKSPACE`);
  }
  return `${legacyHost}${WS_INFERENCE_PATH}`;
}

/**
 * Cleans conversational text for natural Chinese TTS synthesis:
 * - Removes QQ face tags, markdown wrappers, URLs, and Unicode emoji pictographs
 * - Collapses newlines into natural Chinese comma pauses instead of awkward spaces
 * - Truncates gracefully within `maxChars` so QQ voice bubbles stay well under the 60s cap
 */
export function sanitizeTtsText(raw: string, maxChars = MAX_TTS_TEXT_CHARS): string {
  let text = stripQQFaceTags(raw ?? '');
  // Strip rendered QQ face placeholders like `[表情:呲牙]` or `[face:123]`
  text = text.replace(/\[(?:表情|face):[^\]]*\]/gi, '');
  // Convert markdown links `[label](url)` -> `label`
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi, '$1');
  // Remove bare URLs
  text = text.replace(/\bhttps?:\/\/[^\s<>()[\]"'，。！？；：]+/gi, '');
  // Strip common markdown emphasis / code ticks / heading markers
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/(^|\n)\s*#{1,6}\s+/g, '$1');
  // Strip emoji pictographs & variation selectors so TTS won't read symbols aloud
  text = text.replace(/[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu, '');
  // Turn line breaks into natural pauses when not already ending with punctuation
  text = text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, idx, arr) => {
      if (idx === arr.length - 1) return line;
      return /[，。！？、；：,.!?;:…~～]$/.test(line) ? line : `${line}，`;
    })
    .join('');
  // Collapse redundant spaces
  text = text.replace(/[ \t]{2,}/g, ' ').trim();

  if (text.length > maxChars) {
    const sliced = text.slice(0, maxChars);
    // Prefer cutting at the last natural sentence/clause punctuation within the trailing third
    const minCut = Math.floor(maxChars * 0.6);
    let cutIdx = -1;
    for (let i = sliced.length - 1; i >= minCut; i--) {
      if ('。！？；，.!?;,'.includes(sliced[i]!)) {
        cutIdx = i + 1;
        break;
      }
    }
    text = (cutIdx > 0 ? sliced.slice(0, cutIdx) : sliced).trim();
  }
  return text;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as Uint8Array);
}

/**
 * Extracts raw 16-bit mono PCM bytes and sample rate if the input carries a RIFF/WAV header
 * (including streaming WAV headers whose `data` chunk length may be 0 or 0xFFFFFFFF).
 */
export function unwrapWavIfPresent(
  bytes: Uint8Array,
  fallbackSampleRate: number,
): { pcm: Uint8Array; sampleRate: number } {
  if (!isWav(bytes) || bytes.byteLength < 44) {
    const aligned = bytes.byteLength & ~1;
    return { pcm: bytes.subarray(0, aligned), sampleRate: fallbackSampleRate };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sampleRate = fallbackSampleRate;
  let offset = 12; // Skip "RIFF" + size + "WAVE"
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= bytes.byteLength) {
      const sr = view.getUint32(bodyStart + 4, true);
      if (sr > 0) sampleRate = sr;
    } else if (chunkId === 'data') {
      const remaining = bytes.byteLength - bodyStart;
      const useLen = chunkSize > 0 && chunkSize <= remaining ? chunkSize : remaining;
      const aligned = useLen & ~1;
      return {
        pcm: bytes.subarray(bodyStart, bodyStart + aligned),
        sampleRate,
      };
    }
    if (chunkSize === 0 || bodyStart + chunkSize > bytes.byteLength) break;
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  const fallback = bytes.subarray(44);
  return { pcm: fallback.subarray(0, fallback.byteLength & ~1), sampleRate };
}

/** Synthesizes spoken text into raw 16-bit mono PCM bytes via DashScope WebSocket TTS. */
export async function synthesizeDashScopePcm(
  cfg: DashScopeTtsConfig,
  text: string,
): Promise<DashScopePcmResult> {
  const apiKey = cfg.apiKey.trim();
  const model = cfg.model.trim();
  const voice = cfg.voice.trim();
  const workspace = cfg.workspace?.trim() || undefined;
  const sampleRate = cfg.sampleRate ?? DEFAULT_TTS_SAMPLE_RATE;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;

  if (!apiKey) throw new DashScopeTtsError({ message: '未配置百炼 API Key (DASHSCOPE_API_KEY)', code: 'InvalidApiKey' });
  if (!model) throw new DashScopeTtsError({ message: '未配置语音合成模型 (ttsModel)' });
  if (!voice) throw new DashScopeTtsError({ message: '未配置复刻音色 ID (ttsVoice)' });
  if (!text.trim()) throw new DashScopeTtsError({ message: '待合成文本不能为空' });

  const wsUrl = buildDashScopeTtsWsUrl({
    workspace,
    region: cfg.region,
    wsUrl: cfg.wsUrl,
  });

  const taskId = randomUUID().replace(/-/g, '');
  const parameters: Record<string, unknown> = {
    voice,
    format: 'pcm',
    sample_rate: sampleRate,
    text_type: 'PlainText',
  };
  if (typeof cfg.volume === 'number' && Number.isFinite(cfg.volume) && cfg.volume !== 50) {
    parameters.volume = Math.max(0, Math.min(100, Math.round(cfg.volume)));
  }
  if (typeof cfg.rate === 'number' && Number.isFinite(cfg.rate) && cfg.rate !== 1) {
    parameters.rate = Math.max(0.5, Math.min(2, Number(cfg.rate.toFixed(2))));
  }
  if (typeof cfg.pitch === 'number' && Number.isFinite(cfg.pitch) && cfg.pitch !== 1) {
    parameters.pitch = Math.max(0.5, Math.min(2, Number(cfg.pitch.toFixed(2))));
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': 'qqbot-official/0.1.0',
  };
  if (workspace) {
    headers['X-DashScope-WorkSpace'] = workspace;
  }

  return new Promise<DashScopePcmResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let started = false;
    let requestId: string | undefined;

    const ws = new WebSocket(wsUrl, {
      headers,
      handshakeTimeout: Math.min(timeoutMs, 15_000),
    });

    const timer = setTimeout(() => {
      finishError(new DashScopeTtsError({
        message: `语音合成超时 (${timeoutMs}ms)`,
        code: 'Timeout',
        requestId,
      }));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeAllListeners();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch { /* ignore */ }
    };

    const finishOk = (result: DashScopePcmResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const sendFrame = (action: string, payload: Record<string, unknown>) => {
      ws.send(JSON.stringify({
        header: {
          action,
          task_id: taskId,
          streaming: 'duplex',
        },
        payload,
      }));
    };

    ws.on('unexpected-response', (_req, res) => {
      const bodyChunks: Buffer[] = [];
      res.on('data', (c: Buffer) => bodyChunks.push(c));
      res.on('end', () => {
        const rawBody = Buffer.concat(bodyChunks).toString('utf8').trim();
        let code: string | undefined;
        let message = rawBody.slice(0, 200) || `WebSocket handshake rejected (HTTP ${res.statusCode ?? 0})`;
        let reqId = typeof res.headers['x-request-id'] === 'string' ? res.headers['x-request-id'] : undefined;
        try {
          const parsed = JSON.parse(rawBody) as Record<string, unknown>;
          if (typeof parsed.code === 'string') code = parsed.code;
          if (typeof parsed.message === 'string' && parsed.message) message = parsed.message;
          if (typeof parsed.request_id === 'string' && parsed.request_id) reqId = parsed.request_id;
        } catch { /* non-JSON handshake body */ }
        finishError(new DashScopeTtsError({
          message,
          code,
          statusCode: res.statusCode,
          requestId: reqId,
        }));
      });
    });

    ws.on('error', (err) => {
      finishError(new DashScopeTtsError({
        message: err instanceof Error ? err.message : String(err),
        requestId,
      }));
    });

    ws.on('open', () => {
      try {
        sendFrame('run-task', {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model,
          parameters,
          input: {},
        });
      } catch (err) {
        finishError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const buf = rawDataToBuffer(data);
        if (buf.byteLength > 0) chunks.push(buf);
        return;
      }

      const rawText = rawDataToBuffer(data).toString('utf8');
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        finishError(new DashScopeTtsError({
          message: `收到非法 JSON 帧: ${rawText.slice(0, 120)}`,
          requestId,
        }));
        return;
      }

      const header = (event.header && typeof event.header === 'object')
        ? (event.header as Record<string, unknown>)
        : null;
      if (!header) {
        finishError(new DashScopeTtsError({ message: '缺少 WebSocket 事件 header', requestId }));
        return;
      }

      if (typeof header.request_id === 'string' && header.request_id.trim()) {
        requestId = header.request_id.trim();
      }
      if (header.task_id !== undefined && header.task_id !== null && header.task_id !== taskId) {
        return;
      }

      const evName = header.event;
      if (evName === 'task-started') {
        if (!started) {
          started = true;
          try {
            sendFrame('continue-task', { input: { text } });
            sendFrame('finish-task', { input: {} });
          } catch (err) {
            finishError(err instanceof Error ? err : new Error(String(err)));
          }
        }
        return;
      }

      if (evName === 'task-failed') {
        finishError(new DashScopeTtsError({
          message: typeof header.error_message === 'string' && header.error_message
            ? header.error_message
            : 'DashScope TTS task failed',
          code: typeof header.error_code === 'string' ? header.error_code : undefined,
          requestId,
        }));
        return;
      }

      if (evName === 'task-finished') {
        const audio = Buffer.concat(chunks);
        if (audio.byteLength === 0) {
          finishError(new DashScopeTtsError({
            message: '语音合成返回了空音频流',
            code: 'EmptyAudio',
            requestId,
          }));
          return;
        }
        finishOk({
          audio: new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength),
          sampleRate,
          taskId,
          requestId,
        });
      }
    });

    ws.on('close', (code, reason) => {
      if (!settled) {
        const reasonStr = reason.toString('utf8').trim();
        finishError(new DashScopeTtsError({
          message: `连接在合成完成前断开 (code=${code}${reasonStr ? `, ${reasonStr}` : ''})`,
          requestId,
        }));
      }
    });
  });
}

/** Encodes raw 16-bit mono PCM (or WAV) bytes into Tencent QQ SILK v3 (`.silk`). */
export async function encodePcmToSilk(
  audio: Uint8Array,
  sampleRate = DEFAULT_TTS_SAMPLE_RATE,
): Promise<{ silk: Uint8Array; durationMs: number; sampleRate: number }> {
  if (audio.byteLength === 0) {
    throw new Error('无法编码空音频为 SILK');
  }
  if (isSilk(audio)) {
    return { silk: audio, durationMs: 0, sampleRate };
  }
  const unwrapped = unwrapWavIfPresent(audio, sampleRate);
  if (unwrapped.pcm.byteLength < 4) {
    throw new Error('有效 PCM 音频数据为空，无法编码为 SILK');
  }
  const encoded = await encodeSilk(unwrapped.pcm, unwrapped.sampleRate);
  return {
    silk: encoded.data,
    durationMs: encoded.duration,
    sampleRate: unwrapped.sampleRate,
  };
}

/** Full pipeline: sanitize text -> DashScope WebSocket TTS -> pure-WASM Tencent SILK v3 bytes. */
export async function synthesizeVoiceSilk(
  cfg: DashScopeTtsConfig,
  rawText: string,
): Promise<SynthesizedVoiceResult> {
  const spokenText = sanitizeTtsText(rawText);
  if (!spokenText) {
    throw new DashScopeTtsError({ message: '清理表情与格式后没有可朗读的文字内容' });
  }
  const pcmRes = await synthesizeDashScopePcm(cfg, spokenText);
  const silkRes = await encodePcmToSilk(pcmRes.audio, pcmRes.sampleRate);
  return {
    silk: silkRes.silk,
    durationMs: silkRes.durationMs,
    sampleRate: silkRes.sampleRate,
    spokenText,
    requestId: pcmRes.requestId,
  };
}
