/**
 * QQ Official Bot World (`id: 'qq'`):
 * - Connects to QQ Open Platform API v2 via WebSocket Gateway + HTTPS REST
 * - Supports C2C private chats and group chats with OpenID addressing
 * - Non-@ group messages (when full-group scope is enabled in QQ) stay strictly in an
 *   ephemeral in-memory ring buffer (`GroupMemoryBuffer`): never persisted to disk, never
 *   sent to the LLM until an @-mention arrives
 * - Single-step `qq_send` tool supporting short burst messages, quote replies, group @-mentions,
 *   and local image / sticker uploads (without requiring a public CDN)
 * - Default `aiProactive: false` keeps AI restricted to passive replies; proactive messaging
 *   is served by an authenticated lightweight HTTP push API (`PushHttpServer`) for scripts
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BlobInput,
  ConfigGroup,
  EventEnvelope,
  Logger,
  StoragePart,
  ToolDef,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { nullLogger, nowIso, shortTime, SYSTEM_TIMEZONE } from 'cortico/core/util.ts';
import { describeTools, type DeepPartial, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import type { AlarmDeliveryHint } from '../alarms.ts';
import {
  DEFAULT_QQ_SMTP_HOST,
  DEFAULT_QQ_SMTP_PORT,
  isValidEmailAddress,
  parseMemberEmails,
  sendSmtpEmail,
} from '../email-notify.ts';
import {
  DEFAULT_API_BASE_URL,
  formatFriendlyApiError,
  isMarkdownNotAllowedError,
  isMsgSeqDuplicateError,
  QQOfficialApiError,
  QQOfficialClient,
  SANDBOX_API_BASE_URL,
} from './client.ts';
import { QQOfficialGateway } from './gateway.ts';
import { GroupMemoryBuffer } from './group-buffer.ts';
import { createOfficialHistoryTools, OFFICIAL_HISTORY_TOOL_DECLS } from './history-tools.ts';
import {
  DEFAULT_IMAGE_DOWNLOAD_OPTIONS,
  downloadImageBytes,
  extensionForMime,
} from './image-download.ts';
import {
  buildMediaPayload,
  buildPlainFallbackTextPayload,
  buildTextPayload,
  detectBlockedUrls,
  extractSpokenGroupText,
  formatMemberAliases,
  matchesAnyAlias,
  parseAliasList,
  parseAtOpenIds,
  parseMemberAliases,
  renderC2CMessage,
  renderGroupMessage,
  shortOpenId,
} from './normalize.ts';
import { PushHttpServer, type PushRequestInput, type PushResultItem } from './push-server.ts';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_REGION,
  DEFAULT_TTS_VOICE,
  formatFriendlyTtsError,
  sanitizeTtsText,
  synthesizeVoiceSilk,
  type DashScopeTtsConfig,
} from './tts.ts';
import {
  formatOfficialConv,
  parseOfficialConv,
  readSceneExt,
  sameOfficialConv,
  type C2CMessageEvent,
  type FriendLifecycleEvent,
  type GroupLifecycleEvent,
  type GroupMemberEvent,
  type GroupMessageEvent,
  type OfficialConv,
  type OfficialDispatchEvent,
} from './types.ts';

export const QQ_OFFICIAL_ID = 'qq';
const ENV_PROMPT_FILE = fileURLToPath(new URL('../qq-official-env-prompt.md', import.meta.url));

/** Passive reply window is 60 min on QQ Open Platform; keep a 2-minute safety margin. */
const PASSIVE_WINDOW_MS = 58 * 60_000;
const C2C_PASSIVE_MAX_REPLIES = 4;
const MAX_BURST_MESSAGES = 3;
const SAME_SENDER_AT_BURST_MS = 8_000;
const MAX_UNMENTIONED_FOLLOWUPS = 2;
const NAME_WAKE_COOLDOWN_MS = 15_000;
const MAX_TRACKED_GROUP_MSG_IDS = 4096;
const MAX_PROMPT_STICKERS = 60;
const STICKER_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const VALID_OPENID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export interface TypingStepHint {
  kind: 'text' | 'image' | 'voice';
  text?: string;
}

/**
 * Computes a human-like typing pause before sending each bubble.
 * Step 0 keeps delay minimal because LLM generation already provides natural response latency;
 * subsequent burst bubbles (stepIndex > 0) pause slightly longer so multi-bubble pacing reads smoothly.
 */
export function computeTypingDelayMs(
  step: TypingStepHint,
  stepIndex: number,
  random: () => number = Math.random,
): number {
  const r = Math.min(1, Math.max(0, random()));
  if (step.kind === 'image' || step.kind === 'voice') {
    return stepIndex === 0
      ? Math.round(150 + r * 200)
      : Math.round(350 + r * 400);
  }
  const len = (step.text ?? '').trim().length;
  if (stepIndex === 0) {
    const base = 80 + Math.min(len, 45) * 8 + r * 120;
    return Math.round(Math.min(550, Math.max(100, base)));
  }
  const base = 350 + Math.min(len, 35) * 24 + r * 300;
  return Math.round(Math.min(1400, Math.max(400, base)));
}

export interface QQOfficialConfigSection extends WorldSection {
  appId: string;
  appSecret: string;
  sandbox: boolean;
  apiBaseUrl: string;
  allowPrivate: boolean;
  allowGroup: boolean;
  /** Comma/newline separated group_openid whitelist; empty allows all joined groups. */
  allowedGroups: string;
  /** Comma/newline separated user_openid whitelist; empty allows all friends. */
  allowedPrivates: string;
  /** Max non-@ group messages held in memory per group for @-mention context. */
  groupContextMaxMessages: number;
  /** Max age (minutes) of buffered in-memory group messages. */
  groupContextWindowMinutes: number;
  /** Max non-GIF images downloaded from buffered group context when @-mentioned. */
  groupContextMaxImages: number;
  /** Sticky follow-up window (seconds) after the bot replies in a group; 0 disables unmentioned follow-up wakes. */
  groupFollowupSeconds: number;
  /** Wake the bot on non-@ group messages that mention its username or configured aliases. */
  groupWakeOnName: boolean;
  /** Comma/newline separated aliases/nicknames that can wake the bot in groups (e.g. "小酷, 狗子"). */
  botAliases: string;
  /** Line-separated `OpenID=昵称` remarks so the bot knows who is who even when QQ API omits nicknames. */
  memberAliases: string;
  /**
   * When false (default), the AI can only send passive replies within 60 min of a user message.
   * Proactive pushes are handled exclusively by the authenticated script HTTP push API.
   */
  aiProactive: boolean;
  /** Passive reply quota per group message (5 normally, up to 50 when bot owner is group owner/admin). */
  groupPassiveReplyLimit: number;
  /** Lightweight HTTP API for external scripts / cron / Spring Boot proactive pushes. */
  pushEnabled: boolean;
  pushHost: string;
  pushPort: number;
  pushToken: string;
  /** QQ Mail (or compatible SMTPS) reminder channel for unlimited cross-hour/cross-day alarm fallback. */
  mailSmtpHost: string;
  mailSmtpPort: number;
  mailUser: string;
  mailPass: string;
  mailTo: string;
  mailFromName: string;
  /** Optional `OpenID=xxx@qq.com` lines so individual friends can receive their own email reminders. */
  memberEmails: string;
  /** Alibaba Cloud Model Studio (DashScope) Qwen-Audio-TTS cloned voice synthesis settings. */
  ttsEnabled: boolean;
  ttsApiKey: string;
  ttsWorkspace: string;
  ttsRegion: string;
  ttsModel: string;
  ttsVoice: string;
  ttsRate: number;
  ttsPitch: number;
  ttsVolume: number;
  /** When true, instructs the bot to prefer replying with voice bubbles by default; when false, sends voice on demand. */
  ttsPreferVoice: boolean;
}

export const QQ_OFFICIAL_DEFAULTS: QQOfficialConfigSection = {
  enabled: true,
  appId: '',
  appSecret: '',
  sandbox: false,
  apiBaseUrl: '',
  allowPrivate: true,
  allowGroup: true,
  allowedGroups: '',
  allowedPrivates: '',
  groupContextMaxMessages: 25,
  groupContextWindowMinutes: 30,
  groupContextMaxImages: 3,
  groupFollowupSeconds: 90,
  groupWakeOnName: true,
  botAliases: '',
  memberAliases: '',
  aiProactive: false,
  groupPassiveReplyLimit: 5,
  pushEnabled: true,
  pushHost: '127.0.0.1',
  pushPort: 17789,
  pushToken: '',
  mailSmtpHost: DEFAULT_QQ_SMTP_HOST,
  mailSmtpPort: DEFAULT_QQ_SMTP_PORT,
  mailUser: '',
  mailPass: '',
  mailTo: '',
  mailFromName: 'Coo',
  memberEmails: '',
  ttsEnabled: true,
  ttsApiKey: '',
  ttsWorkspace: '',
  ttsRegion: DEFAULT_TTS_REGION,
  ttsModel: DEFAULT_TTS_MODEL,
  ttsVoice: DEFAULT_TTS_VOICE,
  ttsRate: 1,
  ttsPitch: 1,
  ttsVolume: 50,
  ttsPreferVoice: false,
};

interface KnownMessageRecord {
  shortId: number;
  rawMsgId: string;
  refIdx?: string;
  conv: OfficialConv;
  ts: string;
  receivedAtMs: number;
  nextSeq: number;
  maxReplies: number;
  canPassiveReply: boolean;
}

interface PassiveAnchor {
  rawMsgId: string;
  receivedAtMs: number;
  nextSeq: number;
  maxReplies: number;
}

interface KnownConvInfo {
  id: string;
  name: string;
  lastActiveAt: string;
}

export interface QQOfficialWorldDeps {
  timezone?: string;
  botName?: string;
  language?: () => Language;
  client?: QQOfficialClient;
  gateway?: QQOfficialGateway;
  downloadImage?: typeof downloadImageBytes;
  sendEmail?: typeof sendSmtpEmail;
  synthesizeVoice?: typeof synthesizeVoiceSilk;
  pauseMs?: number | ((step: TypingStepHint, stepIndex: number) => number);
  now?: () => number;
  stickersDir?: string;
  persist?: (patch: DeepPartial<QQOfficialConfigSection>) => void;
}

const QQ_SEND_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_send',
  description:
    'Send a QQ message immediately via QQ Official Bot API. Prefer "text" for a single short message; use "messages" (at most 3 short strings) only when splitting a quick punchline/follow-up, pass "voice" to synthesize and send a playable QQ voice bubble with the cloned voice, or pass only "image" for a sticker-only reaction.',
  tags: ['speak'],
  barrierAfter: false,
  parameters: {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description:
          'Target conversation: "group:<group_openid>" or "private:<user_openid>". Optional when reply_to is given.',
      },
      text: {
        type: 'string',
        description:
          'Single message text. Optional if messages, image, voice, or at is given. Avoid raw URLs (QQ Official Bot blocks unwhitelisted links). Use regular Unicode emoji instead of QQ native face codes.',
      },
      messages: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional. 1-3 short text messages sent in sequence when splitting a quick reaction + follow-up; reply_to, at, image, and voice apply appropriately.',
      },
      at: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional. Group member OpenIDs (or "all" for @全体成员) to @-mention in a group chat. Use the OpenID shown in "Name(<openid>)", never nicknames.',
      },
      image: {
        type: 'string',
        description: 'Optional. An image handle (log: or mem:) to send. Can be sent alone as a sticker-only reply, or after text as a second message.',
      },
      voice: {
        type: 'string',
        description:
          'Optional. Plain conversational spoken text (1-200 chars, no emoji/markdown/URLs) synthesized via cloned TTS voice and sent as a native QQ voice bubble. Can be sent alone or alongside text/image.',
      },
      reply_to: {
        type: 'string',
        description: 'Optional. The message number (#<n>) shown at the start of a message line to quote-reply.',
      },
    },
    required: [],
  },
};

const QQ_SET_ALIAS_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_set_alias',
  description:
    'Remember or update a short nickname/alias for a QQ user OpenID (from Name(<openid>)). Stores only the OpenID-to-name mapping (no chat logs) so you can call group members and friends by name naturally.',
  tags: ['write'],
  parameters: {
    type: 'object',
    properties: {
      openid: {
        type: 'string',
        description: 'The QQ user or group member OpenID.',
      },
      name: {
        type: 'string',
        description: 'Short nickname/alias (1-24 chars). Pass empty string to remove an existing alias.',
      },
    },
    required: ['openid', 'name'],
  },
};

const QQ_CONTEXT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_context',
  description:
    'Read live QQ bot status: current bot identity, known group/private conversations with full OpenIDs and remaining passive reply slots, saved member aliases, available stickers in blobs/stickers/, QQ Mail reminder status, and voice synthesis (TTS) readiness.',
  tags: ['read', 'snapshot'],
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

const QQ_SEND_EMAIL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_send_email',
  description:
    'Send a friendly plain-text reminder email via configured QQ Mail SMTP (pops up inside the user\'s QQ app via "QQ 邮箱提醒" with unlimited quota). Use this when a scheduled alarm fires outside QQ\'s 58-minute passive reply window, or when the user asks for an email reminder/test email.',
  tags: ['speak'],
  parameters: {
    type: 'object',
    properties: {
      subject: {
        type: 'string',
        description: 'Short, friendly email subject (1-60 chars), e.g. "四点有实验别忘啦".',
      },
      body: {
        type: 'string',
        description: 'Concise friendly reminder body (plain text, natural conversational tone).',
      },
      to_openid: {
        type: 'string',
        description: 'Optional OpenID of the friend to remind (matches configured memberEmails; omit for the default configured QQ Mail recipient).',
      },
    },
    required: ['subject', 'body'],
  },
};

export const QQ_OFFICIAL_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  QQ_SEND_DECL,
  QQ_SET_ALIAS_DECL,
  QQ_CONTEXT_DECL,
  QQ_SEND_EMAIL_DECL,
  ...OFFICIAL_HISTORY_TOOL_DECLS,
];

function parseOpenIdSet(raw: string): Set<string> | null {
  const items = raw
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? new Set(items) : null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function qqOfficialConfigGroup(language: Language): ConfigGroup {
  const zhUi = language === 'zh' || language === 'zh-Hant';
  return {
    id: `world:${QQ_OFFICIAL_ID}`,
    owner: `world:${QQ_OFFICIAL_ID}`,
    schema: {
      type: 'object',
      title: zhUi ? 'QQ 官方机器人 (API v2)' : 'QQ Official Bot (API v2)',
      description: zhUi
        ? '通过 QQ 开放平台官方 WebSocket 网关与 HTTPS OpenAPI 接入单聊与群聊；支持群聊内存上下文缓冲与独立脚本推送接口。'
        : 'Connects to QQ Open Platform API v2 via WebSocket gateway and HTTPS OpenAPI, with an in-memory group context buffer and script push HTTP API.',
      properties: {
        'worlds.qq.appId': {
          type: 'string',
          title: 'AppID',
          'x-hot': false,
          description: zhUi
            ? 'QQ 开放平台机器人 AppID（留空时回落环境变量 QQ_APP_ID；修改后需重启）。'
            : 'QQ Open Platform AppID (falls back to QQ_APP_ID env; restart required).',
        },
        'worlds.qq.appSecret': {
          type: 'string',
          title: 'AppSecret',
          'x-hot': false,
          description: zhUi
            ? 'QQ 开放平台机器人 AppSecret（留空时回落环境变量 QQ_APP_SECRET；修改后需重启）。'
            : 'QQ Open Platform AppSecret (falls back to QQ_APP_SECRET env; restart required).',
        },
        'worlds.qq.sandbox': {
          type: 'boolean',
          title: zhUi ? '沙箱环境' : 'Sandbox mode',
          'x-hot': false,
          description: zhUi
            ? '开启后使用 sandbox.api.bot.qq.com（正式环境保持关闭）。'
            : 'Use sandbox.api.bot.qq.com when enabled.',
        },
        'worlds.qq.allowPrivate': {
          type: 'boolean',
          title: zhUi ? '启用单聊' : 'Allow private chats',
          'x-hot': true,
          description: zhUi ? '是否处理好友私聊（C2C）消息。' : 'Process C2C direct messages.',
        },
        'worlds.qq.allowGroup': {
          type: 'boolean',
          title: zhUi ? '启用群聊' : 'Allow group chats',
          'x-hot': true,
          description: zhUi ? '是否处理群聊消息。' : 'Process group chat messages.',
        },
        'worlds.qq.allowedGroups': {
          type: 'string',
          title: zhUi ? '群 OpenID 白名单' : 'Allowed group OpenIDs',
          'x-hot': true,
          description: zhUi
            ? '逗号或换行分隔的 group_openid；留空表示允许所有已加入的群。'
            : 'Comma/newline separated group_openid whitelist; leave blank to allow all joined groups.',
        },
        'worlds.qq.allowedPrivates': {
          type: 'string',
          title: zhUi ? '私聊 OpenID 白名单' : 'Allowed private OpenIDs',
          'x-hot': true,
          description: zhUi
            ? '逗号或换行分隔的 user_openid；留空表示允许所有好友单聊。'
            : 'Comma/newline separated user_openid whitelist; leave blank to allow all C2C friends.',
        },
        'worlds.qq.groupContextMaxMessages': {
          type: 'integer',
          title: zhUi ? '群聊内存上下文条数' : 'In-memory group context size',
          minimum: 0,
          maximum: 100,
          multipleOf: 1,
          'x-suffix': zhUi ? '条' : 'msgs',
          'x-hot': true,
          description: zhUi
            ? '群主开启“获取全部消息”时，平时仅在内存中暂存的最近群消息条数（不落盘、不调模型），被 @ 时随本条消息带给模型；设为 0 关闭缓冲。'
            : 'Max recent non-@ group messages held strictly in memory (never written to disk) and attached when @-mentioned.',
        },
        'worlds.qq.groupContextWindowMinutes': {
          type: 'integer',
          title: zhUi ? '群聊内存上下文时间窗' : 'Group context window',
          minimum: 1,
          maximum: 180,
          multipleOf: 1,
          'x-suffix': zhUi ? '分钟' : 'min',
          'x-hot': true,
          description: zhUi
            ? '内存里暂存的普通群消息保留时长，超时自动丢弃。'
            : 'Maximum age in minutes for buffered non-@ group messages.',
        },
        'worlds.qq.groupContextMaxImages': {
          type: 'integer',
          title: zhUi ? '群上下文最多带图' : 'Max context images',
          minimum: 0,
          maximum: 8,
          multipleOf: 1,
          'x-suffix': zhUi ? '张' : 'imgs',
          'x-hot': true,
          description: zhUi
            ? '被 @ 时从内存上下文中按需下载的最近非 GIF 图片上限。'
            : 'Max recent non-GIF images downloaded on demand from buffered group context upon @-mention.',
        },
        'worlds.qq.groupFollowupSeconds': {
          type: 'integer',
          title: zhUi ? '群聊追聊粘性窗口' : 'Group follow-up sticky window',
          minimum: 0,
          maximum: 300,
          multipleOf: 1,
          'x-suffix': zhUi ? '秒' : 's',
          'x-hot': true,
          description: zhUi
            ? '机器人在群里刚发完言后的这段时间内，群友不用再次 @ 接话也会交由模型判断是否自然接着聊（最多连续 2 次防刷屏）；设为 0 关闭。'
            : 'Seconds after the bot replies in a group during which non-@ replies are shown to the model (capped at 2 consecutive wakes); 0 disables.',
        },
        'worlds.qq.groupWakeOnName': {
          type: 'boolean',
          title: zhUi ? '群聊叫名字/外号轻唤醒' : 'Wake on bot name/alias in groups',
          'x-hot': true,
          description: zhUi
            ? '开启群全量消息时，如果群消息里提到了机器人名称或下方配置的外号，即使没 @ 也会交给模型看看是不是在叫自己（无关时自动静默）。'
            : 'When full-group messages are enabled, wake the model to check non-@ messages mentioning the bot name or configured aliases.',
        },
        'worlds.qq.botAliases': {
          type: 'string',
          title: zhUi ? '机器人外号/别名' : 'Bot aliases',
          'x-hot': true,
          description: zhUi
            ? '逗号或换行分隔的外号（至少 2 个字，如「小酷, 狗子」），群里喊这些词时可触发轻唤醒。'
            : 'Comma/newline separated aliases (2+ chars) that can wake the bot in groups.',
        },
        'worlds.qq.memberAliases': {
          type: 'string',
          title: zhUi ? '群友/好友称呼备注' : 'Member nickname remarks',
          'x-hot': true,
          description: zhUi
            ? '每行一条「OpenID=称呼」（如 6A9F1B...=老王），解决官方 API 缺昵称导致的脸盲；机器人听到自我介绍后也会通过 qq_set_alias 自动补充到这里。'
            : 'One `OpenID=Nickname` per line so the bot recognizes people even when QQ API omits nicknames.',
        },
        'worlds.qq.aiProactive': {
          type: 'boolean',
          title: zhUi ? '允许 AI 主动发言' : 'Allow AI proactive messages',
          'x-hot': true,
          description: zhUi
            ? '默认关闭：AI 只能在收到消息后 60 分钟内被动回复，主动发消息仅限脚本推送接口。开启后允许 AI 主动冒泡。'
            : 'Disabled by default: AI only sends passive replies; proactive pushes are reserved for the script HTTP API.',
        },
        'worlds.qq.groupPassiveReplyLimit': {
          type: 'integer',
          title: zhUi ? '群聊单条被动回复上限' : 'Group passive reply cap',
          minimum: 1,
          maximum: 50,
          multipleOf: 1,
          'x-suffix': zhUi ? '次' : 'replies',
          'x-hot': true,
          description: zhUi
            ? '普通群为 5 次；当机器人开发者是该群群主或管理员时官方上限为 50 次。'
            : 'Passive reply cap per group msg_id (5 normally, up to 50 when developer is group owner/admin).',
        },
        'worlds.qq.pushEnabled': {
          type: 'boolean',
          title: zhUi ? '启用脚本推送 HTTP 接口' : 'Enable script push HTTP API',
          'x-hot': false,
          description: zhUi
            ? '开启本地 HTTP 推送接口（POST /push），供定时脚本或 Spring Boot 直接发送主动消息，不经过大模型（需配置 Push Token；修改需重启）。'
            : 'Starts a lightweight HTTP API (POST /push) for external scripts to send proactive messages without the LLM.',
        },
        'worlds.qq.pushHost': {
          type: 'string',
          title: zhUi ? '推送接口监听地址' : 'Push API host',
          'x-hot': false,
          description: zhUi ? '建议保持 127.0.0.1（Docker 内网需要跨容器访问时可设 0.0.0.0）。' : 'Bind address for script push API.',
        },
        'worlds.qq.pushPort': {
          type: 'integer',
          title: zhUi ? '推送接口端口' : 'Push API port',
          minimum: 1,
          maximum: 65535,
          multipleOf: 1,
          'x-hot': false,
          description: zhUi ? '脚本推送 HTTP 服务端口，默认 17789。' : 'HTTP port for script push API (default 17789).',
        },
        'worlds.qq.pushToken': {
          type: 'string',
          title: zhUi ? '推送接口鉴权 Token' : 'Push API token',
          'x-hot': true,
          description: zhUi
            ? '脚本调用 POST /push 时携带的 Bearer / X-Push-Token 密钥（留空时回落环境变量 QQ_PUSH_TOKEN）。'
            : 'Secret token required for /push, /targets, and /health (falls back to QQ_PUSH_TOKEN env).',
        },
        'worlds.qq.mailUser': {
          type: 'string',
          title: zhUi ? 'QQ 邮箱发件账号' : 'QQ Mail SMTP user',
          'x-hot': true,
          description: zhUi
            ? '用于跨天闹钟无限量提醒的发件邮箱（如 123456@qq.com；留空回落 QQ_MAIL_USER）。发给自己时手机 QQ 的「QQ 邮箱提醒」会直接弹窗。'
            : 'Sender email address for unlimited cross-day alarm reminders (falls back to QQ_MAIL_USER env).',
        },
        'worlds.qq.mailPass': {
          type: 'string',
          title: zhUi ? 'QQ 邮箱 SMTP 授权码' : 'QQ Mail SMTP auth code',
          'x-hot': true,
          description: zhUi
            ? 'QQ 邮箱网页版 → 设置 → 账号 → POP3/IMAP/SMTP 中生成的 16 位授权码（不是 QQ 密码；留空回落 QQ_MAIL_PASS）。'
            : '16-char SMTP authorization code from QQ Mail settings (falls back to QQ_MAIL_PASS env).',
        },
        'worlds.qq.mailTo': {
          type: 'string',
          title: zhUi ? '默认收件 QQ 邮箱' : 'Default reminder recipient email',
          'x-hot': true,
          description: zhUi
            ? '默认接收闹钟提醒的邮箱；留空时默认发给上方的发件邮箱本身（回落 QQ_MAIL_TO）。'
            : 'Default recipient email for alarm reminders; defaults to mailUser when empty (falls back to QQ_MAIL_TO env).',
        },
        'worlds.qq.mailFromName': {
          type: 'string',
          title: zhUi ? '邮件发件人昵称' : 'Reminder sender display name',
          'x-hot': true,
          description: zhUi
            ? '在手机 QQ「QQ 邮箱提醒」里显示的发件人名字（默认 Coo）。'
            : 'Display name shown on reminder emails (default: Coo).',
        },
        'worlds.qq.mailSmtpHost': {
          type: 'string',
          title: zhUi ? 'SMTP 服务器地址' : 'SMTP host',
          'x-hot': true,
          description: zhUi
            ? '默认 smtp.qq.com（留空回落 QQ_MAIL_SMTP_HOST）。'
            : 'SMTP host (default smtp.qq.com; falls back to QQ_MAIL_SMTP_HOST).',
        },
        'worlds.qq.mailSmtpPort': {
          type: 'integer',
          title: zhUi ? 'SMTP 端口' : 'SMTP port',
          minimum: 1,
          maximum: 65535,
          multipleOf: 1,
          'x-hot': true,
          description: zhUi
            ? '默认 465（SSL/TLS 加密端口，回落 QQ_MAIL_SMTP_PORT）。'
            : 'SMTP port (default 465 implicit TLS; falls back to QQ_MAIL_SMTP_PORT).',
        },
        'worlds.qq.memberEmails': {
          type: 'string',
          title: zhUi ? '好友邮箱映射（可选）' : 'Per-member emails (optional)',
          'x-hot': true,
          description: zhUi
            ? '可选：每行一条「OpenID=xxx@qq.com」，给亲友小群里其他同学也配置各自的 QQ 邮箱提醒。'
            : 'Optional `OpenID=email` lines so individual group friends can receive their own email reminders.',
        },
        'worlds.qq.ttsEnabled': {
          type: 'boolean',
          title: zhUi ? '启用语音合成 (TTS)' : 'Enable voice synthesis (TTS)',
          'x-hot': true,
          description: zhUi
            ? '开启后机器人可通过阿里云百炼 Qwen-Audio-TTS 将文本合成为 QQ 原生语音条发出。'
            : 'Allow the bot to synthesize spoken replies into QQ native SILK voice bubbles via Alibaba Cloud Model Studio.',
        },
        'worlds.qq.ttsApiKey': {
          type: 'string',
          title: zhUi ? '百炼 API Key (TTS)' : 'DashScope API Key (TTS)',
          'x-hot': true,
          description: zhUi
            ? '阿里云百炼 API Key（sk-...；留空时回落环境变量 QQ_TTS_API_KEY / DASHSCOPE_API_KEY）。'
            : 'Alibaba Cloud Model Studio API Key (falls back to QQ_TTS_API_KEY / DASHSCOPE_API_KEY).',
        },
        'worlds.qq.ttsWorkspace': {
          type: 'string',
          title: zhUi ? '百炼业务空间 ID' : 'DashScope Workspace ID',
          'x-hot': true,
          description: zhUi
            ? '百炼业务空间 ID（形如 llm-xxxx；需与创建复刻音色时一致；留空回落 QQ_TTS_WORKSPACE / DASHSCOPE_WORKSPACE）。'
            : 'Model Studio Workspace ID matching the cloned voice (falls back to QQ_TTS_WORKSPACE / DASHSCOPE_WORKSPACE).',
        },
        'worlds.qq.ttsRegion': {
          type: 'string',
          title: zhUi ? '百炼地域' : 'DashScope Region',
          'x-hot': true,
          description: zhUi
            ? '默认 cn-beijing（华北2北京；留空回落 QQ_TTS_REGION / DASHSCOPE_REGION）。'
            : 'DashScope region (default cn-beijing; falls back to QQ_TTS_REGION / DASHSCOPE_REGION).',
        },
        'worlds.qq.ttsModel': {
          type: 'string',
          title: zhUi ? '语音合成模型' : 'TTS Model',
          'x-hot': true,
          description: zhUi
            ? '必须与复刻音色绑定模型完全一致，默认 qwen-audio-3.1-tts-plus（回落 QQ_TTS_MODEL）。'
            : 'Target TTS model bound to the cloned voice (default qwen-audio-3.1-tts-plus).',
        },
        'worlds.qq.ttsVoice': {
          type: 'string',
          title: zhUi ? '复刻音色 ID (Voice)' : 'Cloned Voice ID',
          'x-hot': true,
          description: zhUi
            ? '阿里云百炼复刻音色 ID（或预置音色名；留空时回落环境变量 QQ_TTS_VOICE）。'
            : 'Cloned DashScope voice ID or preset voice name (falls back to QQ_TTS_VOICE).',
        },
        'worlds.qq.ttsPreferVoice': {
          type: 'boolean',
          title: zhUi ? '聊天默认优先发语音' : 'Prefer voice replies by default',
          'x-hot': true,
          description: zhUi
            ? '关闭（默认）：平时打字聊天，对方要听语音、发来语音或情绪到位时自然发语音条；开启：平时聊天也优先发语音条。'
            : 'Off (default): send voice on demand or when fitting; On: prefer sending voice bubbles for everyday replies.',
        },
        'worlds.qq.ttsRate': {
          type: 'number',
          title: zhUi ? '语音语速倍率' : 'TTS speech rate',
          minimum: 0.5,
          maximum: 2,
          'x-hot': true,
          description: zhUi ? '默认 1.0（范围 0.5～2.0）。' : 'Speech rate multiplier (0.5 - 2.0, default 1.0).',
        },
        'worlds.qq.ttsPitch': {
          type: 'number',
          title: zhUi ? '语音音调倍率' : 'TTS pitch',
          minimum: 0.5,
          maximum: 2,
          'x-hot': true,
          description: zhUi ? '默认 1.0（范围 0.5～2.0）。' : 'Pitch multiplier (0.5 - 2.0, default 1.0).',
        },
        'worlds.qq.ttsVolume': {
          type: 'integer',
          title: zhUi ? '语音音量' : 'TTS volume',
          minimum: 0,
          maximum: 100,
          multipleOf: 1,
          'x-hot': true,
          description: zhUi ? '默认 50（范围 0～100）。' : 'Output volume (0 - 100, default 50).',
        },
      },
    },
  };
}

export class QQOfficialWorld implements World {
  readonly id = QQ_OFFICIAL_ID;

  private readonly cfg: QQOfficialConfigSection;
  private readonly timezone: string;
  private readonly botName: string;
  private readonly getLanguage: () => Language;
  private readonly downloadImage: typeof downloadImageBytes;
  private readonly sendEmail: typeof sendSmtpEmail;
  private readonly synthesizeVoice: typeof synthesizeVoiceSilk;
  private readonly nextPause: (step: TypingStepHint, stepIndex: number) => number;
  private readonly now: () => number;
  private readonly stickersDir?: string;
  private readonly persist?: (patch: DeepPartial<QQOfficialConfigSection>) => void;
  private readonly injectedClient?: QQOfficialClient;
  private readonly injectedGateway?: QQOfficialGateway;

  private host?: WorldHost;
  private log: Logger = nullLogger();
  private client?: QQOfficialClient;
  private gateway?: QQOfficialGateway;
  private pushServer?: PushHttpServer;
  private pushError = '';

  private readonly groupBuffer: GroupMemoryBuffer;

  private nextShortId = 1;
  private knownByShortId = new Map<string, KnownMessageRecord>();
  private knownByRawId = new Map<string, KnownMessageRecord>();
  private passiveAnchors = new Map<string, PassiveAnchor>();

  private knownGroups = new Map<string, KnownConvInfo>();
  private knownPrivates = new Map<string, KnownConvInfo>();
  private nameByOpenId = new Map<string, string>();
  private pendingGroupInfoLookups = new Set<string>();
  private pendingUserInfoLookups = new Set<string>();

  /** Tracks recent explicit @-mentions per (group, sender) so split @text + image bursts stay together. */
  private recentAtByGroupSender = new Map<string, number>();
  /** Tracks last bot reply per group for the sticky unmentioned follow-up window. */
  private lastBotReplyByGroup = new Map<string, { atMs: number; followupWakes: number }>();
  /** Per-group cooldown for non-@ name/alias wakeups. */
  private lastNameWakeByGroup = new Map<string, number>();

  /** Tracks group message IDs already delivered to the LLM to deduplicate GROUP_AT + GROUP_MESSAGE overlap. */
  private deliveredGroupMsgIds = new Set<string>();
  private msgChain: Promise<void> = Promise.resolve();

  constructor(cfg: QQOfficialConfigSection, deps: QQOfficialWorldDeps = {}) {
    this.cfg = cfg;
    this.timezone = deps.timezone ?? SYSTEM_TIMEZONE;
    this.botName = deps.botName?.trim() || '';
    this.getLanguage = deps.language ?? (() => 'zh');
    this.downloadImage = deps.downloadImage ?? downloadImageBytes;
    this.sendEmail = deps.sendEmail ?? sendSmtpEmail;
    this.synthesizeVoice = deps.synthesizeVoice ?? synthesizeVoiceSilk;
    const pause = deps.pauseMs;
    this.nextPause = pause === undefined
      ? (step, idx) => computeTypingDelayMs(step, idx)
      : typeof pause === 'function'
        ? pause
        : () => pause;
    this.now = deps.now ?? Date.now;
    this.stickersDir = deps.stickersDir;
    this.persist = deps.persist;
    this.injectedClient = deps.client;
    this.injectedGateway = deps.gateway;
    this.groupBuffer = new GroupMemoryBuffer(() => ({
      maxMessages: this.cfg.groupContextMaxMessages,
      windowMinutes: this.cfg.groupContextWindowMinutes,
      maxImages: this.cfg.groupContextMaxImages,
    }));
  }

  private memberAliasMap(): Map<string, string> {
    return parseMemberAliases(this.cfg.memberAliases);
  }

  private aliasOf(openId: string): string | undefined {
    return this.memberAliasMap().get(openId);
  }

  private botWakeAliases(): string[] {
    const combined: string[] = [];
    const gwName = this.gateway?.botUser?.username?.trim();
    if (gwName && gwName.length >= 2) combined.push(gwName);
    if (this.botName && this.botName.length >= 2 && this.botName.toLowerCase() !== gwName?.toLowerCase()) {
      combined.push(this.botName);
    }
    for (const alias of parseAliasList(this.cfg.botAliases)) {
      if (!combined.some((item) => item.toLowerCase() === alias.toLowerCase())) {
        combined.push(alias);
      }
    }
    return combined;
  }

  private listStickers(): string[] {
    if (!this.stickersDir) return [];
    try {
      return readdirSync(this.stickersDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && STICKER_EXT_RE.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
        .slice(0, MAX_PROMPT_STICKERS);
    } catch {
      return [];
    }
  }

  private resolvedAppId(): string {
    return (this.cfg.appId || process.env.QQ_APP_ID || '').trim();
  }

  private resolvedAppSecret(): string {
    return (this.cfg.appSecret || process.env.QQ_APP_SECRET || '').trim();
  }

  private resolvedApiBaseUrl(): string {
    const custom = (this.cfg.apiBaseUrl || process.env.QQ_API_BASE_URL || '').trim();
    if (custom) return custom;
    return this.cfg.sandbox ? SANDBOX_API_BASE_URL : DEFAULT_API_BASE_URL;
  }

  private resolvedPushHost(): string {
    const envHost = (process.env.QQ_PUSH_HOST || '').trim();
    if (envHost && (!this.cfg.pushHost || this.cfg.pushHost === QQ_OFFICIAL_DEFAULTS.pushHost)) {
      return envHost;
    }
    return (this.cfg.pushHost || envHost || QQ_OFFICIAL_DEFAULTS.pushHost).trim();
  }

  private resolvedPushPort(): number {
    const envPort = Number(process.env.QQ_PUSH_PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 && this.cfg.pushPort === QQ_OFFICIAL_DEFAULTS.pushPort) {
      return envPort;
    }
    return Number.isInteger(this.cfg.pushPort) && this.cfg.pushPort >= 0 ? this.cfg.pushPort : QQ_OFFICIAL_DEFAULTS.pushPort;
  }

  private resolvedPushToken(): string {
    return (this.cfg.pushToken || process.env.QQ_PUSH_TOKEN || '').trim();
  }

  private resolvedMailConfig(): {
    host: string;
    port: number;
    user: string;
    pass: string;
    defaultTo: string;
    fromName: string;
    memberEmails: Map<string, string>;
  } {
    const envHost = (process.env.QQ_MAIL_SMTP_HOST || '').trim();
    const host = (
      envHost && (!this.cfg.mailSmtpHost || this.cfg.mailSmtpHost === QQ_OFFICIAL_DEFAULTS.mailSmtpHost)
        ? envHost
        : (this.cfg.mailSmtpHost || envHost || DEFAULT_QQ_SMTP_HOST)
    ).trim();

    const envPort = Number(process.env.QQ_MAIL_SMTP_PORT);
    const port = (
      Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 && this.cfg.mailSmtpPort === QQ_OFFICIAL_DEFAULTS.mailSmtpPort
        ? envPort
        : (Number.isInteger(this.cfg.mailSmtpPort) && this.cfg.mailSmtpPort > 0 ? this.cfg.mailSmtpPort : DEFAULT_QQ_SMTP_PORT)
    );

    const user = (this.cfg.mailUser || process.env.QQ_MAIL_USER || '').trim();
    const pass = (this.cfg.mailPass || process.env.QQ_MAIL_PASS || '').trim();
    const defaultTo = (this.cfg.mailTo || process.env.QQ_MAIL_TO || user).trim();
    const envFrom = (process.env.QQ_MAIL_FROM_NAME || '').trim();
    const fromName = (
      envFrom && (!this.cfg.mailFromName || this.cfg.mailFromName === QQ_OFFICIAL_DEFAULTS.mailFromName)
        ? envFrom
        : (this.cfg.mailFromName || envFrom || this.botName || 'Coo')
    ).trim();
    const memberEmails = parseMemberEmails(this.cfg.memberEmails);
    return { host, port, user, pass, defaultTo, fromName, memberEmails };
  }

  private resolvedTtsConfig(): {
    enabled: boolean;
    ready: boolean;
    reason?: string;
    preferVoice: boolean;
    config: DashScopeTtsConfig;
  } {
    const enabled = this.cfg.ttsEnabled !== false;
    const apiKey = (this.cfg.ttsApiKey || process.env.QQ_TTS_API_KEY || process.env.DASHSCOPE_API_KEY || '').trim();
    const workspace = (this.cfg.ttsWorkspace || process.env.QQ_TTS_WORKSPACE || process.env.DASHSCOPE_WORKSPACE || '').trim();

    const envRegion = (process.env.QQ_TTS_REGION || process.env.DASHSCOPE_REGION || '').trim();
    const region = (
      envRegion && (!this.cfg.ttsRegion || this.cfg.ttsRegion === QQ_OFFICIAL_DEFAULTS.ttsRegion)
        ? envRegion
        : (this.cfg.ttsRegion || envRegion || DEFAULT_TTS_REGION)
    ).trim();

    const envModel = (process.env.QQ_TTS_MODEL || '').trim();
    const model = (
      envModel && (!this.cfg.ttsModel || this.cfg.ttsModel === QQ_OFFICIAL_DEFAULTS.ttsModel)
        ? envModel
        : (this.cfg.ttsModel || envModel || DEFAULT_TTS_MODEL)
    ).trim();

    const envVoice = (process.env.QQ_TTS_VOICE || '').trim();
    const voice = (
      envVoice && (!this.cfg.ttsVoice || this.cfg.ttsVoice === QQ_OFFICIAL_DEFAULTS.ttsVoice)
        ? envVoice
        : (this.cfg.ttsVoice || envVoice || DEFAULT_TTS_VOICE)
    ).trim();

    const rate = typeof this.cfg.ttsRate === 'number' && Number.isFinite(this.cfg.ttsRate) ? this.cfg.ttsRate : 1;
    const pitch = typeof this.cfg.ttsPitch === 'number' && Number.isFinite(this.cfg.ttsPitch) ? this.cfg.ttsPitch : 1;
    const volume = typeof this.cfg.ttsVolume === 'number' && Number.isFinite(this.cfg.ttsVolume) ? this.cfg.ttsVolume : 50;
    const preferVoice = this.cfg.ttsPreferVoice === true;

    const config: DashScopeTtsConfig = {
      apiKey,
      ...(workspace ? { workspace } : {}),
      region,
      model,
      voice,
      rate,
      pitch,
      volume,
    };

    if (!enabled) {
      return { enabled: false, ready: false, reason: '语音合成功能已在设置中关闭（worlds.qq.ttsEnabled=false）。', preferVoice, config };
    }
    if (!apiKey) {
      return {
        enabled: true,
        ready: false,
        reason: '尚未配置百炼 API Key（可在 .env 设置 DASHSCOPE_API_KEY / DASHSCOPE_WORKSPACE，或在 WebUI 的 QQ 官方机器人设置中填写）。',
        preferVoice,
        config,
      };
    }
    if (!model || !voice) {
      return {
        enabled: true,
        ready: false,
        reason: '语音合成模型或音色 ID 为空（请检查 ttsModel 与 ttsVoice）。',
        preferVoice,
        config,
      };
    }
    return { enabled: true, ready: true, preferVoice, config };
  }

  private resolveEmailRecipient(toOpenId?: string): { ok: true; to: string } | { ok: false; error: string } {
    const mail = this.resolvedMailConfig();
    if (!mail.user || !mail.pass) {
      return {
        ok: false,
        error: '尚未配置 QQ 邮箱发件账号或 SMTP 授权码（可在 .env 中设置 QQ_MAIL_USER / QQ_MAIL_PASS，或在 WebUI 的 QQ 官方机器人设置中填写）。',
      };
    }
    const oid = toOpenId?.trim();
    if (oid) {
      const mapped = mail.memberEmails.get(oid);
      if (mapped) return { ok: true, to: mapped };
      if (mail.memberEmails.size > 0) {
        const alias = this.aliasOf(oid) || this.nameByOpenId.get(oid) || shortOpenId(oid);
        return {
          ok: false,
          error: `尚未给 ${alias}(${oid}) 配置收件邮箱（请在 WebUI 的 memberEmails 中添加 ${oid}=对方QQ邮箱）。`,
        };
      }
    }
    if (!mail.defaultTo || !isValidEmailAddress(mail.defaultTo)) {
      return { ok: false, error: '默认收件 QQ 邮箱无效或未配置。' };
    }
    return { ok: true, to: mail.defaultTo };
  }

  /** Queries live QQ passive-window and QQ Mail reminder readiness for an alarm wakeup. */
  describeAlarmDelivery(target?: string, senderOpenId?: string): AlarmDeliveryHint {
    const nowMs = this.now();
    let passiveAvailable = false;
    let passiveMinutesLeft: number | undefined;
    let passiveSlotsLeft: number | undefined;

    if (target) {
      const conv = parseOfficialConv(target);
      if (conv) {
        const anchor = this.passiveAnchors.get(formatOfficialConv(conv));
        if (anchor) {
          const remainMs = PASSIVE_WINDOW_MS - (nowMs - anchor.receivedAtMs);
          const remainSlots = Math.max(0, anchor.maxReplies - anchor.nextSeq + 1);
          if (remainMs > 0 && remainSlots > 0) {
            passiveAvailable = true;
            passiveMinutesLeft = Math.max(1, Math.ceil(remainMs / 60_000));
            passiveSlotsLeft = remainSlots;
          }
        }
      }
    }

    const emailConfigured = this.resolveEmailRecipient(senderOpenId).ok;
    return {
      passiveAvailable,
      ...(passiveMinutesLeft !== undefined ? { passiveMinutesLeft } : {}),
      ...(passiveSlotsLeft !== undefined ? { passiveSlotsLeft } : {}),
      emailConfigured,
      aiProactive: this.cfg.aiProactive,
    };
  }

  private isConvAllowed(conv: OfficialConv): boolean {
    if (conv.kind === 'group') {
      if (!this.cfg.allowGroup) return false;
      const allow = parseOpenIdSet(this.cfg.allowedGroups);
      return !allow || allow.has(conv.id);
    }
    if (!this.cfg.allowPrivate) return false;
    const allow = parseOpenIdSet(this.cfg.allowedPrivates);
    return !allow || allow.has(conv.id);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.log = host.log;
    this.rebuildMapsFromStore();

    const appId = this.resolvedAppId();
    const appSecret = this.resolvedAppSecret();

    if (this.injectedClient) {
      this.client = this.injectedClient;
    } else if (appId && appSecret) {
      this.client = new QQOfficialClient({
        appId,
        appSecret,
        apiBaseUrl: this.resolvedApiBaseUrl(),
        log: this.log.child('api'),
      });
    } else {
      this.log.warn('QQ 官方机器人尚未配置 AppID / AppSecret，等待配置后重启激活');
    }

    if (this.injectedGateway) {
      this.gateway = this.injectedGateway;
      this.gateway.onDispatch((ev) => this.handleDispatch(ev));
      await this.gateway.start();
    } else if (this.client) {
      this.gateway = new QQOfficialGateway({
        client: this.client,
        log: this.log.child('gateway'),
      });
      this.gateway.onDispatch((ev) => this.handleDispatch(ev));
      await this.gateway.start();
    }

    if (this.cfg.pushEnabled && this.resolvedPushToken()) {
      this.pushError = '';
      const server = new PushHttpServer({
        host: this.resolvedPushHost(),
        port: this.resolvedPushPort(),
        getToken: () => this.resolvedPushToken(),
        getHealth: () => this.healthSnapshot(),
        getTargets: () => this.targetsSnapshot(),
        sendProactive: (req) => this.sendProactiveFromScript(req),
        log: this.log.child('push'),
      });
      try {
        await server.start();
        this.pushServer = server;
      } catch (err) {
        this.pushError = err instanceof Error ? err.message : String(err);
        this.log.error('启动脚本推送 HTTP 服务失败', { error: this.pushError });
      }
    }
  }

  async stop(): Promise<void> {
    await this.pushServer?.stop();
    this.pushServer = undefined;
    await this.gateway?.stop();
    this.gateway = undefined;
  }

  /** Exposed for tests and diagnostics. */
  get pushBoundPort(): number | null {
    return this.pushServer?.boundPort ?? null;
  }

  /** Exposed for tests and diagnostics. */
  getGroupBufferStats(): { groups: number; messages: number } {
    return this.groupBuffer.stats(this.now());
  }

  /** Exposed for tests to inject events directly. */
  handleDispatch(ev: OfficialDispatchEvent): void {
    switch (ev.t) {
      case 'C2C_MESSAGE_CREATE':
        this.enqueue(() => this.handleC2CMessage(ev.d as C2CMessageEvent));
        return;
      case 'GROUP_AT_MESSAGE_CREATE':
        this.enqueue(() => this.handleGroupMessage(ev.d as GroupMessageEvent, true));
        return;
      case 'GROUP_MESSAGE_CREATE':
        this.enqueue(() => this.handleGroupMessage(ev.d as GroupMessageEvent, false));
        return;
      case 'GROUP_ADD_ROBOT':
        this.handleGroupAdded(ev.d as GroupLifecycleEvent);
        return;
      case 'GROUP_DEL_ROBOT':
        this.handleGroupRemoved(ev.d as GroupLifecycleEvent);
        return;
      case 'FRIEND_ADD':
        this.handleFriendAdded(ev.d as FriendLifecycleEvent);
        return;
      case 'FRIEND_DEL':
        this.handleFriendRemoved(ev.d as FriendLifecycleEvent);
        return;
      case 'GROUP_MEMBER_ADD':
        this.handleGroupMemberChange(ev.d as GroupMemberEvent, 'join');
        return;
      case 'GROUP_MEMBER_REMOVE':
        this.handleGroupMemberChange(ev.d as GroupMemberEvent, 'leave');
        return;
      default:
        return;
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.msgChain = this.msgChain.then(task).catch((err) => {
      this.log.error('QQ 官方消息处理异常', { error: err instanceof Error ? err.message : String(err) });
    });
  }

  private async handleC2CMessage(ev: C2CMessageEvent): Promise<void> {
    const host = this.host;
    if (!host || !ev?.id) return;
    const userOpenId = ev.author?.user_openid || ev.author?.id || '';
    if (!userOpenId) return;

    const conv: OfficialConv = { kind: 'private', id: userOpenId };
    this.rememberPrivate(userOpenId, ev.author?.username);
    if (!this.isConvAllowed(conv)) return;

    const shortId = this.nextShortId++;
    const rendered = renderC2CMessage(ev, {
      timezone: this.timezone,
      convLabel: '私聊',
      shortId,
      aliasOf: (oid) => this.aliasOf(oid),
      nameOf: (oid) => this.nameByOpenId.get(oid),
      canUseImages: host.modelFacts.accepts('image/png'),
    });

    this.nameByOpenId.set(rendered.senderId, rendered.senderName);
    const nonGifImageUrls = rendered.images.filter((img) => !img.isGif).map((img) => img.url);
    const downloaded = host.modelFacts.accepts('image/png') && nonGifImageUrls.length > 0
      ? await this.downloadIncomingImages(nonGifImageUrls, `c2c-${shortId}`)
      : { blobs: [] as BlobInput[], failedCount: 0 };

    const deliveredText = downloaded.failedCount > 0
      ? `${rendered.text}\n[提示：有 ${downloaded.failedCount} 张图片下载失败，未附带画面，切勿猜测图里内容]`
      : rendered.text;

    const env = await host.pushEvent(
      {
        type: 'qq.message',
        ts: nowIso(this.timezone, new Date(rendered.timestampMs)),
        source: this.id,
        text: deliveredText,
        senderKey: rendered.senderId,
        meta: {
          short_id: shortId,
          message_id: ev.id,
          ref_idx: readSceneExt(ev.message_scene, 'msg_idx'),
          sender_id: rendered.senderId,
          sender_name: rendered.senderName,
          conv,
        },
        ...(downloaded.blobs.length ? { blobs: downloaded.blobs } : {}),
      },
      { trigger: 'debounce' },
    );

    this.recordMessage({
      shortId,
      rawMsgId: ev.id,
      refIdx: readSceneExt(ev.message_scene, 'msg_idx'),
      conv,
      ts: env.ts,
      receivedAtMs: this.now(),
      maxReplies: C2C_PASSIVE_MAX_REPLIES,
      canPassiveReply: true,
    });
  }

  private async handleGroupMessage(ev: GroupMessageEvent, isAtEvent: boolean): Promise<void> {
    const host = this.host;
    if (!host || !ev?.id || !ev.group_openid) return;
    if (this.deliveredGroupMsgIds.has(ev.id)) return;

    const conv: OfficialConv = { kind: 'group', id: ev.group_openid };
    this.rememberGroup(ev.group_openid);
    if (!this.isConvAllowed(conv)) return;

    const selfName = this.gateway?.botUser?.username || this.botName || '你';
    const convLabel = this.convLabel(conv);
    const preview = renderGroupMessage(ev, isAtEvent, {
      timezone: this.timezone,
      convLabel,
      selfName,
      aliasOf: (oid) => this.aliasOf(oid),
      nameOf: (oid) => this.nameByOpenId.get(oid),
      canUseImages: host.modelFacts.accepts('image/png'),
    });

    if (preview.senderId && preview.senderId !== 'unknown') {
      this.nameByOpenId.set(preview.senderId, preview.senderName);
    }

    const nowMs = this.now();
    const senderBurstKey = `${ev.group_openid}:${preview.senderId}`;
    type GroupWakeReason = 'mention' | 'burst' | 'followup' | 'name' | null;
    let wakeReason: GroupWakeReason = null;

    if (preview.mentionedSelf) {
      wakeReason = 'mention';
      if (preview.senderId && preview.senderId !== 'unknown') {
        this.recentAtByGroupSender.set(senderBurstKey, nowMs);
        if (this.recentAtByGroupSender.size > 256) {
          const oldestKey = this.recentAtByGroupSender.keys().next().value;
          if (oldestKey !== undefined) this.recentAtByGroupSender.delete(oldestKey);
        }
      }
    } else {
      const lastAtMs = this.recentAtByGroupSender.get(senderBurstKey);
      if (lastAtMs !== undefined && nowMs - lastAtMs <= SAME_SENDER_AT_BURST_MS) {
        wakeReason = 'burst';
      }

      const followupSec = Math.max(0, Math.min(300, Math.floor(this.cfg.groupFollowupSeconds) || 0));
      if (!wakeReason && followupSec > 0) {
        const replyState = this.lastBotReplyByGroup.get(ev.group_openid);
        if (
          replyState
          && nowMs - replyState.atMs <= followupSec * 1000
          && replyState.followupWakes < MAX_UNMENTIONED_FOLLOWUPS
        ) {
          replyState.followupWakes++;
          wakeReason = 'followup';
        }
      }

      if (!wakeReason && this.cfg.groupWakeOnName) {
        const lastNameWake = this.lastNameWakeByGroup.get(ev.group_openid) ?? 0;
        if (nowMs - lastNameWake >= NAME_WAKE_COOLDOWN_MS) {
          const candidates = this.botWakeAliases();
          const spoken = extractSpokenGroupText(ev);
          if (candidates.length > 0 && matchesAnyAlias(spoken, candidates)) {
            this.lastNameWakeByGroup.set(ev.group_openid, nowMs);
            wakeReason = 'name';
          }
        }
      }
    }

    // Ordinary non-@ group messages stay strictly in the ephemeral in-memory buffer:
    // NEVER persisted to EventStore and NEVER sent to the LLM.
    if (!wakeReason) {
      this.groupBuffer.push(
        ev.group_openid,
        {
          msgId: ev.id,
          timestampMs: preview.timestampMs,
          line: preview.text,
          images: preview.images,
        },
        nowMs,
      );
      return;
    }

    this.markDeliveredGroupMsg(ev.id);

    const shortId = this.nextShortId++;
    const rendered = renderGroupMessage(ev, isAtEvent, {
      timezone: this.timezone,
      convLabel: this.deliveredConvLabel(conv),
      shortId,
      selfName,
      aliasOf: (oid) => this.aliasOf(oid),
      nameOf: (oid) => this.nameByOpenId.get(oid),
      canUseImages: host.modelFacts.accepts('image/png'),
    });

    const context = this.groupBuffer.consume(ev.group_openid, nowMs, ev.id);
    const segments: string[] = [];
    if (context.lines.length > 0) {
      segments.push(
        `[群聊近期上下文（共 ${context.lines.length} 条，仅暂存内存供当场参考，不写入长期记忆）]`,
        ...context.lines,
        '---',
      );
    }
    segments.push(rendered.text);
    if (wakeReason === 'followup') {
      segments.push('[提示：这是你刚在群里发言后不久的后续消息（未直接 @ 你）；如果对方是在接着跟你聊就自然接一句，如果是群友自己聊开了请直接调用 end_turn 保持安静]');
    } else if (wakeReason === 'name') {
      segments.push('[提示：这条群消息提到了你的名字或外号（未直接 @ 你）；如果确实在叫你再简短回应，否则直接调用 end_turn 保持安静]');
    }

    const blobs: BlobInput[] = [];
    let failedImages = 0;
    if (host.modelFacts.accepts('image/png')) {
      const curUrls = rendered.images.filter((img) => !img.isGif).map((img) => img.url);
      const [ctxDl, curDl] = await Promise.all([
        this.downloadIncomingImages(context.imageUrls, `grp-ctx-${shortId}`),
        this.downloadIncomingImages(curUrls, `grp-${shortId}`),
      ]);
      blobs.push(...ctxDl.blobs, ...curDl.blobs);
      failedImages = ctxDl.failedCount + curDl.failedCount;
    }
    if (failedImages > 0) {
      segments.push(`[提示：有 ${failedImages} 张图片下载失败，未附带画面，切勿猜测图里内容]`);
    }
    const fullText = segments.join('\n');

    const groupName = this.knownGroups.get(ev.group_openid)?.name || undefined;
    const env = await host.pushEvent(
      {
        type: 'qq.message',
        ts: nowIso(this.timezone, new Date(rendered.timestampMs)),
        source: this.id,
        text: fullText,
        senderKey: rendered.senderId,
        meta: {
          short_id: shortId,
          message_id: ev.id,
          ref_idx: readSceneExt(ev.message_scene, 'msg_idx'),
          sender_id: rendered.senderId,
          sender_name: rendered.senderName,
          ...(groupName ? { group_name: groupName } : {}),
          conv,
          context_count: context.lines.length,
          wake_reason: wakeReason,
        },
        ...(blobs.length ? { blobs } : {}),
      },
      { trigger: 'debounce' },
    );

    this.recordMessage({
      shortId,
      rawMsgId: ev.id,
      refIdx: readSceneExt(ev.message_scene, 'msg_idx'),
      conv,
      ts: env.ts,
      receivedAtMs: nowMs,
      maxReplies: Math.max(1, Math.min(50, Math.floor(this.cfg.groupPassiveReplyLimit) || 5)),
      canPassiveReply: true,
    });
  }

  private handleGroupAdded(ev: GroupLifecycleEvent): void {
    if (!ev?.group_openid) return;
    this.rememberGroup(ev.group_openid);
    this.log.info('机器人已加入群聊', { groupOpenId: ev.group_openid });
  }

  private handleGroupRemoved(ev: GroupLifecycleEvent): void {
    if (!ev?.group_openid) return;
    this.knownGroups.delete(ev.group_openid);
    this.passiveAnchors.delete(`group:${ev.group_openid}`);
    this.log.info('机器人已退出群聊', { groupOpenId: ev.group_openid });
  }

  private handleFriendAdded(ev: FriendLifecycleEvent): void {
    if (!ev?.openid) return;
    this.rememberPrivate(ev.openid);
    this.log.info('新好友添加机器人', { userOpenId: ev.openid });
  }

  private handleFriendRemoved(ev: FriendLifecycleEvent): void {
    if (!ev?.openid) return;
    this.knownPrivates.delete(ev.openid);
    this.passiveAnchors.delete(`private:${ev.openid}`);
    this.log.info('好友已移除机器人', { userOpenId: ev.openid });
  }

  private handleGroupMemberChange(ev: GroupMemberEvent, kind: 'join' | 'leave'): void {
    if (!ev?.group_openid) return;
    const conv: OfficialConv = { kind: 'group', id: ev.group_openid };
    if (!this.isConvAllowed(conv)) return;
    const oid = ev.member_openid || ev.user_openid || '';
    const name = (oid ? this.aliasOf(oid) : undefined)
      || ev.member_nickname
      || ev.username
      || (oid ? (this.nameByOpenId.get(oid) ?? shortOpenId(oid)) : '某成员');
    if (oid && (ev.member_nickname || ev.username)) {
      this.nameByOpenId.set(oid, name);
    }
    const verb = kind === 'join' ? '加入了群' : '退出了群';
    this.groupBuffer.push(
      ev.group_openid,
      {
        msgId: `member-${kind}-${oid}-${this.now()}`,
        timestampMs: this.now(),
        line: `[${this.convLabel(conv)} 系统] ${name}${oid ? `(${oid})` : ''}${verb}`,
        images: [],
      },
      this.now(),
    );
  }

  private markDeliveredGroupMsg(msgId: string): void {
    this.deliveredGroupMsgIds.add(msgId);
    if (this.deliveredGroupMsgIds.size > MAX_TRACKED_GROUP_MSG_IDS) {
      const oldest = this.deliveredGroupMsgIds.values().next().value;
      if (oldest !== undefined) this.deliveredGroupMsgIds.delete(oldest);
    }
  }

  private rememberGroup(groupOpenId: string, knownName?: string): void {
    const existing = this.knownGroups.get(groupOpenId);
    const nowStr = nowIso(this.timezone, new Date(this.now()));
    this.knownGroups.set(groupOpenId, {
      id: groupOpenId,
      name: knownName?.trim() || existing?.name || '',
      lastActiveAt: nowStr,
    });
    if (!knownName && !existing?.name && this.client && !this.pendingGroupInfoLookups.has(groupOpenId)) {
      this.pendingGroupInfoLookups.add(groupOpenId);
      void this.client.getGroupInfo(groupOpenId)
        .then((info) => {
          if (info?.group_name) {
            const cur = this.knownGroups.get(groupOpenId);
            if (cur) cur.name = info.group_name;
          }
        })
        .catch(() => { /* ignore optional metadata lookup error */ })
        .finally(() => this.pendingGroupInfoLookups.delete(groupOpenId));
    }
  }

  private rememberPrivate(userOpenId: string, knownName?: string): void {
    const existing = this.knownPrivates.get(userOpenId);
    const nowStr = nowIso(this.timezone, new Date(this.now()));
    const cleanName = knownName?.trim() || existing?.name || '';
    this.knownPrivates.set(userOpenId, {
      id: userOpenId,
      name: cleanName,
      lastActiveAt: nowStr,
    });
    if (cleanName) this.nameByOpenId.set(userOpenId, cleanName);
    if (!cleanName && this.client && !this.pendingUserInfoLookups.has(userOpenId)) {
      this.pendingUserInfoLookups.add(userOpenId);
      void this.client.getUserInfo(userOpenId)
        .then((info) => {
          if (info?.username) {
            const cur = this.knownPrivates.get(userOpenId);
            if (cur) cur.name = info.username;
            this.nameByOpenId.set(userOpenId, info.username);
          }
        })
        .catch(() => { /* ignore optional metadata lookup error */ })
        .finally(() => this.pendingUserInfoLookups.delete(userOpenId));
    }
  }

  private recordMessage(input: Omit<KnownMessageRecord, 'nextSeq'>): void {
    const rec: KnownMessageRecord = { ...input, nextSeq: 1 };
    this.knownByShortId.set(String(rec.shortId), rec);
    this.knownByRawId.set(rec.rawMsgId, rec);
    if (rec.canPassiveReply) {
      this.passiveAnchors.set(formatOfficialConv(rec.conv), {
        rawMsgId: rec.rawMsgId,
        receivedAtMs: rec.receivedAtMs,
        nextSeq: 1,
        maxReplies: rec.maxReplies,
      });
    }
  }

  private rebuildMapsFromStore(): void {
    const host = this.host;
    if (!host) return;
    const events = host.store.range({ source: this.id });
    const nowMs = this.now();
    const maxSeqByMsgId = new Map<string, number>();
    let maxShort = 0;

    for (const e of events) {
      const meta = e.meta ?? {};
      const conv = meta.conv as Partial<OfficialConv> | undefined;
      const validConv = (conv?.kind === 'group' || conv?.kind === 'private') && typeof conv.id === 'string'
        ? { kind: conv.kind, id: conv.id }
        : null;
      const groupName = typeof meta.group_name === 'string' ? meta.group_name.trim() : '';

      if (validConv) {
        if (validConv.kind === 'group') {
          const prev = this.knownGroups.get(validConv.id);
          const newerTs = !prev || (Date.parse(e.ts) || 0) >= (Date.parse(prev.lastActiveAt) || 0)
            ? e.ts
            : prev.lastActiveAt;
          this.knownGroups.set(validConv.id, {
            id: validConv.id,
            name: groupName || prev?.name || '',
            lastActiveAt: newerTs,
          });
        } else {
          const prev = this.knownPrivates.get(validConv.id);
          const newerTs = !prev || (Date.parse(e.ts) || 0) >= (Date.parse(prev.lastActiveAt) || 0)
            ? e.ts
            : prev.lastActiveAt;
          this.knownPrivates.set(validConv.id, {
            id: validConv.id,
            name: prev?.name || '',
            lastActiveAt: newerTs,
          });
        }
      }

      const sid = typeof meta.sender_id === 'string' ? meta.sender_id : undefined;
      const sname = typeof meta.sender_name === 'string' ? meta.sender_name : undefined;
      if (sid && sname) {
        this.nameByOpenId.set(sid, sname);
        if (validConv?.kind === 'private') {
          const p = this.knownPrivates.get(validConv.id);
          if (p) p.name = sname;
        }
      }

      if (e.type === 'qq.self') {
        const passiveMsgId = typeof meta.passive_msg_id === 'string' ? meta.passive_msg_id : '';
        const passiveMsgSeq = Number(meta.passive_msg_seq);
        if (passiveMsgId && Number.isInteger(passiveMsgSeq) && passiveMsgSeq > 0) {
          maxSeqByMsgId.set(passiveMsgId, Math.max(maxSeqByMsgId.get(passiveMsgId) ?? 0, passiveMsgSeq));
        }
      }

      const shortId = Number(meta.short_id);
      const rawMsgId = typeof meta.message_id === 'string' ? meta.message_id : '';
      if (Number.isInteger(shortId) && shortId > 0) {
        maxShort = Math.max(maxShort, shortId);
        if (validConv && rawMsgId) {
          const rec: KnownMessageRecord = {
            shortId,
            rawMsgId,
            refIdx: typeof meta.ref_idx === 'string' ? meta.ref_idx : undefined,
            conv: validConv,
            ts: e.ts,
            receivedAtMs: Date.parse(e.ts) || 0,
            nextSeq: 1,
            maxReplies: validConv.kind === 'group'
              ? Math.max(1, Math.min(50, Math.floor(this.cfg.groupPassiveReplyLimit) || 5))
              : C2C_PASSIVE_MAX_REPLIES,
            canPassiveReply: e.type === 'qq.message',
          };
          this.knownByShortId.set(String(shortId), rec);
          this.knownByRawId.set(rawMsgId, rec);
        }
      }
    }

    for (const [msgId, usedSeq] of maxSeqByMsgId.entries()) {
      const rec = this.knownByRawId.get(msgId);
      if (rec) rec.nextSeq = Math.max(rec.nextSeq, usedSeq + 1);
    }

    for (const rec of this.knownByRawId.values()) {
      if (!rec.canPassiveReply) continue;
      if (rec.receivedAtMs <= 0 || nowMs - rec.receivedAtMs > PASSIVE_WINDOW_MS) continue;
      const key = formatOfficialConv(rec.conv);
      const cur = this.passiveAnchors.get(key);
      if (!cur || rec.receivedAtMs >= cur.receivedAtMs) {
        this.passiveAnchors.set(key, {
          rawMsgId: rec.rawMsgId,
          receivedAtMs: rec.receivedAtMs,
          nextSeq: rec.nextSeq,
          maxReplies: rec.maxReplies,
        });
      }
    }

    this.nextShortId = maxShort + 1;
  }

  private async downloadIncomingImages(
    urls: string[],
    prefix: string,
  ): Promise<{ blobs: BlobInput[]; failedCount: number }> {
    const valid = urls.map((url, idx) => ({ url, idx })).filter((item) => Boolean(item.url));
    if (valid.length === 0) return { blobs: [], failedCount: 0 };

    const settled = await Promise.all(
      valid.map(async ({ url, idx }): Promise<BlobInput | null> => {
        try {
          const img = await this.downloadImage(url, DEFAULT_IMAGE_DOWNLOAD_OPTIONS);
          return {
            bytes: img.buffer,
            mime: img.mime,
            name: `${prefix}-${idx + 1}.${extensionForMime(img.mime)}`,
            fallbackText: `QQ图片 ${idx + 1}`,
          };
        } catch (err) {
          this.log.warn('下载 QQ 官方入站图片失败', { url: url.slice(0, 80), error: String(err) });
          return null;
        }
      }),
    );

    const blobs: BlobInput[] = [];
    let failedCount = 0;
    for (const item of settled) {
      if (item) blobs.push(item);
      else failedCount++;
    }
    return { blobs, failedCount };
  }

  private convLabel(conv: OfficialConv): string {
    if (conv.kind === 'private') return '私聊';
    const name = this.knownGroups.get(conv.id)?.name;
    return name ? `群「${name}」` : `群「${shortOpenId(conv.id)}」`;
  }

  /** Delivered group message header includes full `group:<group_openid>` so brand-new groups are immediately addressable. */
  private deliveredConvLabel(conv: OfficialConv): string {
    if (conv.kind === 'private') return '私聊';
    const name = this.knownGroups.get(conv.id)?.name;
    return name ? `群「${name}」 group:${conv.id}` : `群 group:${conv.id}`;
  }

  private targetDesc(conv: OfficialConv): string {
    if (conv.kind === 'group') {
      const name = this.knownGroups.get(conv.id)?.name;
      return name ? `群「${name}」(${conv.id})` : `group:${conv.id}`;
    }
    const name = this.knownPrivates.get(conv.id)?.name || this.nameByOpenId.get(conv.id);
    return name ? `私聊 ${name}(${conv.id})` : `private:${conv.id}`;
  }

  private lookupMessage(rawKey: unknown): KnownMessageRecord | undefined {
    if (rawKey === undefined || rawKey === null || rawKey === '') return undefined;
    const cleaned = String(rawKey).trim().replace(/^#/, '');
    if (!cleaned) return undefined;
    return this.knownByShortId.get(cleaned) ?? this.knownByRawId.get(cleaned);
  }

  /** Allocates the next `(msg_id, msg_seq)` passive reply slot, or returns null when expired/exhausted. */
  private claimPassiveSlot(conv: OfficialConv, replyRec?: KnownMessageRecord): { msgId: string; msgSeq: number } | null {
    const now = this.now();
    if (
      replyRec
      && replyRec.canPassiveReply
      && sameOfficialConv(replyRec.conv, conv)
      && now - replyRec.receivedAtMs <= PASSIVE_WINDOW_MS
      && replyRec.nextSeq <= replyRec.maxReplies
    ) {
      const msgSeq = replyRec.nextSeq++;
      const anchor = this.passiveAnchors.get(formatOfficialConv(conv));
      if (anchor && anchor.rawMsgId === replyRec.rawMsgId) {
        anchor.nextSeq = Math.max(anchor.nextSeq, replyRec.nextSeq);
      }
      return { msgId: replyRec.rawMsgId, msgSeq };
    }

    const anchor = this.passiveAnchors.get(formatOfficialConv(conv));
    if (anchor && now - anchor.receivedAtMs <= PASSIVE_WINDOW_MS && anchor.nextSeq <= anchor.maxReplies) {
      const msgSeq = anchor.nextSeq++;
      const rec = this.knownByRawId.get(anchor.rawMsgId);
      if (rec) rec.nextSeq = Math.max(rec.nextSeq, anchor.nextSeq);
      return { msgId: anchor.rawMsgId, msgSeq };
    }
    return null;
  }

  /** Rolls back a locally claimed passive slot when QQ API rejects a send before consuming `msg_seq`. */
  private rollbackPassiveSlot(conv: OfficialConv, slot: { msgId: string; msgSeq: number }): void {
    const rec = this.knownByRawId.get(slot.msgId);
    if (rec && rec.nextSeq === slot.msgSeq + 1) {
      rec.nextSeq = slot.msgSeq;
    }
    const anchor = this.passiveAnchors.get(formatOfficialConv(conv));
    if (anchor && anchor.rawMsgId === slot.msgId && anchor.nextSeq === slot.msgSeq + 1) {
      anchor.nextSeq = slot.msgSeq;
    }
  }

  /** Sends proactive messages from external script push API (bypasses LLM completely). */
  async sendProactiveFromScript(req: PushRequestInput): Promise<PushResultItem[]> {
    const client = this.client;
    if (!client) throw new Error('QQ Official Bot client is not configured (missing AppID/AppSecret)');

    const results: PushResultItem[] = [];
    if (req.text) {
      const payload = buildTextPayload({
        kind: req.target.kind,
        text: req.text,
        markdown: req.markdown,
      });
      const res = await client.sendMessage(req.target, payload);
      results.push({ kind: 'text', id: res.id, timestamp: res.timestamp });
    }

    if (req.imageUrl || req.imageBase64) {
      let fileInfo: string;
      if (req.imageBase64) {
        const cleanB64 = req.imageBase64.replace(/^data:[^;]+;base64,/, '');
        const bytes = new Uint8Array(Buffer.from(cleanB64, 'base64'));
        fileInfo = await client.uploadMediaBytes(req.target, {
          fileType: 1,
          bytes,
          fileName: req.imageName || 'push.png',
        });
      } else {
        fileInfo = await client.uploadMediaByUrl(req.target, {
          fileType: 1,
          url: req.imageUrl!,
        });
      }
      const res = await client.sendMessage(req.target, buildMediaPayload({ fileInfo }));
      results.push({ kind: 'image', id: res.id, timestamp: res.timestamp });
    }

    if (req.voiceText) {
      const tts = this.resolvedTtsConfig();
      if (!tts.ready) {
        throw new Error(tts.reason || 'TTS is not configured');
      }
      const synth = await this.synthesizeVoice(tts.config, req.voiceText);
      const fileInfo = await client.uploadMediaBytes(req.target, {
        fileType: 3,
        bytes: synth.silk,
        fileName: 'voice.silk',
      });
      const res = await client.sendMessage(req.target, buildMediaPayload({ fileInfo }));
      results.push({ kind: 'voice', id: res.id, timestamp: res.timestamp });
    }

    if (req.recordHistory && this.host) {
      const summary = [
        req.text,
        (req.imageUrl || req.imageBase64) ? '[图片]' : '',
        req.voiceText ? `[语音: ${sanitizeTtsText(req.voiceText)}]` : '',
      ].filter(Boolean).join(' ');
      await this.host.pushEvent(
        {
          type: 'qq.push',
          ts: nowIso(this.timezone, new Date(this.now())),
          source: this.id,
          text: `[${this.convLabel(req.target)} ${shortTime(this.timezone, new Date(this.now()))}] [脚本主动推送]: ${summary}`,
          senderKey: 'script-push',
          meta: { conv: req.target, message_id: results[0]?.id },
        },
        { deliver: false },
      );
    }

    return results;
  }

  private healthSnapshot(): Record<string, unknown> {
    const buf = this.groupBuffer.stats(this.now());
    return {
      gatewayState: this.gateway?.state ?? (this.client ? 'offline' : 'unconfigured'),
      lastError: this.gateway?.lastError || undefined,
      botUser: this.gateway?.botUser ?? null,
      groupsCount: this.knownGroups.size,
      privatesCount: this.knownPrivates.size,
      groupMemoryBuffer: buf,
      aiProactive: this.cfg.aiProactive,
    };
  }

  private targetsSnapshot(): {
    groups: Array<{ id: string; name: string; lastActiveAt?: string }>;
    privates: Array<{ id: string; name: string; lastActiveAt?: string }>;
  } {
    return {
      groups: [...this.knownGroups.values()],
      privates: [...this.knownPrivates.values()],
    };
  }

  envPromptVars(): Record<string, string> {
    const bot = this.gateway?.botUser;
    const identity = bot
      ? `你的 QQ 官方机器人名称是「${bot.username}」(ID: ${bot.id})。`
      : '';

    const convLines: string[] = [];
    for (const g of this.knownGroups.values()) {
      if (!this.isConvAllowed({ kind: 'group', id: g.id })) continue;
      convLines.push(
        g.name
          ? `- 群「${g.name}」(to="group:${g.id}")`
          : `- 群(to="group:${g.id}")`,
      );
    }
    for (const p of this.knownPrivates.values()) {
      if (!this.isConvAllowed({ kind: 'private', id: p.id })) continue;
      const displayName = this.aliasOf(p.id) || p.name;
      convLines.push(
        displayName
          ? `- 私聊 ${displayName}(to="private:${p.id}")`
          : `- 私聊(to="private:${p.id}")`,
      );
    }

    const policy = this.cfg.aiProactive
      ? '当前模式：允许主动发送消息与被动回复。'
      : '当前模式：仅允许在收到消息后 60 分钟内被动回复（主动推送由外部脚本负责，不要主动向无人发消息的会话发话）。';

    const aliases = this.memberAliasMap();
    const memberAliases = aliases.size > 0
      ? `已记住的群友/好友称呼备注：\n${[...aliases.entries()].map(([id, name]) => `- ${name}(${id})`).join('\n')}`
      : '';

    const stickers = this.listStickers();
    const stickersText = stickers.length > 0
      ? stickers.map((name) => `- mem:blobs/stickers/${name}`).join('\n')
      : '';

    const tts = this.resolvedTtsConfig();
    const ttsText = tts.ready
      ? (tts.preferVoice
        ? '语音合成已就绪（当前偏好：优先语音回复）。平时聊天可优先用 `qq_send` 的 `voice` 参数发简短自然的口语语音条（需要发代码、数字清单、或纯表情包时再发文字/图片）。'
        : '语音合成已就绪（当前偏好：自然按需发语音）。平时正常打字聊天；当对方让你发语音、发来语音消息、或道晚安/撒娇/安慰/情绪特别到位时，可用 `qq_send` 的 `voice` 参数发一条自然语音条。')
      : '语音合成暂未配置（当前请只用文字或表情包回复，不要传 `voice` 参数）。';

    return {
      'qq.identity': identity,
      'qq.conversations': convLines.join('\n'),
      'qq.policy': policy,
      'qq.memberAliases': memberAliases,
      'qq.stickers': stickersText,
      'qq.tts': ttsText,
    };
  }

  tools(): ToolDef[] {
    return [
      this.sendTool(),
      this.setAliasTool(),
      this.contextTool(),
      this.sendEmailTool(),
      ...createOfficialHistoryTools({
        source: this.id,
        host: () => this.host,
        messageTs: (key) => this.lookupMessage(key)?.ts,
        timezone: this.timezone,
      }),
    ];
  }

  private sendEmailTool(): ToolDef {
    return {
      ...QQ_SEND_EMAIL_DECL,
      handler: async (args) => {
        const subject = typeof args.subject === 'string' ? args.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 60) : '';
        const body = typeof args.body === 'string' ? args.body.trim().slice(0, 2000) : '';
        const toOpenId = typeof args.to_openid === 'string' && args.to_openid.trim() ? args.to_openid.trim() : undefined;
        if (!subject) return '[bad input] subject 不能为空';
        if (!body) return '[bad input] body 不能为空';

        const recipient = this.resolveEmailRecipient(toOpenId);
        if (!recipient.ok) return `[email unavailable] ${recipient.error}`;

        const mail = this.resolvedMailConfig();
        try {
          await this.sendEmail(
            {
              host: mail.host,
              port: mail.port,
              user: mail.user,
              pass: mail.pass,
              fromName: mail.fromName,
            },
            { to: recipient.to, subject, body },
          );
          if (this.host) {
            await this.host.pushEvent(
              {
                type: 'qq.email',
                ts: nowIso(this.timezone, new Date(this.now())),
                source: this.id,
                text: `[QQ邮箱提醒 ${shortTime(this.timezone, new Date(this.now()))}] 你 → ${recipient.to}｜${subject}: ${body}`,
                senderKey: this.gateway?.botUser?.id || 'self',
                meta: { to_email: recipient.to, subject, ...(toOpenId ? { to_openid: toOpenId } : {}) },
              },
              { deliver: false },
            ).catch(() => {});
          }
          return `[email sent → ${recipient.to}] 标题「${subject}」已通过 QQ 邮箱发出。`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log.warn('发送 QQ 邮箱提醒失败', { to: recipient.to, error: msg });
          return `[email failed] ${msg}`;
        }
      },
    };
  }

  private contextTool(): ToolDef {
    return {
      ...QQ_CONTEXT_DECL,
      handler: async () => {
        const nowMs = this.now();
        const bot = this.gateway?.botUser;
        const sections: string[] = [];
        sections.push(
          bot
            ? `机器人身份：${bot.username} (ID: ${bot.id})`
            : '机器人身份：与 QQ 官方网关尚未就绪',
        );

        const passiveHint = (conv: OfficialConv): string => {
          const anchor = this.passiveAnchors.get(formatOfficialConv(conv));
          if (!anchor) return '当前无可复用被动回复窗口';
          const remainMs = PASSIVE_WINDOW_MS - (nowMs - anchor.receivedAtMs);
          const remainSlots = Math.max(0, anchor.maxReplies - anchor.nextSeq + 1);
          if (remainMs <= 0 || remainSlots <= 0) return '被动回复窗口已过期或额度已用完';
          return `被动回复可用（约剩 ${Math.max(1, Math.ceil(remainMs / 60_000))} 分钟，余 ${remainSlots} 次）`;
        };

        const convLines: string[] = [];
        for (const g of this.knownGroups.values()) {
          if (!this.isConvAllowed({ kind: 'group', id: g.id })) continue;
          const label = g.name ? `群「${g.name}」` : '群';
          convLines.push(`- ${label} to="group:${g.id}" · ${passiveHint({ kind: 'group', id: g.id })}`);
        }
        for (const p of this.knownPrivates.values()) {
          if (!this.isConvAllowed({ kind: 'private', id: p.id })) continue;
          const displayName = this.aliasOf(p.id) || p.name;
          const label = displayName ? `私聊 ${displayName}` : '私聊';
          convLines.push(`- ${label} to="private:${p.id}" · ${passiveHint({ kind: 'private', id: p.id })}`);
        }
        sections.push(`已知会话：\n${convLines.length ? convLines.join('\n') : '(暂无)'}`);

        const aliases = this.memberAliasMap();
        if (aliases.size > 0) {
          sections.push(
            `群友/好友称呼备注：\n${[...aliases.entries()].map(([id, name]) => `- ${name}(${id})`).join('\n')}`,
          );
        }

        const stickers = this.listStickers();
        sections.push(
          `表情包库存（blobs/stickers/）：\n${stickers.length ? stickers.map((s) => `- mem:blobs/stickers/${s}`).join('\n') : '(空)'}`,
        );

        const mailCfg = this.resolvedMailConfig();
        const mailReady = Boolean(mailCfg.user && mailCfg.pass && isValidEmailAddress(mailCfg.defaultTo));
        const memberEmailLines = [...mailCfg.memberEmails.entries()]
          .map(([oid, addr]) => `${this.aliasOf(oid) || this.nameByOpenId.get(oid) || shortOpenId(oid)}(${oid}) -> ${addr}`);
        sections.push(
          mailReady
            ? `QQ 邮箱提醒通道：已就绪（发件人 ${mailCfg.fromName} <${mailCfg.user}>，默认收件 ${mailCfg.defaultTo}${memberEmailLines.length ? `；已配置好友邮箱：${memberEmailLines.join('、')}` : ''}）`
            : 'QQ 邮箱提醒通道：未配置（超过 58 分钟被动窗口的跨天提醒需配置 QQ_MAIL_USER 与 QQ_MAIL_PASS）',
        );

        const tts = this.resolvedTtsConfig();
        sections.push(
          tts.ready
            ? `语音合成 (TTS)：已就绪（模型 ${tts.config.model}，音色 ${tts.config.voice}${tts.config.workspace ? `，空间 ${tts.config.workspace}` : ''}，模式：${tts.preferVoice ? '优先语音' : '按需发语音'}）`
            : `语音合成 (TTS)：未就绪（${tts.reason ?? '未配置'}）`,
        );
        return sections.join('\n\n');
      },
    };
  }

  private setAliasTool(): ToolDef {
    return {
      ...QQ_SET_ALIAS_DECL,
      handler: async (args) => {
        const openid = typeof args.openid === 'string' ? args.openid.trim() : '';
        if (!VALID_OPENID_RE.test(openid)) {
          return `[bad input] invalid openid "${openid}"`;
        }
        if (typeof args.name !== 'string') {
          return '[bad input] name must be a string';
        }
        const cleaned = args.name.replace(/[\r\n=:：;；]+/g, ' ').trim().slice(0, 24);
        const map = this.memberAliasMap();
        if (!cleaned) {
          map.delete(openid);
        } else {
          map.set(openid, cleaned);
          this.nameByOpenId.set(openid, cleaned);
          const priv = this.knownPrivates.get(openid);
          if (priv) priv.name = cleaned;
        }
        const serialized = formatMemberAliases(map);
        this.cfg.memberAliases = serialized;
        try {
          this.persist?.({ memberAliases: serialized });
        } catch (err) {
          this.log.warn('持久化群友称呼备注失败', { error: err instanceof Error ? err.message : String(err) });
        }
        return cleaned
          ? `[saved alias] ${openid} -> ${cleaned}`
          : `[removed alias] ${openid}`;
      },
    };
  }

  private sendTool(): ToolDef {
    return {
      ...QQ_SEND_DECL,
      handler: async (args) => {
        const host = this.host;
        const client = this.client;
        if (!host || !client) return '[send failed] QQ Official Bot is not connected (configure AppID and AppSecret)';

        const toRaw = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
        const imageArg = typeof args.image === 'string' && args.image.trim() ? args.image.trim() : undefined;
        const voiceArg = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : undefined;
        const replyRec = this.lookupMessage(args.reply_to);
        if (args.reply_to !== undefined && args.reply_to !== null && String(args.reply_to).trim() !== '' && !replyRec) {
          return `[send failed] no recorded QQ message matching reply_to="${String(args.reply_to)}"`;
        }

        const atParsed = parseAtOpenIds(args.at);
        if ('error' in atParsed) return `[bad input] ${atParsed.error}`;
        const atList = atParsed.ids;

        const rawMessages = Array.isArray(args.messages)
          ? args.messages.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).slice(0, MAX_BURST_MESSAGES)
          : [];
        const singleText = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : '';
        const texts = rawMessages.length > 0 ? rawMessages : (singleText ? [singleText] : []);

        if (texts.length === 0 && !imageArg && !voiceArg && atList.length === 0) {
          return '[bad input] provide at least one of text, messages, image, voice, or at';
        }

        let target: OfficialConv | null = null;
        if (toRaw) {
          target = parseOfficialConv(toRaw);
          if (!target) {
            return `[bad input] invalid target "${toRaw}"; use "group:<group_openid>" or "private:<user_openid>"`;
          }
        } else if (replyRec) {
          target = replyRec.conv;
        } else {
          return '[bad input] provide "to" ("group:<group_openid>" or "private:<user_openid>")';
        }

        if (!this.isConvAllowed(target)) {
          return `[send failed] conversation ${formatOfficialConv(target)} is disabled or not in whitelist`;
        }
        if (atList.length > 0 && target.kind !== 'group') {
          return '[bad input] @-mentions only work in group chats';
        }
        if (replyRec && !sameOfficialConv(replyRec.conv, target)) {
          return `[send failed] #${replyRec.shortId} belongs to another conversation; cannot quote-reply across conversations`;
        }

        const blockedUrls = texts.flatMap((t) => detectBlockedUrls(t));
        if (blockedUrls.length > 0) {
          const preview = [...new Set(blockedUrls)].slice(0, 3).join('、');
          return `[send blocked] 消息包含网址或域名（${preview}），QQ 官方机器人不允许直接发送链接。请去掉网址、改用网站名或口语文字描述后重新调用 qq_send（本次未消耗回复次数）。`;
        }

        let imageBlob: { bytes: Uint8Array; mime: string } | undefined;
        if (imageArg) {
          const got = host.blob(imageArg);
          if (!got) return `[send failed] no blob found for "${imageArg}"`;
          if (!got.mime.startsWith('image/')) return `[send failed] "${imageArg}" is ${got.mime}, not an image`;
          imageBlob = got;
        }

        let voiceText: string | undefined;
        let ttsConfig: DashScopeTtsConfig | undefined;
        if (voiceArg) {
          const tts = this.resolvedTtsConfig();
          if (!tts.ready) {
            return `[voice unavailable] ${tts.reason ?? '语音合成未配置'}`;
          }
          const cleanedVoice = sanitizeTtsText(voiceArg);
          if (!cleanedVoice) {
            return '[bad input] voice 文本清理表情与格式后为空，请传入可朗读的中文口语内容';
          }
          voiceText = cleanedVoice;
          ttsConfig = tts.config;
        }

        // Build individual API steps (official API sends text and rich media as distinct messages).
        type SendStep =
          | { kind: 'text'; text: string; at?: string[]; refIdx?: string }
          | { kind: 'image'; bytes: Uint8Array; mime: string; handle: string; refIdx?: string }
          | { kind: 'voice'; text: string; ttsConfig: DashScopeTtsConfig; refIdx?: string };

        const steps: SendStep[] = [];
        const refIdx = replyRec?.refIdx;

        if (texts.length > 0) {
          for (let i = 0; i < texts.length; i++) {
            steps.push({
              kind: 'text',
              text: texts[i]!,
              ...(i === 0 && atList.length > 0 ? { at: atList } : {}),
              ...(i === 0 && refIdx ? { refIdx } : {}),
            });
          }
        } else if (atList.length > 0) {
          steps.push({ kind: 'text', text: '', at: atList, ...(refIdx ? { refIdx } : {}) });
        }

        if (imageBlob && imageArg) {
          steps.push({
            kind: 'image',
            bytes: imageBlob.bytes,
            mime: imageBlob.mime,
            handle: imageArg,
            ...(steps.length === 0 && refIdx ? { refIdx } : {}),
          });
        }

        if (voiceText && ttsConfig) {
          steps.push({
            kind: 'voice',
            text: voiceText,
            ttsConfig,
            ...(steps.length === 0 && refIdx ? { refIdx } : {}),
          });
        }

        const receipts: string[] = [];
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i]!;
          const passive = this.claimPassiveSlot(target, replyRec);
          if (!passive && !this.cfg.aiProactive) {
            const note = '[send blocked] 当前禁止 AI 主动发言，只能在收到消息后 60 分钟内被动回复（主动推送请使用脚本推送接口，或在设置中开启 worlds.qq.aiProactive）。';
            return receipts.length ? [...receipts, note].join('\n') : note;
          }

          const delay = this.nextPause(
            step.kind === 'text' ? { kind: 'text', text: step.text } : { kind: step.kind },
            i,
          );
          if (delay > 0) await sleep(delay);

          try {
            let resId: string | undefined;
            let resRefIdx: string | undefined;
            let voiceDurationMs: number | undefined;
            let voiceSpokenText: string | undefined;
            if (step.kind === 'text') {
              const textInput = {
                kind: target.kind,
                text: step.text,
                at: step.at,
                msgId: passive?.msgId,
                msgSeq: passive?.msgSeq,
                refIdx: step.refIdx,
              };
              const payload = buildTextPayload(textInput);
              let res;
              try {
                res = await client.sendMessage(target, payload);
              } catch (sendErr) {
                if (payload.msg_type === 2 && isMarkdownNotAllowedError(sendErr)) {
                  this.log.warn('群 Markdown 发送被拒，自动降级为纯文本发送', {
                    target: formatOfficialConv(target),
                    error: sendErr instanceof Error ? sendErr.message : String(sendErr),
                  });
                  const fallbackPayload = buildPlainFallbackTextPayload(
                    textInput,
                    (oid) => this.aliasOf(oid) || this.nameByOpenId.get(oid),
                  );
                  res = await client.sendMessage(target, fallbackPayload);
                } else {
                  throw sendErr;
                }
              }
              resId = res.id;
              resRefIdx = res.ext_info?.ref_idx;
            } else if (step.kind === 'image') {
              const ext = extensionForMime(step.mime);
              const fileInfo = await client.uploadMediaBytes(target, {
                fileType: 1,
                bytes: step.bytes,
                fileName: `image.${ext}`,
              });
              const payload = buildMediaPayload({
                fileInfo,
                msgId: passive?.msgId,
                msgSeq: passive?.msgSeq,
                refIdx: step.refIdx,
              });
              const res = await client.sendMessage(target, payload);
              resId = res.id;
              resRefIdx = res.ext_info?.ref_idx;
            } else {
              const synth = await this.synthesizeVoice(step.ttsConfig, step.text);
              voiceDurationMs = synth.durationMs;
              voiceSpokenText = synth.spokenText;
              const fileInfo = await client.uploadMediaBytes(target, {
                fileType: 3,
                bytes: synth.silk,
                fileName: 'voice.silk',
              });
              const payload = buildMediaPayload({
                fileInfo,
                msgId: passive?.msgId,
                msgSeq: passive?.msgSeq,
                refIdx: step.refIdx,
              });
              const res = await client.sendMessage(target, payload);
              resId = res.id;
              resRefIdx = res.ext_info?.ref_idx;
            }

            const selfShortId = this.nextShortId++;
            const atMark = step.kind === 'text' && step.at?.length
              ? step.at.map((id) => (id === 'all' ? '@全体成员' : `@${id}`)).join(' ')
              : '';
            const selfBody = step.kind === 'text'
              ? [atMark, step.text].filter(Boolean).join(' ')
              : step.kind === 'image'
                ? `[图片: ${step.handle}]`
                : `[语音(${Math.max(1, Math.round((voiceDurationMs ?? 0) / 1000))}秒): ${voiceSpokenText ?? step.text}]`;

            const groupName = target.kind === 'group' ? (this.knownGroups.get(target.id)?.name || undefined) : undefined;
            const env = await host.pushEvent(
              {
                type: 'qq.self',
                ts: nowIso(this.timezone, new Date(this.now())),
                source: this.id,
                text: `#${selfShortId} [${this.convLabel(target)} ${shortTime(this.timezone, new Date(this.now()))}] 你: ${selfBody}`,
                ...(step.kind === 'image' ? { blobs: [{ handle: step.handle, fallbackText: '你发出的图片' }] } : {}),
                senderKey: this.gateway?.botUser?.id || 'self',
                meta: {
                  short_id: selfShortId,
                  message_id: resId,
                  ref_idx: resRefIdx,
                  ...(voiceDurationMs !== undefined ? { voice_duration_ms: voiceDurationMs } : {}),
                  ...(passive ? { passive_msg_id: passive.msgId, passive_msg_seq: passive.msgSeq } : {}),
                  ...(groupName ? { group_name: groupName } : {}),
                  conv: target,
                },
              },
              { deliver: false },
            );

            if (resId) {
              this.recordMessage({
                shortId: selfShortId,
                rawMsgId: resId,
                refIdx: resRefIdx,
                conv: target,
                ts: env.ts,
                receivedAtMs: this.now(),
                maxReplies: 0,
                canPassiveReply: false,
              });
            }
            if (target.kind === 'group') {
              this.lastBotReplyByGroup.set(target.id, { atMs: this.now(), followupWakes: 0 });
            }
            receipts.push(`[sent #${selfShortId} → ${this.targetDesc(target)}]`);
          } catch (err) {
            if (passive && !isMsgSeqDuplicateError(err)) {
              this.rollbackPassiveSlot(target, passive);
            }
            const friendly = step.kind === 'voice'
              ? `[send failed] ${err instanceof QQOfficialApiError ? formatFriendlyApiError(err) : formatFriendlyTtsError(err)}`
              : `[send failed] ${formatFriendlyApiError(err)}`;
            return receipts.length ? [...receipts, friendly].join('\n') : friendly;
          }
        }

        return receipts.join('\n');
      },
    };
  }

  webUi(language: Language = this.getLanguage()): WorldWebUiDecl {
    const zhUi = language === 'zh' || language === 'zh-Hant';
    const hasCreds = Boolean(this.resolvedAppId() && this.resolvedAppSecret());
    const gwState = this.gateway?.state ?? 'offline';
    const bufStats = this.groupBuffer.stats(this.now());

    const gwLampState = !hasCreds
      ? 'offline' as const
      : gwState === 'online'
        ? 'online' as const
        : gwState === 'connecting'
          ? 'loading' as const
          : 'error' as const;

    const gwHint = !hasCreds
      ? (zhUi ? '未配置 AppID / AppSecret' : 'Missing AppID / AppSecret')
      : gwState === 'online'
        ? (this.gateway?.botUser?.username || this.resolvedAppId())
        : (this.gateway?.lastError || (zhUi ? '连接中…' : 'Connecting...'));

    const pushTokenSet = Boolean(this.resolvedPushToken());
    const pushLampState = !this.cfg.pushEnabled || !pushTokenSet
      ? 'offline' as const
      : this.pushServer?.listening
        ? 'online' as const
        : 'error' as const;

    const pushHint = !this.cfg.pushEnabled
      ? (zhUi ? '已关闭' : 'Disabled')
      : !pushTokenSet
        ? (zhUi ? '未设置 Push Token' : 'Push token unset')
        : this.pushServer?.listening
          ? `http://${this.resolvedPushHost()}:${this.pushServer.boundPort ?? this.resolvedPushPort()}/push`
          : (this.pushError || (zhUi ? '未监听' : 'Not listening'));

    const bufferStorage: StoragePart = {
      key: 'group-context-buffer',
      label: zhUi ? '群聊内存上下文缓冲' : 'Group memory context buffer',
      kind: 'memory',
      note: zhUi
        ? '仅暂存在内存中（不写入硬盘），用于群内被 @ 时附带最近对话语境。'
        : 'Ephemeral in-memory ring buffer for recent non-@ group messages; never written to disk.',
      stat: () => (zhUi
        ? `${bufStats.groups} 个群，共暂存 ${bufStats.messages} 条消息`
        : `${bufStats.groups} group(s), ${bufStats.messages} buffered message(s)`),
      clear: () => {
        const cleared = this.groupBuffer.clear();
        return zhUi ? `已清空 ${cleared} 条群内存缓冲消息。` : `Cleared ${cleared} buffered group message(s).`;
      },
    };

    const mailCfg = this.resolvedMailConfig();
    const mailReady = Boolean(mailCfg.user && mailCfg.pass && isValidEmailAddress(mailCfg.defaultTo));
    const ttsCfg = this.resolvedTtsConfig();

    return {
      label: zhUi ? 'QQ 官方机器人' : 'QQ Official Bot',
      lamps: [
        { label: zhUi ? 'QQ 网关' : 'QQ Gateway', state: gwLampState, hint: gwHint },
        { label: zhUi ? '脚本推送' : 'Push API', state: pushLampState, hint: pushHint },
        {
          label: zhUi ? 'QQ 邮箱提醒' : 'QQ Mail',
          state: mailReady ? 'online' : 'offline',
          hint: mailReady ? mailCfg.defaultTo : (zhUi ? '未配置 QQ 邮箱与授权码' : 'Not configured'),
        },
        {
          label: zhUi ? '语音合成 TTS' : 'Voice TTS',
          state: ttsCfg.ready ? 'online' : 'offline',
          hint: ttsCfg.ready
            ? `${ttsCfg.config.model} · ${shortOpenId(ttsCfg.config.voice)}`
            : (!ttsCfg.enabled
              ? (zhUi ? '已关闭' : 'Disabled')
              : (!ttsCfg.config.apiKey
                ? (zhUi ? '未配置百炼 API Key' : 'Missing DashScope API Key')
                : (zhUi ? '未配置音色 ID' : 'Missing Voice ID'))),
        },
      ],
      badges: [
        {
          label: zhUi ? '网关状态' : 'Gateway',
          value: gwHint,
          tone: gwLampState === 'online' ? 'on' : 'off',
        },
        {
          label: zhUi ? '已发现会话' : 'Chats',
          value: zhUi
            ? `群 ${this.knownGroups.size} / 私聊 ${this.knownPrivates.size}`
            : `${this.knownGroups.size} groups / ${this.knownPrivates.size} C2C`,
        },
        {
          label: zhUi ? '内存缓冲' : 'Buffer',
          value: zhUi ? `${bufStats.messages} 条` : `${bufStats.messages} msgs`,
        },
      ],
      promptDocs: [
        {
          key: 'worlds.qq.envPrompt',
          title: zhUi ? 'QQ 官方机器人环境提示词' : 'QQ Official Bot Environment Prompt',
          description: zhUi
            ? '定义 QQ 官方机器人聊天风格、OpenID 寻址规则与平台合规习惯。'
            : 'Defines chat habits, OpenID addressing, and QQ Official Bot constraints.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'qq.identity', description: zhUi ? '机器人名称与 ID。' : 'Bot username and ID.' },
            {
              name: 'qq.conversations',
              description: zhUi ? '当前已发现的群与私聊 OpenID 列表。' : 'Discovered group and C2C OpenIDs.',
              multiline: true,
            },
            { name: 'qq.policy', description: zhUi ? '当前主动/被动发言策略说明。' : 'Active proactive/passive reply policy.' },
            {
              name: 'qq.memberAliases',
              description: zhUi ? '已记住的群友/好友称呼备注。' : 'Configured or learned member nickname remarks.',
              multiline: true,
            },
            {
              name: 'qq.stickers',
              description: zhUi ? '工作区 blobs/stickers/ 下可直接发送的表情包列表。' : 'Available sticker handles under blobs/stickers/.',
              multiline: true,
            },
            {
              name: 'qq.tts',
              description: zhUi ? '当前语音合成（TTS）可用状态与语音回复偏好。' : 'Current TTS availability and voice reply preference.',
            },
          ],
        },
      ],
      config: [qqOfficialConfigGroup(language)],
      storage: [bufferStorage],
    };
  }
}

export function qqOfficialDefinition(opts: {
  language: () => Language;
}): WorldDefinition<QQOfficialConfigSection> {
  return {
    id: QQ_OFFICIAL_ID,
    label: 'QQ 官方机器人',
    defaults: () => ({ ...QQ_OFFICIAL_DEFAULTS }),
    create: (ctx) => new QQOfficialWorld(ctx.cfg, {
      timezone: ctx.timezone,
      botName: ctx.botName,
      language: opts.language,
      stickersDir: join(ctx.botDir, 'workspace', 'blobs', 'stickers'),
      persist: ctx.persist,
    }),
    describe: {
      tools: describeTools(QQ_OFFICIAL_TOOL_DECLS, {
        qq_send: {
          zh: '通过 QQ 官方机器人 API 发送一条或多条消息（文字、短句连发、群 @ 成员、纯表情包/图片、专属复刻音色语音条或引用回复）。',
          en: 'Sends one or more QQ messages via QQ Official Bot API (text, short burst, group @-mentions, sticker-only/image, cloned TTS voice bubble, or quote reply).',
        },
        qq_set_alias: {
          zh: '为指定 QQ 用户 OpenID 记录或更新称呼/外号（仅存称呼映射，不存聊天内容）。',
          en: 'Remembers or updates a nickname/alias for a QQ user OpenID.',
        },
        qq_context: {
          zh: '实时查看当前机器人身份、已知群聊/私聊 OpenID、被动回复剩余额度、群友备注、可用表情包库存与 QQ 邮箱提醒状态。',
          en: 'Reads live bot identity, discovered conversations with passive reply status, member aliases, available stickers, and QQ Mail status.',
        },
        qq_send_email: {
          zh: '通过 QQ 邮箱发送提醒邮件（跨小时/跨天闹钟到期时自动弹出手机 QQ 的「QQ 邮箱提醒」，不消耗 QQ 主动消息额度）。',
          en: 'Sends a reminder email via configured QQ Mail SMTP for unlimited cross-day alarm reminders.',
        },
        qq_read_history: {
          zh: '读取已落库的 QQ 聊天历史（私聊、被 @ 的群消息及自身回复）。',
          en: 'Reads persisted QQ chat history (C2C chats, @-mentioned group messages, and bot replies).',
        },
        qq_grep_history: {
          zh: '按关键词搜索已落库的 QQ 聊天历史。',
          en: 'Searches persisted QQ chat history by keyword.',
        },
      }),
      events: [
        {
          type: 'qq.message',
          description: {
            zh: '收到好友私聊消息，或群内 @ 机器人的消息（如开启群全量权限则自动附带内存暂存的近期上下文）。',
            en: 'Incoming C2C message or group @-mention (with ephemeral in-memory group context when available).',
          },
        },
        {
          type: 'qq.self',
          description: {
            zh: '机器人自己发出的 QQ 消息（仅记录，不唤醒）。',
            en: "The bot's own sent QQ message (recorded without waking).",
          },
        },
        {
          type: 'qq.push',
          description: {
            zh: '外部脚本通过推送接口主动发出的消息（可选记录，不唤醒）。',
            en: 'Proactive message sent via the script push HTTP API (optionally recorded without waking).',
          },
        },
      ],
    },
  };
}
