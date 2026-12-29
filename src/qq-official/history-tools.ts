/**
 * History read and keyword grep tools over persisted QQ Official Bot events
 * (private chats, @-mentioned group messages, and the bot's own replies).
 */
import type {
  EventEnvelope,
  EventGrepQuery,
  EventRangeQuery,
  EventStoreReader,
  ToolDef,
  WorldHost,
} from 'cortico/core/types.ts';
import { nowIso, parseTimeIn, renderEventLines } from 'cortico/core/util.ts';
import {
  eventInOfficialConv,
  parseOfficialConv,
  type OfficialConv,
} from './types.ts';

export interface OfficialHistoryToolDeps {
  source: string;
  host: () => WorldHost | undefined;
  messageTs: (messageKey: string) => string | undefined;
  timezone: string;
}

const NOT_STARTED = '[tool failed] QQ module not started';
const TARGET_FORMAT = '"group:<group_openid>" or "private:<user_openid>"';

function timeArg(raw: unknown, name: string, timezone: string): string | { error: string } | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = parseTimeIn(timezone, raw);
  return Number.isNaN(ms) ? { error: `${name} "${raw}" is not an ISO 8601 time` } : nowIso(timezone, new Date(ms));
}

function applyTimeRange(
  query: EventRangeQuery | EventGrepQuery,
  args: Record<string, unknown>,
  timezone: string,
): string | null {
  for (const [name, key] of [['from_time', 'fromTs'], ['to_time', 'toTs']] as const) {
    const time = timeArg(args[name], name, timezone);
    if (typeof time === 'object') return time.error;
    if (time !== undefined) query[key] = time;
  }
  return null;
}

const laterOf = (a: string | undefined, b: string): string => (a !== undefined && Date.parse(a) > Date.parse(b) ? a : b);
const earlierOf = (a: string | undefined, b: string): string => (a !== undefined && Date.parse(a) < Date.parse(b) ? a : b);

function parseConversationFilter(raw: unknown): OfficialConv | { error: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const conv = parseOfficialConv(raw);
  return conv ?? {
    error: `"${raw.trim()}" is not a valid conversation; use ${TARGET_FORMAT}`,
  };
}

export function readLatestOfficial(
  store: EventStoreReader,
  query: EventRangeQuery,
  conv: OfficialConv | null,
  limit: number,
): EventEnvelope[] {
  if (!conv) return store.range({ ...query, limit });
  const picked: EventEnvelope[] = [];
  let toCursor = query.toCursor ?? store.latestCursor();
  while (picked.length < limit) {
    const page = store.range({ ...query, toCursor, limit });
    for (let i = page.length - 1; i >= 0 && picked.length < limit; i--) {
      if (eventInOfficialConv(page[i]!, conv)) picked.push(page[i]!);
    }
    if (page.length < limit) break;
    toCursor = page[0]!.cursor - 1;
  }
  return picked.reverse();
}

function readAroundOfficial(
  store: EventStoreReader,
  query: EventRangeQuery,
  args: Record<string, unknown>,
  aroundTime: string | undefined,
  conv: OfficialConv | null,
  messageTs: OfficialHistoryToolDeps['messageTs'],
): EventEnvelope[] {
  const inConv = (event: EventEnvelope): boolean => !conv || eventInOfficialConv(event, conv);
  let center: EventEnvelope | undefined;
  if (args.around !== undefined && args.around !== null && String(args.around) !== '') {
    const key = String(args.around).trim().replace(/^#/, '');
    const ts = messageTs(key);
    if (ts === undefined) return [];
    center = store
      .range({ ...query, fromTs: laterOf(query.fromTs, ts), toTs: earlierOf(query.toTs, ts) })
      .find((event) => (
        (String(event.meta?.short_id ?? '') === key || String(event.meta?.message_id ?? '') === key)
        && inConv(event)
      ));
  } else if (aroundTime !== undefined) {
    center = store
      .range({ ...query, fromTs: laterOf(query.fromTs, aroundTime) })
      .find(inConv);
    center ??= readLatestOfficial(store, query, conv, 1)[0];
  }
  if (!center) return [];
  const before = args.before !== undefined ? Math.max(0, Number(args.before)) : 20;
  const after = args.after !== undefined ? Math.max(0, Number(args.after)) : 20;
  return [
    ...readLatestOfficial(store, { ...query, toCursor: center.cursor - 1 }, conv, before),
    center,
    ...store.range({ ...query, fromCursor: center.cursor + 1 }).filter(inConv).slice(0, after),
  ];
}

const READ_HISTORY_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_read_history',
  description:
    'Read recorded QQ history: the neighborhood of one message (around / around_time), or a time range. Optional conversation and sender filters.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      around: {
        type: 'string',
        description: 'A message number (`#<n>`) at the start of a message line. Reads messages around it.',
      },
      around_time: {
        type: 'string',
        description: 'ISO 8601 time: reads around the first message at or after it.',
      },
      before: { type: 'number', description: 'With around/around_time: how many earlier messages (default 20).' },
      after: { type: 'number', description: 'With around/around_time: how many later messages (default 20).' },
      from_time: { type: 'string', description: 'Start time, ISO 8601.' },
      to_time: { type: 'string', description: 'End time, ISO 8601.' },
      sender: { type: 'string', description: 'Filter by sender OpenID.' },
      conversation: {
        type: 'string',
        description: `Filter by conversation: ${TARGET_FORMAT}.`,
      },
      limit: { type: 'number', description: 'Max results, default 50.' },
    },
    required: [],
  },
};

const GREP_HISTORY_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq_grep_history',
  description:
    'Keyword search over recorded QQ history; each hit includes 3 messages of context on each side. Optional conversation and sender filters.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: 'Keyword (plain substring match).' },
      sender: { type: 'string', description: 'Filter by sender OpenID.' },
      conversation: {
        type: 'string',
        description: `Filter by conversation: ${TARGET_FORMAT}.`,
      },
      from_time: { type: 'string', description: 'Start time, ISO 8601.' },
      to_time: { type: 'string', description: 'End time, ISO 8601.' },
      limit: { type: 'number', description: 'Max hit groups, default 5.' },
    },
    required: ['keyword'],
  },
};

export const OFFICIAL_HISTORY_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  READ_HISTORY_DECL,
  GREP_HISTORY_DECL,
];

export function createOfficialHistoryTools(deps: OfficialHistoryToolDeps): ToolDef[] {
  const readTool: ToolDef = {
    ...READ_HISTORY_DECL,
    handler: async (args) => {
      const host = deps.host();
      if (!host) return NOT_STARTED;
      const filter = parseConversationFilter(args.conversation);
      if (filter && 'error' in filter) return `[bad input] ${filter.error}`;
      const conv = filter || null;
      const limit = args.limit !== undefined ? Math.max(1, Number(args.limit) || 50) : 50;

      const aroundTime = timeArg(args.around_time, 'around_time', deps.timezone);
      if (typeof aroundTime === 'object') return `[bad input] ${aroundTime.error}`;
      const hasAround = (args.around !== undefined && args.around !== null && String(args.around) !== '')
        || aroundTime !== undefined;
      const query: EventRangeQuery = { source: deps.source, origin: 'external' };
      const rangeError = applyTimeRange(query, args, deps.timezone);
      if (rangeError) return `[bad input] ${rangeError}`;
      if (typeof args.sender === 'string' && args.sender.trim()) query.senderKey = args.sender.trim();
      const events = hasAround
        ? readAroundOfficial(host.store, query, args, aroundTime, conv, deps.messageTs)
        : readLatestOfficial(host.store, query, conv, limit);
      return events.length ? renderEventLines(events) : '(no matching messages)';
    },
  };

  const grepTool: ToolDef = {
    ...GREP_HISTORY_DECL,
    handler: async (args) => {
      const host = deps.host();
      if (!host) return NOT_STARTED;
      const keyword = typeof args.keyword === 'string' ? args.keyword : '';
      if (!keyword) return '[bad input] keyword must not be empty';
      const filter = parseConversationFilter(args.conversation);
      if (filter && 'error' in filter) return `[bad input] ${filter.error}`;
      const conv = filter || null;
      const limit = args.limit !== undefined ? Math.max(1, Number(args.limit) || 5) : 5;

      const query: EventGrepQuery = {
        keyword,
        context: 3,
        source: deps.source,
        origin: 'external',
        limit: conv ? undefined : limit,
      };
      if (typeof args.sender === 'string' && args.sender.trim()) query.senderKey = args.sender.trim();
      const rangeError = applyTimeRange(query, args, deps.timezone);
      if (rangeError) return `[bad input] ${rangeError}`;

      let hits = host.store.grep(query);
      if (conv) {
        hits = hits.filter((hit) => {
          const event = hit.events.find((item) => item.cursor === hit.hitCursor);
          return !!event && eventInOfficialConv(event, conv);
        });
        if (hits.length > limit) hits = hits.slice(0, limit);
      }
      hits = hits.map((hit) => ({
        ...hit,
        events: hit.events.filter(
          (event) =>
            event.source === deps.source
            && event.origin === 'external'
            && (!conv || eventInOfficialConv(event, conv)),
        ),
      }));

      return hits.length
        ? hits.map((hit) => renderEventLines(hit.events)).join('\n---\n')
        : `(no messages containing "${keyword}")`;
    },
  };

  return [readTool, grepTool];
}
