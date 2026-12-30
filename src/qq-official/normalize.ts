/**
 * Normalization between QQ Open Platform API v2 payloads and plain text for the LLM.
 * Pure functions for easy unit testing.
 */
import { shortTime } from 'cortico/core/util.ts';
import type { BufferedImageRef } from './group-buffer.ts';
import { replaceQQFaces, stripQQFaceTags } from './qface-map.ts';
import type {
  ArkData,
  C2CMessageEvent,
  GroupMessageEvent,
  MessageAttachment,
  MsgElement,
  SendMessagePayload,
} from './types.ts';

export interface RenderIncomingOptions {
  timezone: string;
  convLabel: string;
  shortId?: number;
  selfName?: string;
  /** User-configured or learned remark/alias; takes priority over platform nicknames. */
  aliasOf?: (openId: string) => string | undefined;
  nameOf?: (openId: string) => string | undefined;
  /** Whether the active model accepts image blobs directly. */
  canUseImages: boolean;
}

export interface RenderedOfficialIncoming {
  text: string;
  body: string;
  senderId: string;
  senderName: string;
  timestampMs: number;
  images: BufferedImageRef[];
  mentionedSelf: boolean;
}

const IMAGE_MIME_RE = /^image\//i;
const GIF_RE = /image\/gif|\.gif(\?|#|$)/i;
const MENTION_TAG_RE = /<@([A-Za-z0-9_-]+)>/g;
const INLINE_AT_RE = /<at\s+(?:id|openid|qq)="([A-Za-z0-9_-]+|all)"\s*\/>/gi;
const MEMBER_ALIAS_LINE_RE = /^([A-Za-z0-9_-]{4,128})\s*[=:：]\s*(.+)$/;
const ASCII_ONLY_RE = /^[\x00-\x7F]+$/;
const FULL_URL_RE = /\bhttps?:\/\/[^\s<>()[\]"'，。！？；：]+/gi;
const BARE_URL_RE = /(?<![A-Za-z0-9_@/.:-])(?:www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|[A-Za-z0-9-]{2,63}(?:\.[A-Za-z0-9-]{1,63})*\.(?:com|cn|net|org|io|dev|app|top|xyz|cc|tv|me|gov|edu|co|ai|gg|uk|jp|hk|tw|info|biz|vip|icu|site|online|tech|cloud|pro)(?=\/|:|\b)|localhost:\d{2,5}|(?:\d{1,3}\.){3}\d{1,3}:\d{2,5})(?:\/[^\s<>()[\]"'，。！？；：]*)?/gi;

/** Detects HTTP(S) URLs and bare domains/host:port strings likely to be rejected by QQ Official Bot API. */
export function detectBlockedUrls(text: string): string[] {
  if (!text) return [];
  const matches = new Set<string>();
  const stripped = text.replace(FULL_URL_RE, (m) => {
    matches.add(m);
    return ' ';
  });
  for (const m of stripped.matchAll(BARE_URL_RE)) {
    if (m[0]) matches.add(m[0]);
  }
  return [...matches];
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function shortOpenId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/** Parses `OpenID=称呼` / `OpenID: 称呼` lines into a map of OpenID -> nickname. */
export function parseMemberAliases(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  for (const part of raw.split(/[\r\n;；]+/)) {
    const line = part.trim();
    if (!line || line.startsWith('#')) continue;
    const m = MEMBER_ALIAS_LINE_RE.exec(line);
    if (!m) continue;
    const id = m[1]!.trim();
    const alias = m[2]!.trim().slice(0, 24);
    if (id && alias) out.set(id, alias);
  }
  return out;
}

/** Formats an OpenID -> nickname map back into canonical `OpenID=称呼` lines. */
export function formatMemberAliases(aliases: ReadonlyMap<string, string>): string {
  return [...aliases.entries()].map(([id, name]) => `${id}=${name}`).join('\n');
}

/** Parses comma/newline/semicolon separated bot aliases (deduplicated, min length 2). */
export function parseAliasList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,，;；]+/)) {
    const item = part.trim();
    if (item.length < 2) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Checks whether spoken text mentions any bot name/alias.
 * Pure ASCII names (e.g. "Coo") enforce ASCII alphanumeric boundaries so "cool" or "cookie" won't trigger,
 * while still matching mixed CJK sentences like "Coo在吗".
 */
export function matchesAnyAlias(text: string, aliases: readonly string[]): boolean {
  const cleaned = text.trim();
  if (!cleaned || aliases.length === 0) return false;
  const lower = cleaned.toLowerCase();
  for (const raw of aliases) {
    const alias = raw.trim();
    if (alias.length < 2) continue;
    if (ASCII_ONLY_RE.test(alias)) {
      const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(alias)}(?![A-Za-z0-9])`, 'i');
      if (re.test(cleaned)) return true;
    } else if (lower.includes(alias.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Extracts plain spoken text from a group event (with raw `<@openid>` tags removed) for alias matching. */
export function extractSpokenGroupText(ev: GroupMessageEvent): string {
  const parts: string[] = [];
  if (isNonEmptyString(ev.content)) {
    const stripped = stripQQFaceTags(ev.content).replace(MENTION_TAG_RE, ' ').trim();
    if (stripped) parts.push(stripped);
  }
  for (const att of ev.attachments ?? []) {
    if (isNonEmptyString(att.asr_refer_text)) {
      parts.push(att.asr_refer_text.trim());
    }
  }
  return parts.join(' ').trim();
}

export function looksLikeGifAttachment(att: MessageAttachment): boolean {
  return GIF_RE.test(att.content_type ?? '') || GIF_RE.test(att.filename ?? '') || GIF_RE.test(att.url ?? '');
}

export function isImageAttachment(att: MessageAttachment): boolean {
  if (att.content_type && IMAGE_MIME_RE.test(att.content_type)) return true;
  const nameOrUrl = `${att.filename ?? ''} ${att.url ?? ''}`;
  return /\.(png|jpe?g|gif|webp|bmp)(\?|#|\s|$)/i.test(nameOrUrl);
}

export function renderArkData(ark: ArkData | undefined): { text: string; previewUrl?: string } {
  if (!ark) return { text: '' };
  const fields = ark.fields ?? {};
  const source = isNonEmptyString(fields.source)
    ? fields.source.trim()
    : (isNonEmptyString(fields.tag) ? fields.tag.trim() : undefined);
  const title = isNonEmptyString(fields.title)
    ? fields.title.trim()
    : (isNonEmptyString(fields.desc) ? fields.desc.trim() : undefined);
  const jumpUrl = isNonEmptyString(fields.jump_url) ? fields.jump_url.trim() : undefined;
  const preview = isNonEmptyString(fields.preview) ? fields.preview.trim() : undefined;
  const previewUrl = preview
    ? (preview.startsWith('//') ? `https:${preview}` : /^https?:\/\//i.test(preview) ? preview : undefined)
    : undefined;

  const parts: string[] = [];
  if (ark.ark_name) parts.push(`类型:${ark.ark_name}`);
  if (source) parts.push(`来源:${source}`);
  if (title) parts.push(`标题:${title}`);
  else if (isNonEmptyString(ark.prompt)) parts.push(ark.prompt.trim());
  if (jumpUrl) parts.push(`链接:${jumpUrl}`);

  const text = parts.length > 0
    ? `[卡片 ${parts.join(' ')}]`
    : (isNonEmptyString(ark.prompt) ? `[卡片:${ark.prompt.trim()}]` : '[卡片消息]');
  return { text, previewUrl };
}

function renderAttachments(
  attachments: MessageAttachment[] | undefined,
  canUseImages: boolean,
  collectedImages: BufferedImageRef[],
): string[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out: string[] = [];
  for (const att of attachments) {
    const ct = (att.content_type ?? '').toLowerCase();
    if (isImageAttachment(att)) {
      const isGif = looksLikeGifAttachment(att);
      if (att.url) collectedImages.push({ url: att.url, isGif });
      if (!canUseImages) {
        out.push(isGif ? '[图片(GIF，当前模型不支持看图)]' : '[图片（当前模型不支持看图，请勿猜测画面内容）]');
      } else if (!att.url) {
        out.push('[图片（缺少链接，无法看图）]');
      } else {
        out.push(isGif ? '[图片(GIF，动图无法直接查看)]' : '[图片]');
      }
      continue;
    }
    if (ct === 'voice' || ct.startsWith('audio/')) {
      if (isNonEmptyString(att.asr_refer_text)) {
        out.push(`[语音转写: ${att.asr_refer_text.trim()}]`);
      } else {
        out.push('[语音]');
      }
      continue;
    }
    if (ct.startsWith('video/')) {
      out.push(att.filename ? `[视频: ${att.filename}]` : '[视频]');
      continue;
    }
    out.push(att.filename ? `[文件: ${att.filename}]` : `[附件${ct ? `:${ct}` : ''}]`);
  }
  return out;
}

function renderMsgElement(
  el: MsgElement,
  canUseImages: boolean,
  collectedImages: BufferedImageRef[],
  depth = 0,
): string {
  if (depth > 3) return '';
  const bits: string[] = [];
  if (isNonEmptyString(el.content)) {
    bits.push(replaceQQFaces(el.content.trim()));
  }
  if (el.ark_data) {
    const ark = renderArkData(el.ark_data);
    if (ark.text) bits.push(ark.text);
    if (ark.previewUrl) collectedImages.push({ url: ark.previewUrl, isGif: false });
  }
  const attTexts = renderAttachments(el.attachments, canUseImages, collectedImages);
  bits.push(...attTexts);
  if (Array.isArray(el.msg_elements) && el.msg_elements.length > 0) {
    for (const child of el.msg_elements) {
      const rendered = renderMsgElement(child, canUseImages, collectedImages, depth + 1);
      if (rendered) bits.push(rendered);
    }
  }
  const body = bits.filter(Boolean).join(' ').trim();
  if (!body) return '';
  if (el.message_type === 103) return `[引用内容: ${body}]`;
  if (el.message_type === 102) return `[聊天记录: ${body}]`;
  return body;
}

function replaceGroupMentions(
  content: string,
  ev: GroupMessageEvent,
  selfName: string,
  aliasOf?: (openId: string) => string | undefined,
  nameOf?: (openId: string) => string | undefined,
): string {
  const mentionMap = new Map<string, { label: string; isYou: boolean }>();
  for (const m of ev.mentions ?? []) {
    const oid = m.member_openid || m.id;
    if (!oid) continue;
    const name = aliasOf?.(oid) || m.member_nickname || m.username || nameOf?.(oid) || shortOpenId(oid);
    mentionMap.set(oid, { label: m.is_you ? `${selfName}(你)` : `${name}(${oid})`, isYou: !!m.is_you });
  }
  return content.replace(MENTION_TAG_RE, (_full, id: string) => {
    if (id.toLowerCase() === 'all') return '@全体成员';
    const hit = mentionMap.get(id);
    if (hit) return `@${hit.label}`;
    const known = aliasOf?.(id) || nameOf?.(id);
    return known ? `@${known}(${id})` : `@${id}`;
  });
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return Date.now();
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Date.now();
}

export function renderC2CMessage(
  ev: C2CMessageEvent,
  opts: RenderIncomingOptions,
): RenderedOfficialIncoming {
  const senderId = ev.author?.user_openid || ev.author?.id || 'unknown';
  const senderName = opts.aliasOf?.(senderId)
    || ev.author?.username?.trim()
    || opts.nameOf?.(senderId)
    || shortOpenId(senderId);
  const timestampMs = parseTimestampMs(ev.timestamp);
  const images: BufferedImageRef[] = [];
  const parts: string[] = [];

  if (Array.isArray(ev.msg_elements) && ev.msg_elements.length > 0) {
    for (const el of ev.msg_elements) {
      const rendered = renderMsgElement(el, opts.canUseImages, images);
      if (rendered) parts.push(rendered);
    }
  }

  if (ev.ark_data) {
    const ark = renderArkData(ev.ark_data);
    if (ark.text) parts.push(ark.text);
    if (ark.previewUrl) images.push({ url: ark.previewUrl, isGif: false });
  }
  if (isNonEmptyString(ev.content)) {
    const contentText = replaceQQFaces(ev.content.trim());
    const arkPrompt = isNonEmptyString(ev.ark_data?.prompt) ? ev.ark_data!.prompt.trim() : '';
    if (!ev.ark_data || (contentText && contentText !== arkPrompt)) {
      parts.push(contentText);
    }
  }

  parts.push(...renderAttachments(ev.attachments, opts.canUseImages, images));

  const body = parts.filter(Boolean).join(' ').trim() || '(空消息)';
  const idTag = opts.shortId !== undefined ? `#${opts.shortId} ` : '';
  const when = new Date(timestampMs);
  const text = `${idTag}[${opts.convLabel} ${shortTime(opts.timezone, when)}] ${senderName}(${senderId}): ${body}`;

  return {
    text,
    body,
    senderId,
    senderName,
    timestampMs,
    images,
    mentionedSelf: true,
  };
}

export function renderGroupMessage(
  ev: GroupMessageEvent,
  isAtEvent: boolean,
  opts: RenderIncomingOptions,
): RenderedOfficialIncoming {
  const selfName = opts.selfName || '你';
  const senderId = ev.author?.member_openid || ev.author?.id || 'unknown';
  const senderName = opts.aliasOf?.(senderId)
    || ev.author?.member_nickname?.trim()
    || ev.author?.username?.trim()
    || opts.nameOf?.(senderId)
    || shortOpenId(senderId);
  const timestampMs = parseTimestampMs(ev.timestamp);
  const images: BufferedImageRef[] = [];
  const parts: string[] = [];

  const nudgeToYou = ev.message_type === 104 && !!ev.nudge?.to?.is_you;
  const mentionedSelf = isAtEvent
    || nudgeToYou
    || (ev.mentions ?? []).some((m) => !!m.is_you);

  if (ev.message_type === 104 && ev.nudge) {
    const fromName = ev.nudge.from?.member_nickname || ev.nudge.from?.username || senderName;
    const toLabel = ev.nudge.to?.is_you
      ? `${selfName}(你)`
      : (ev.nudge.to?.member_nickname || ev.nudge.to?.username || '某人');
    const action = ev.nudge.action || '戳了戳';
    parts.push(`[${fromName}${action}${toLabel}]`);
  } else {
    if (Array.isArray(ev.msg_elements) && ev.msg_elements.length > 0) {
      for (const el of ev.msg_elements) {
        const rendered = renderMsgElement(el, opts.canUseImages, images);
        if (rendered) parts.push(rendered);
      }
    }

    if (ev.ark_data) {
      const ark = renderArkData(ev.ark_data);
      if (ark.text) parts.push(ark.text);
      if (ark.previewUrl) images.push({ url: ark.previewUrl, isGif: false });
    }
    if (isNonEmptyString(ev.content)) {
      const replaced = replaceQQFaces(
        replaceGroupMentions(ev.content.trim(), ev, selfName, opts.aliasOf, opts.nameOf),
      );
      const arkPrompt = isNonEmptyString(ev.ark_data?.prompt) ? ev.ark_data!.prompt.trim() : '';
      if (isAtEvent && !replaced.includes(`@${selfName}(你)`)) {
        parts.push(`@${selfName}(你)`);
      }
      if (!ev.ark_data || (replaced && replaced !== arkPrompt)) {
        parts.push(replaced);
      }
    } else if (isAtEvent && !ev.ark_data) {
      parts.push(`@${selfName}(你)`);
    }

    parts.push(...renderAttachments(ev.attachments, opts.canUseImages, images));
  }

  const body = parts.filter(Boolean).join(' ').trim() || '(空消息)';
  const idTag = opts.shortId !== undefined ? `#${opts.shortId} ` : '';
  const when = new Date(timestampMs);
  const text = `${idTag}[${opts.convLabel} ${shortTime(opts.timezone, when)}] ${senderName}(${senderId}): ${body}`;

  return {
    text,
    body,
    senderId,
    senderName,
    timestampMs,
    images,
    mentionedSelf,
  };
}

export interface OfficialTextMessageInput {
  kind: 'group' | 'private';
  text: string;
  at?: string[];
  markdown?: boolean;
  msgId?: string;
  msgSeq?: number;
  refIdx?: string;
}

/** Parses and validates the `at` argument (member OpenIDs or `"all"`). */
export function parseAtOpenIds(raw: unknown): { ids: string[] } | { error: string } {
  if (raw === undefined || raw === null) return { ids: [] };
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : null);
  if (!list) return { error: 'at must be an array of member OpenIDs (or "all")' };
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') return { error: 'at must contain strings of member OpenIDs (or "all")' };
    const cleaned = item.trim().replace(/^@/, '');
    if (!cleaned) continue;
    if (cleaned.toLowerCase() === 'all') {
      ids.push('all');
    } else if (/^[A-Za-z0-9_-]{4,128}$/.test(cleaned)) {
      ids.push(cleaned);
    } else {
      return { error: `invalid at target "${item}": pass a member OpenID from the message or "all"` };
    }
  }
  return { ids };
}

/**
 * Builds an outgoing QQ Open Platform text / markdown payload.
 * In group chats, `<qqbot-at-user id="..." />` requires `msg_type=2` (Markdown).
 */
export function buildTextPayload(input: OfficialTextMessageInput): SendMessagePayload {
  let usesUserAtTag = false;
  const prefixTokens: string[] = [];

  if (input.kind === 'group' && input.at?.length) {
    for (const id of input.at) {
      if (id === 'all') {
        prefixTokens.push('<qqbot-at-everyone />');
      } else {
        usesUserAtTag = true;
        prefixTokens.push(`<qqbot-at-user id="${id}" />`);
      }
    }
  }

  let body = input.text.trim();
  if (input.kind === 'group') {
    body = body.replace(INLINE_AT_RE, (_full, id: string) => {
      if (id.toLowerCase() === 'all') return '<qqbot-at-everyone />';
      usesUserAtTag = true;
      return `<qqbot-at-user id="${id}" />`;
    });
  }

  const combined = [...prefixTokens, body].filter(Boolean).join(' ').trim();
  const useMarkdown = !!input.markdown || usesUserAtTag;

  const payload: SendMessagePayload = useMarkdown
    ? { msg_type: 2, markdown: { content: combined } }
    : { msg_type: 0, content: combined };

  if (input.msgId) {
    payload.msg_id = input.msgId;
    payload.msg_seq = input.msgSeq ?? 1;
  }
  if (input.refIdx) {
    payload.message_reference = { message_id: input.refIdx };
  }
  return payload;
}

/**
 * Builds a plain-text (`msg_type=0`) fallback payload when QQ rejects Markdown (`msg_type=2`, e.g. 50056).
 * Individual `@` mentions degrade to readable `@昵称` text because plain-text sends cannot trigger native `@`.
 */
export function buildPlainFallbackTextPayload(
  input: OfficialTextMessageInput,
  resolveName?: (openId: string) => string | undefined,
): SendMessagePayload {
  const labelOf = (id: string) => (id === 'all' ? '@全体成员' : `@${resolveName?.(id) || shortOpenId(id)}`);
  const prefixTokens: string[] = [];

  if (input.kind === 'group' && input.at?.length) {
    for (const id of input.at) {
      prefixTokens.push(labelOf(id));
    }
  }

  let body = input.text.trim();
  if (input.kind === 'group') {
    body = body.replace(INLINE_AT_RE, (_full, id: string) => labelOf(id.toLowerCase() === 'all' ? 'all' : id));
  }

  const combined = [...prefixTokens, body].filter(Boolean).join(' ').trim();
  const payload: SendMessagePayload = { msg_type: 0, content: combined };
  if (input.msgId) {
    payload.msg_id = input.msgId;
    payload.msg_seq = input.msgSeq ?? 1;
  }
  if (input.refIdx) {
    payload.message_reference = { message_id: input.refIdx };
  }
  return payload;
}

export function buildMediaPayload(input: {
  fileInfo: string;
  msgId?: string;
  msgSeq?: number;
  refIdx?: string;
}): SendMessagePayload {
  const payload: SendMessagePayload = {
    msg_type: 7,
    media: { file_info: input.fileInfo },
  };
  if (input.msgId) {
    payload.msg_id = input.msgId;
    payload.msg_seq = input.msgSeq ?? 1;
  }
  if (input.refIdx) {
    payload.message_reference = { message_id: input.refIdx };
  }
  return payload;
}
