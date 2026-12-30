/**
 * QQ-safe alarm / wake scheduler built on Cortico Core's persisted `CoreApi.timers` (`data/timers.json`).
 *
 * Unlike `corti-soulmate/persona/rhythm.ts`, this scheduler NEVER locks the process-global
 * `deliveryGate` (which would freeze messages for all other friends and groups). Instead it
 * provides `schedule_wake`, `list_wakes`, and `cancel_wake`, enforces a timer cap, normalizes
 * local timestamps in the deployment timezone, and inspects live QQ passive-window / QQ Mail
 * availability when an alarm fires so the bot automatically uses free QQ passive replies first
 * and falls back to QQ Mail reminders for cross-hour/cross-day reminders.
 */
import type { CoreApi, TimerEntry, ToolDef } from 'cortico/core/types.ts';
import { nowIso, SYSTEM_TIMEZONE } from 'cortico/core/util.ts';
import { formatOfficialConv, parseOfficialConv } from './qq-official/types.ts';

export const MAX_ACTIVE_ALARMS = 30;
const MIN_DELAY_MS = 10_000;
const PAST_GRACE_MS = 60_000;
const NAIVE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

export interface AlarmPayload {
  note: string;
  setAt: string;
  target?: string;
  senderOpenId?: string;
  subject?: string;
}

export interface AlarmDeliveryHint {
  /** Whether the target QQ conversation currently has an active passive reply window. */
  passiveAvailable: boolean;
  /** Remaining passive minutes (when available). */
  passiveMinutesLeft?: number;
  /** Remaining passive slots (when available). */
  passiveSlotsLeft?: number;
  /** Whether QQ Mail reminder delivery is configured for this target/owner. */
  emailConfigured: boolean;
  /** Whether AI proactive QQ sending is explicitly enabled. */
  aiProactive: boolean;
}

export interface AlarmManagerOptions {
  timezone?: () => string;
  now?: () => number;
  describeDelivery?: (target?: string, senderOpenId?: string) => AlarmDeliveryHint | null;
}

/** Formats an epoch ms timestamp in the deployment timezone as `YYYY-MM-DD HH:MM (周X)`. */
export function formatAlarmLocalTime(timezone: string, ms: number): string {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '??';
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, weekday: 'short' }).format(d);
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} (${weekday})`;
}

/** Computes timezone offset in minutes (UTC -> local) for a given instant and IANA timezone. */
function timezoneOffsetMinutes(timezone: string, utcMs: number): number {
  const d = new Date(utcMs);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const num = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(num('year'), num('month') - 1, num('day'), num('hour'), num('minute'), num('second'));
  return Math.round((asUtc - utcMs) / 60_000);
}

/**
 * Parses an ISO-8601 timestamp string.
 * If the string omits a timezone offset (e.g. `2026-12-31T16:00:00` or `2026-12-31 16:00`),
 * interprets it in `timezone` instead of falling back to UTC.
 */
export function parseAlarmTime(raw: string, timezone: string): { ok: true; iso: string; ms: number } | { ok: false; error: string } {
  const cleaned = raw.trim();
  if (!cleaned) return { ok: false, error: '时间不能为空' };

  const naive = NAIVE_ISO_RE.exec(cleaned);
  if (naive) {
    const [, y, mo, d, h, mi, s] = naive;
    const guessUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
    if (!Number.isFinite(guessUtc)) return { ok: false, error: `无法解析时间 "${cleaned}"` };
    // Two-pass offset lookup handles DST boundaries cleanly.
    const off1 = timezoneOffsetMinutes(timezone, guessUtc);
    const ms1 = guessUtc - off1 * 60_000;
    const off2 = timezoneOffsetMinutes(timezone, ms1);
    const ms = guessUtc - off2 * 60_000;
    return { ok: true, iso: nowIso(timezone, new Date(ms)), ms };
  }

  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `无法解析时间 "${cleaned}"，请使用带时区的 ISO 格式，例如 2026-12-31T16:00:00+08:00` };
  }
  return { ok: true, iso: nowIso(timezone, new Date(ms)), ms };
}

export const SCHEDULE_WAKE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'schedule_wake',
  description:
    'Set a persisted alarm / reminder so you wake up at a specified time (survives restarts). Use this when a friend asks you to remind them later (e.g., "remind me in 30 min" or "remind me at 16:00 tomorrow about my lab"). When it fires, you will automatically be told whether to reply directly in QQ (within 58-min passive window) or send a QQ Mail reminder.',
  tags: ['write'],
  parameters: {
    type: 'object',
    properties: {
      note: {
        type: 'string',
        description: 'What to remind or follow up on when the alarm fires (concise Chinese note).',
      },
      at: {
        type: 'string',
        description: 'Target local time in ISO-8601 format, e.g. "2026-12-31T16:00:00+08:00". Mutually exclusive with after_minutes.',
      },
      after_minutes: {
        type: 'number',
        description: 'Alternative to "at": wake up after this many minutes (positive number). Mutually exclusive with at.',
      },
      target: {
        type: 'string',
        description: 'Optional QQ conversation to remind: "private:<user_openid>" or "group:<group_openid>".',
      },
      sender_openid: {
        type: 'string',
        description: 'Optional OpenID of the person who asked for the reminder (used to match per-friend QQ Mail if configured).',
      },
      subject: {
        type: 'string',
        description: 'Optional short email title (<= 30 chars) if QQ Mail fallback is needed, e.g. "四点有实验别忘啦".',
      },
    },
    required: ['note'],
  },
};

export const LIST_WAKES_DECL: Omit<ToolDef, 'handler'> = {
  name: 'list_wakes',
  description: 'List all pending scheduled alarms/reminders with their IDs, trigger times, and notes.',
  tags: ['read', 'snapshot'],
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export const CANCEL_WAKE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'cancel_wake',
  description: 'Cancel a pending scheduled alarm/reminder by its ID (from list_wakes or schedule_wake).',
  tags: ['write'],
  parameters: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'The alarm ID to cancel (e.g. "wake_abc123").',
      },
    },
    required: ['id'],
  },
};

export const ALARM_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  SCHEDULE_WAKE_DECL,
  LIST_WAKES_DECL,
  CANCEL_WAKE_DECL,
];

export class AlarmManager {
  private readonly getTimezone: () => string;
  private readonly now: () => number;
  private readonly describeDelivery?: (target?: string, senderOpenId?: string) => AlarmDeliveryHint | null;

  constructor(
    private readonly core: CoreApi,
    opts: AlarmManagerOptions = {},
  ) {
    this.getTimezone = opts.timezone ?? (() => SYSTEM_TIMEZONE);
    this.now = opts.now ?? Date.now;
    this.describeDelivery = opts.describeDelivery;
    core.timers.onDue((entry) => this.onDue(entry));
  }

  tools(): ToolDef[] {
    return [
      { ...SCHEDULE_WAKE_DECL, handler: async (args) => this.schedule(args) },
      { ...LIST_WAKES_DECL, handler: async () => this.list() },
      { ...CANCEL_WAKE_DECL, handler: async (args) => this.cancel(args) },
    ];
  }

  schedule(args: Record<string, unknown>): string {
    const tz = this.getTimezone();
    const note = typeof args.note === 'string' ? args.note.trim() : '';
    if (!note) return '[bad input] note 不能为空，请写清到点要提醒什么。';

    if (this.core.timers.list().length >= MAX_ACTIVE_ALARMS) {
      return `[alarm limit] 当前待触发闹钟已达上限（${MAX_ACTIVE_ALARMS} 个），请先用 list_wakes / cancel_wake 清理旧闹钟。`;
    }

    const rawAt = typeof args.at === 'string' ? args.at.trim() : '';
    const hasAfter = args.after_minutes !== undefined && args.after_minutes !== null && String(args.after_minutes).trim() !== '';
    const afterMinutes = Number(args.after_minutes);
    if (rawAt && hasAfter) {
      return '[bad input] at 和 after_minutes 只能传其中一个，不要同时传。';
    }

    const nowMs = this.now();
    let targetIso: string;
    let targetMs: number;

    if (rawAt) {
      const parsed = parseAlarmTime(rawAt, tz);
      if (!parsed.ok) return `[bad input] ${parsed.error}`;
      if (parsed.ms < nowMs - PAST_GRACE_MS) {
        return `[bad input] 设定的时间 ${formatAlarmLocalTime(tz, parsed.ms)} 已经过去了（当前时间 ${formatAlarmLocalTime(tz, nowMs)}）。`;
      }
      targetMs = Math.max(nowMs + MIN_DELAY_MS, parsed.ms);
      targetIso = nowIso(tz, new Date(targetMs));
    } else if (hasAfter) {
      if (!Number.isFinite(afterMinutes) || afterMinutes <= 0) {
        return '[bad input] after_minutes 必须是大于 0 的数字。';
      }
      const delayMs = Math.max(MIN_DELAY_MS, Math.round(afterMinutes * 60_000));
      targetMs = nowMs + delayMs;
      targetIso = nowIso(tz, new Date(targetMs));
    } else {
      return '[bad input] 请提供 at（具体时间）或 after_minutes（多少分钟后）。';
    }

    let target: string | undefined;
    if (typeof args.target === 'string' && args.target.trim()) {
      const conv = parseOfficialConv(args.target.trim());
      if (!conv) {
        return `[bad input] 无效的 target "${args.target}"，请使用 "private:<user_openid>" 或 "group:<group_openid>"`;
      }
      target = formatOfficialConv(conv);
    }

    const senderOpenId = typeof args.sender_openid === 'string' && args.sender_openid.trim()
      ? args.sender_openid.trim()
      : (target?.startsWith('private:') ? target.slice('private:'.length) : undefined);

    const subject = typeof args.subject === 'string' && args.subject.trim()
      ? args.subject.trim().slice(0, 40)
      : undefined;

    const payload: AlarmPayload = {
      note: note.slice(0, 240),
      setAt: formatAlarmLocalTime(tz, nowMs),
      ...(target ? { target } : {}),
      ...(senderOpenId ? { senderOpenId } : {}),
      ...(subject ? { subject } : {}),
    };

    const res = this.core.timers.set(targetIso, payload as unknown as Record<string, unknown>);
    if (!res.ok) return `[bad input] ${res.error}`;

    const humanTime = formatAlarmLocalTime(tz, targetMs);
    const delayMin = Math.round((targetMs - nowMs) / 60_000);
    const hint = this.describeDelivery?.(target, senderOpenId);
    let deliveryNote = '';
    if (delayMin > 55 && hint && !hint.emailConfigured && !hint.aiProactive) {
      deliveryNote = '（注意：超过 58 分钟被动窗口且当前未配置 QQ 邮箱提醒，届时如果没在 58 分钟内聊过天可能无法送达，可提醒对方配置 QQ 邮箱提醒）';
    } else if (delayMin > 55 && hint?.emailConfigured) {
      deliveryNote = '（到点时如 58 分钟内聊过天会直接 QQ 回复，否则自动通过 QQ 邮箱提醒送达）';
    }
    return `[alarm set] 已设好闹钟 ${res.id}：${humanTime} · ${payload.note}${deliveryNote}`;
  }

  list(): string {
    const tz = this.getTimezone();
    const items = [...this.core.timers.list()].sort((a, b) => Date.parse(a.atIso) - Date.parse(b.atIso));
    if (items.length === 0) return '当前没有待触发的闹钟。';
    const lines = items.map((entry) => {
      const p = entry.payload as Partial<AlarmPayload>;
      const ms = Date.parse(entry.atIso);
      const when = Number.isFinite(ms) ? formatAlarmLocalTime(tz, ms) : entry.atIso;
      const targetPart = p.target ? ` -> ${p.target}` : '';
      return `- ${entry.id} | ${when}${targetPart} | ${p.note ?? '(无备注)'}`;
    });
    return `当前共有 ${items.length} 个待触发闹钟：\n${lines.join('\n')}`;
  }

  cancel(args: Record<string, unknown>): string {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return '[bad input] 请提供要取消的闹钟 id（可用 list_wakes 查看）。';
    const removed = this.core.timers.cancel(id);
    return removed ? `[alarm cancelled] 已取消闹钟 ${id}。` : `[not found] 未找到闹钟 ${id}（可能已触发或不存在）。`;
  }

  private onDue(entry: TimerEntry): void {
    const tz = this.getTimezone();
    const p = (entry.payload ?? {}) as Partial<AlarmPayload>;
    const nowText = formatAlarmLocalTime(tz, this.now());
    const note = p.note || '(无备注)';
    const target = p.target;
    const senderOpenId = p.senderOpenId;
    const hint = this.describeDelivery?.(target, senderOpenId);

    const lines: string[] = [
      `[system] 闹钟到点了（现在是 ${nowText}，设于 ${p.setAt ?? '之前'}）：${note}`,
    ];
    if (target) lines.push(`目标会话：${target}${senderOpenId ? `（对象 OpenID: ${senderOpenId}）` : ''}`);
    if (p.subject) lines.push(`建议邮件标题：${p.subject}`);

    if (hint?.passiveAvailable) {
      lines.push(
        `送达方式：目标会话当前 QQ 被动回复窗口有效（约剩 ${hint.passiveMinutesLeft ?? '?'} 分钟，余 ${hint.passiveSlotsLeft ?? '?'} 次），请直接用 qq_send 在 QQ 里自然提醒对方（0 消耗主动额度）！`,
      );
    } else if (hint?.emailConfigured) {
      lines.push(
        '送达方式：目标会话的 58 分钟 QQ 被动回复窗口已过。请直接调用 qq_send_email 发送一封简短口语的 QQ 邮箱提醒（会直接弹在对方手机 QQ 的「QQ 邮箱提醒」里，不限量、不扣 QQ 主动额度）；写一两句自然朋友口吻即可，发送完成后调用 end_turn。',
      );
    } else if (hint?.aiProactive) {
      lines.push(
        '送达方式：目标会话已超被动回复窗口，且未配置 QQ 邮箱；当前允许 AI 主动发送，可调用 qq_send 只发 1 条精简提醒（注意节省 QQ 主动额度）。',
      );
    } else {
      lines.push(
        '送达方式：目标会话已超 58 分钟被动回复窗口，且未配置 QQ 邮箱提醒、也未开启 AI 主动发送；当前无法主动触达对方，请在心里记下等对方下次冒泡时顺口提一句，或直接调用 end_turn。',
      );
    }

    this.core.injectInternal(lines.join('\n'), 'wake.due');
    this.core.log.info('闹钟到期唤醒', {
      id: entry.id,
      target,
      passiveAvailable: hint?.passiveAvailable ?? false,
      emailConfigured: hint?.emailConfigured ?? false,
    });
  }
}
