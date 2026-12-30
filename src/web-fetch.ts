/**
 * Safe SSRF-guarded web page text fetcher (`web_fetch`) so the bot can read links and
 * QQ Ark share cards sent by friends without exposing internal/private networks.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ToolDef } from 'cortico/core/types.ts';

export const WEB_FETCH_DEFAULT_MAX_CHARS = 4000;
export const WEB_FETCH_HARD_MAX_CHARS = 8000;
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 1_500_000;
const MAX_REDIRECTS = 4;

const ALLOWED_MIME_RE = /^(?:text\/|application\/(?:json|xml|xhtml\+xml|rss\+xml|atom\+xml))/i;
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);

export interface WebFetchOptions {
  maxChars?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
}

export interface WebFetchResult {
  url: string;
  finalUrl: string;
  contentType: string;
  title?: string;
  description?: string;
  content: string;
  truncated: boolean;
}

/** Returns true when an IPv4 address falls in private, loopback, link-local, CGNAT, multicast, or reserved space. */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/** Returns true when an IPv6 address (or IPv4-mapped IPv6) is non-public. */
export function isPrivateIPv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (ip === '::' || ip === '::1') return true;

  // Handle IPv4-mapped IPv6 (`::ffff:127.0.0.1` or hex `::ffff:7f00:1`)
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (v4Mapped) return isPrivateIPv4(v4Mapped[1]!);

  const v4HexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (v4HexMapped) {
    const hi = parseInt(v4HexMapped[1]!, 16);
    const lo = parseInt(v4HexMapped[2]!, 16);
    return isPrivateIPv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }

  // Extract first hextet
  const firstPart = ip.startsWith('::') ? '0' : ip.split(':')[0] || '0';
  const first = parseInt(firstPart, 16);
  if (Number.isNaN(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (ip.startsWith('100::')) return true; // discard prefix
  if (ip.startsWith('2001:db8:')) return true; // documentation
  return false;
}

export function isPrivateIp(address: string): boolean {
  const cleaned = address.replace(/^\[|\]$/g, '');
  const kind = isIP(cleaned);
  if (kind === 4) return isPrivateIPv4(cleaned);
  if (kind === 6) return isPrivateIPv6(cleaned);
  return true;
}

async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('无效的网页链接');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 链接，拒绝协议：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝携带认证信息的链接');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('链接缺少主机名');
  if (
    BLOCKED_HOSTNAMES.has(host)
    || host.endsWith('.local')
    || host.endsWith('.localhost')
    || host.endsWith('.internal')
    || host.endsWith('.lan')
  ) {
    throw new Error(`拒绝访问本地或内网地址：${host}`);
  }

  const hostWithoutBrackets = host.replace(/^\[|\]$/g, '');
  if (isIP(hostWithoutBrackets)) {
    if (isPrivateIp(hostWithoutBrackets)) {
      throw new Error(`拒绝访问私网或回环 IP：${hostWithoutBrackets}`);
    }
    return parsed;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookupFn(host);
  } catch {
    throw new Error(`无法解析域名：${host}`);
  }
  if (!resolved.length) throw new Error(`域名未返回可用地址：${host}`);
  for (const item of resolved) {
    if (isPrivateIp(item.address)) {
      throw new Error(`域名 ${host} 解析到内网地址，已拦截访问`);
    }
  }
  return parsed;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes * 4) {
    throw new Error(`响应体积过大 (${declaredLen} 字节)`);
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return new Uint8Array(ab.slice(0, maxBytes));
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength >= maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function detectCharset(contentType: string, bytes: Uint8Array): string {
  const ctMatch = /charset\s*=\s*["']?([A-Za-z0-9_-]+)/i.exec(contentType);
  if (ctMatch?.[1]) return ctMatch[1].toLowerCase();
  const head = Buffer.from(bytes.subarray(0, Math.min(2048, bytes.byteLength))).toString('latin1');
  const metaMatch = /<meta[^>]+charset\s*=\s*["']?([A-Za-z0-9_-]+)/i.exec(head);
  if (metaMatch?.[1]) return metaMatch[1].toLowerCase();
  return 'utf-8';
}

function decodeText(bytes: Uint8Array, contentType: string): string {
  const rawCharset = detectCharset(contentType, bytes);
  const normalized = rawCharset === 'gb2312' || rawCharset === 'gbk' ? 'gb18030' : rawCharset;
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return NAMED_ENTITIES[lower] ?? full;
  });
}

function extractMetaContent(html: string, keyPattern: RegExp): string | undefined {
  const tagRe = /<meta\b[^>]*>/gi;
  for (const m of html.matchAll(tagRe)) {
    const tag = m[0];
    if (!keyPattern.test(tag)) continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const value = (contentMatch?.[1] ?? contentMatch?.[2] ?? '').trim();
    if (value) return decodeHtmlEntities(value);
  }
  return undefined;
}

/** Extracts title, description, and readable plain text from raw HTML. */
export function extractReadableHtml(html: string): { title?: string; description?: string; text: string } {
  const ogTitle = extractMetaContent(html, /\bproperty\s*=\s*["']og:title["']/i);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (ogTitle || (titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '')) || undefined;
  const description = extractMetaContent(html, /\b(?:name|property)\s*=\s*["'](?:og:description|description)["']/i);

  // Strip noisy non-content sections
  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Prefer primary content containers (WeChat #js_content, <article>, <main>) when substantial
  const preferred =
    /<div\b[^>]*\bid\s*=\s*["']js_content["'][^>]*>([\s\S]*?)<\/div>/i.exec(cleaned)?.[1]
    ?? /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned)?.[1]
    ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned)?.[1];

  const candidate = preferred && preferred.replace(/<[^>]+>/g, '').trim().length >= 120
    ? preferred
    : (/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned)?.[1] ?? cleaned);

  const withoutChrome = candidate.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const text = decodeHtmlEntities(
    withoutChrome
      .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote|pre|dt|dd)>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, description, text };
}

/** Fetches a public web page with SSRF protection, redirect validation, and readable text extraction. */
export async function fetchWebPage(rawUrl: string, opts: WebFetchOptions = {}): Promise<WebFetchResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const lookupFn = opts.lookupFn ?? ((host: string) => lookup(host, { all: true }));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = Math.min(
    WEB_FETCH_HARD_MAX_CHARS,
    Math.max(500, Math.trunc(opts.maxChars ?? WEB_FETCH_DEFAULT_MAX_CHARS)),
  );

  let current = await assertSafePublicUrl(rawUrl, lookupFn);

  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    res = await fetchFn(current.href, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; QQBot-Official/1.0; +https://github.com/tqw740/qqbot-official)',
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`重定向缺少目标地址 (HTTP ${res.status})`);
      if (hop === MAX_REDIRECTS) throw new Error(`重定向次数过多 (超过 ${MAX_REDIRECTS} 次)`);
      const nextUrl = new URL(location, current).href;
      current = await assertSafePublicUrl(nextUrl, lookupFn);
      continue;
    }
    break;
  }

  if (!res) throw new Error('未能获得网页响应');
  if (!res.ok) throw new Error(`网页返回错误状态 HTTP ${res.status}`);

  const contentType = (res.headers.get('content-type') || 'text/html').split(';')[0]!.trim().toLowerCase();
  if (!ALLOWED_MIME_RE.test(contentType)) {
    throw new Error(`不支持读取该内容类型：${contentType}（仅支持网页与纯文本）`);
  }

  const bytes = await readBoundedBytes(res, MAX_RESPONSE_BYTES);
  const rawText = decodeText(bytes, res.headers.get('content-type') || contentType);

  let title: string | undefined;
  let description: string | undefined;
  let extracted: string;

  if (contentType.includes('html')) {
    const parsed = extractReadableHtml(rawText);
    title = parsed.title;
    description = parsed.description;
    extracted = parsed.text;
  } else {
    extracted = rawText.trim();
  }

  if (!extracted && description) extracted = description;
  const truncated = extracted.length > maxChars;
  const content = truncated ? `${extracted.slice(0, maxChars)}\n…(已截断)` : extracted;

  return {
    url: rawUrl,
    finalUrl: current.href,
    contentType,
    title,
    description,
    content: content || '(页面正文为空，可能需要登录或由前端动态渲染)',
    truncated,
  };
}

export const WEB_FETCH_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_fetch',
  description:
    'Fetch and read the readable text of a public web page URL (such as an article, Zhihu/Bilibili/WeChat share card, blog post, or GitHub page). Use when a friend shares a link or card and you want to see what it actually says.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      url: {
        type: 'string',
        description: 'Public http:// or https:// URL to fetch.',
      },
      maxChars: {
        type: 'integer',
        minimum: 500,
        maximum: WEB_FETCH_HARD_MAX_CHARS,
        default: WEB_FETCH_DEFAULT_MAX_CHARS,
        description: 'Optional character limit for extracted text (default 4000).',
      },
    },
    required: ['url'],
  },
};

export function webFetchTool(opts?: Omit<WebFetchOptions, 'maxChars'>): ToolDef {
  return {
    ...WEB_FETCH_DECL,
    handler: async (args) => {
      const url = typeof args.url === 'string' ? args.url.trim() : '';
      if (!url) return '[bad input] url 不能为空';
      const maxChars = typeof args.maxChars === 'number' ? args.maxChars : undefined;
      try {
        const res = await fetchWebPage(url, { ...opts, maxChars });
        const lines: string[] = [];
        if (res.title) lines.push(`标题：${res.title}`);
        if (res.description && (!res.content.includes(res.description.slice(0, 30)))) {
          lines.push(`摘要：${res.description}`);
        }
        lines.push(`来源：${res.finalUrl}`, '', res.content, '');
        lines.push('⚠ 转述给 QQ 好友时请用口语概括，不要在回复里贴原始网址，并注意避免违规内容。');
        return lines.join('\n').trim();
      } catch (err) {
        return `[fetch failed] ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
