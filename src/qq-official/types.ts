/**
 * QQ Open Platform Bot API v2 types and conversation address helpers.
 */
import type { EventEnvelope } from 'cortico/core/types.ts';

/** Conversation address using QQ Open Platform OpenIDs (`group_openid` / `user_openid`). */
export interface OfficialConv {
  kind: 'group' | 'private';
  id: string;
}

const CONV_ADDRESS_RE = /^(group|private):([A-Za-z0-9_-]{4,128})$/i;

export function parseOfficialConv(raw: unknown): OfficialConv | null {
  if (typeof raw !== 'string') return null;
  const match = CONV_ADDRESS_RE.exec(raw.trim());
  if (!match) return null;
  return {
    kind: match[1]!.toLowerCase() as OfficialConv['kind'],
    id: match[2]!,
  };
}

export function formatOfficialConv(conv: OfficialConv): string {
  return `${conv.kind}:${conv.id}`;
}

export function sameOfficialConv(left: OfficialConv, right: OfficialConv): boolean {
  return left.kind === right.kind && left.id === right.id;
}

export function eventInOfficialConv(event: EventEnvelope, conv: OfficialConv): boolean {
  const value = event.meta?.conv as Partial<OfficialConv> | undefined;
  return value?.kind === conv.kind && typeof value.id === 'string' && value.id === conv.id;
}

/** Gateway intents bitmask. `1 << 25` subscribes to QQ group & C2C events. */
export const INTENT_GROUP_AND_C2C = 1 << 25;

export const GATEWAY_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string;
  id?: string;
}

export interface ReadyEventData {
  version?: number;
  session_id: string;
  user: {
    id: string;
    username: string;
    bot?: boolean;
  };
  shard?: [number, number];
}

export interface MessageScene {
  source?: string;
  ext?: string[];
}

export interface MessageAttachment {
  url?: string;
  filename?: string;
  width?: number;
  height?: number;
  size?: number;
  content_type?: string;
  voice_wav_url?: string;
  asr_refer_text?: string;
}

export interface ArkData {
  prompt?: string;
  ark_type?: string;
  ark_name?: string;
  fields?: Record<string, unknown>;
}

export interface MsgElement {
  msg_idx?: string;
  message_type?: number;
  content?: string;
  attachments?: MessageAttachment[];
  ark_data?: ArkData;
  msg_elements?: MsgElement[];
}

export interface GroupNudgeUser {
  id?: string;
  username?: string;
  member_openid?: string;
  member_nickname?: string;
  union_openid?: string;
  bot?: boolean;
  is_you?: boolean;
}

export interface NudgeInfo {
  from?: GroupNudgeUser;
  to?: GroupNudgeUser;
  action?: string;
}

export interface GroupMentionUser {
  id?: string;
  username?: string;
  bot?: boolean;
  member_openid?: string;
  member_role?: string;
  is_you?: boolean;
  scope?: 'all' | 'single' | string;
  member_nickname?: string;
}

export interface C2CAuthor {
  id?: string;
  user_openid?: string;
  union_openid?: string;
  username?: string;
  avatar?: string;
  bot?: boolean;
}

export interface GroupAuthor {
  id?: string;
  member_openid?: string;
  union_openid?: string;
  username?: string;
  member_nickname?: string;
  member_role?: string;
  avatar?: string;
  bot?: boolean;
}

export interface C2CMessageEvent {
  id: string;
  author: C2CAuthor;
  content?: string;
  timestamp?: string;
  message_type?: number;
  message_scene?: MessageScene;
  attachments?: MessageAttachment[];
  ark_data?: ArkData;
  msg_elements?: MsgElement[];
}

export interface GroupMessageEvent {
  id: string;
  author: GroupAuthor;
  content?: string;
  group_openid: string;
  union_group_openid?: string;
  timestamp?: string;
  message_type?: number;
  message_scene?: MessageScene;
  attachments?: MessageAttachment[];
  mentions?: GroupMentionUser[];
  ark_data?: ArkData;
  msg_elements?: MsgElement[];
  nudge?: NudgeInfo;
}

export interface GroupLifecycleEvent {
  group_openid: string;
  op_member_openid?: string;
  timestamp?: number | string;
}

export interface FriendLifecycleEvent {
  openid: string;
  timestamp?: number | string;
}

export interface GroupMemberEvent {
  group_openid: string;
  member_openid?: string;
  user_openid?: string;
  username?: string;
  member_nickname?: string;
  timestamp?: number | string;
}

export interface OfficialGroupInfo {
  group_openid?: string;
  group_name?: string;
  member_count?: number;
  owner_openid?: string;
}

export interface OfficialUserInfo {
  username?: string;
  avatar?: string;
  allow_proactive_msg?: boolean;
}

export interface SendMessagePayload {
  msg_type: 0 | 2 | 7;
  content?: string;
  markdown?: { content: string };
  media?: { file_info: string };
  msg_id?: string;
  event_id?: string;
  msg_seq?: number;
  message_reference?: { message_id: string };
}

export interface SendMessageResponse {
  id?: string;
  timestamp?: string;
  ext_info?: {
    ref_idx?: string;
  };
}

export interface MediaUploadResponse {
  file_uuid?: string;
  file_info?: string;
  ttl?: number;
  id?: string;
  raw_url?: string;
}

export interface UploadPrepareResponse {
  upload_id: string;
  block_size: string | number;
  parts: Array<{
    index: number;
    presigned_url: string;
    block_size: string | number;
  }>;
  upload_config?: {
    concurrency?: number;
    retry_timeout?: number;
    retry_delay?: number;
  };
}

export interface OfficialDispatchEvent {
  t: string;
  id?: string;
  s?: number;
  d: unknown;
}

/** Extracts a `key=value` item from `message_scene.ext`. */
export function readSceneExt(scene: MessageScene | undefined, key: string): string | undefined {
  if (!Array.isArray(scene?.ext)) return undefined;
  const prefix = `${key}=`;
  for (const item of scene.ext) {
    if (typeof item === 'string' && item.startsWith(prefix)) {
      const value = item.slice(prefix.length).trim();
      if (value) return value;
    }
  }
  return undefined;
}
