/**
 * Ephemeral in-memory ring buffer for non-@ group messages.
 *
 * Messages are NEVER persisted to disk and NEVER sent to the LLM on arrival.
 * Only when the bot is @-mentioned in that group are up to `maxMessages` recent
 * messages within `windowMinutes` consumed and attached as immediate context.
 */

export interface BufferedImageRef {
  url: string;
  isGif: boolean;
}

export interface BufferedGroupMessage {
  msgId: string;
  timestampMs: number;
  line: string;
  images: BufferedImageRef[];
}

export interface GroupBufferLimits {
  maxMessages: number;
  windowMinutes: number;
  maxImages: number;
}

export interface ConsumedGroupContext {
  lines: string[];
  /** At most `maxImages` most-recent non-GIF image URLs from the buffered context. */
  imageUrls: string[];
}

export class GroupMemoryBuffer {
  private readonly buckets = new Map<string, BufferedGroupMessage[]>();
  private readonly getLimits: () => GroupBufferLimits;

  constructor(getLimits: () => GroupBufferLimits) {
    this.getLimits = getLimits;
  }

  /** Pushes one non-@ group message into the in-memory ring buffer. */
  push(groupOpenId: string, entry: BufferedGroupMessage, nowMs = Date.now()): void {
    const { maxMessages, windowMinutes } = this.normalizedLimits();
    if (maxMessages <= 0) return;

    const cutoff = nowMs - windowMinutes * 60_000;
    const prev = this.buckets.get(groupOpenId) ?? [];
    const next = prev.filter((item) => item.timestampMs >= cutoff && item.msgId !== entry.msgId);
    next.push(entry);
    while (next.length > maxMessages) next.shift();
    this.buckets.set(groupOpenId, next);
  }

  /**
   * Consumes and clears recent in-memory context for a group upon @-mention.
   * Returned lines are in chronological order; images pick up to `maxImages` latest non-GIF URLs.
   */
  consume(groupOpenId: string, nowMs = Date.now(), excludeMsgId?: string): ConsumedGroupContext {
    const bucket = this.buckets.get(groupOpenId);
    if (!bucket || bucket.length === 0) return { lines: [], imageUrls: [] };
    this.buckets.delete(groupOpenId);

    const { maxMessages, windowMinutes, maxImages } = this.normalizedLimits();
    if (maxMessages <= 0) return { lines: [], imageUrls: [] };

    const cutoff = nowMs - windowMinutes * 60_000;
    const valid = bucket
      .filter((item) => item.timestampMs >= cutoff && (!excludeMsgId || item.msgId !== excludeMsgId))
      .slice(-maxMessages);

    if (valid.length === 0) return { lines: [], imageUrls: [] };

    const imageUrls: string[] = [];
    if (maxImages > 0) {
      for (let i = valid.length - 1; i >= 0 && imageUrls.length < maxImages; i--) {
        const imgs = valid[i]!.images;
        for (let j = imgs.length - 1; j >= 0 && imageUrls.length < maxImages; j--) {
          const img = imgs[j]!;
          if (!img.isGif && img.url) imageUrls.unshift(img.url);
        }
      }
    }

    return {
      lines: valid.map((item) => item.line),
      imageUrls,
    };
  }

  /** Prunes expired items across all groups and returns active counts. */
  stats(nowMs = Date.now()): { groups: number; messages: number } {
    const { windowMinutes } = this.normalizedLimits();
    const cutoff = nowMs - windowMinutes * 60_000;
    let groups = 0;
    let messages = 0;
    for (const [gid, bucket] of this.buckets) {
      const valid = bucket.filter((item) => item.timestampMs >= cutoff);
      if (valid.length === 0) {
        this.buckets.delete(gid);
      } else {
        if (valid.length !== bucket.length) this.buckets.set(gid, valid);
        groups++;
        messages += valid.length;
      }
    }
    return { groups, messages };
  }

  clear(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) total += bucket.length;
    this.buckets.clear();
    return total;
  }

  private normalizedLimits(): GroupBufferLimits {
    const raw = this.getLimits();
    return {
      maxMessages: Math.max(0, Math.min(200, Math.floor(raw.maxMessages))),
      windowMinutes: Math.max(1, Math.min(24 * 60, Math.floor(raw.windowMinutes))),
      maxImages: Math.max(0, Math.min(16, Math.floor(raw.maxImages))),
    };
  }
}
