import { describe, expect, it } from 'vitest';
import { GroupMemoryBuffer } from '../src/qq-official/group-buffer.ts';
import {
  buildPlainFallbackTextPayload,
  buildTextPayload,
  detectBlockedUrls,
  extractSpokenGroupText,
  formatMemberAliases,
  matchesAnyAlias,
  parseAliasList,
  parseMemberAliases,
  renderC2CMessage,
  renderGroupMessage,
} from '../src/qq-official/normalize.ts';
import { replaceQQFaces } from '../src/qq-official/qface-map.ts';

describe('GroupMemoryBuffer', () => {
  it('keeps configurable larger context window, drops expired items, and selects latest non-GIF images', () => {
    let limits = { maxMessages: 25, windowMinutes: 30, maxImages: 2 };
    const buffer = new GroupMemoryBuffer(() => limits);
    const baseMs = Date.parse('2026-12-29T10:00:00+08:00');

    // Old message outside 30-min window
    buffer.push('G1', { msgId: 'old', timestampMs: baseMs - 40 * 60_000, line: 'old msg', images: [] }, baseMs);

    // Push 30 fresh messages (> cap of 25)
    for (let i = 1; i <= 30; i++) {
      buffer.push(
        'G1',
        {
          msgId: `m-${i}`,
          timestampMs: baseMs + i * 1000,
          line: `msg ${i}`,
          images: i === 28
            ? [{ url: 'https://img/28.png', isGif: false }]
            : i === 29
              ? [{ url: 'https://img/29.gif', isGif: true }]
              : i === 30
                ? [{ url: 'https://img/30.jpg', isGif: false }]
                : [],
        },
        baseMs + i * 1000,
      );
    }

    expect(buffer.stats(baseMs + 31_000)).toEqual({ groups: 1, messages: 25 });

    // Consume excluding m-30 (simulating @ message overlap)
    const consumed = buffer.consume('G1', baseMs + 31_000, 'm-30');
    expect(consumed.lines).toHaveLength(24);
    expect(consumed.lines[0]).toBe('msg 6');
    expect(consumed.lines.at(-1)).toBe('msg 29');
    expect(consumed.imageUrls).toEqual(['https://img/28.png']);

    // Buffer cleared after consumption
    expect(buffer.stats(baseMs + 31_000)).toEqual({ groups: 0, messages: 0 });

    // Increasing limit dynamically works
    limits = { maxMessages: 40, windowMinutes: 60, maxImages: 3 };
    for (let i = 1; i <= 35; i++) {
      buffer.push('G1', { msgId: `x-${i}`, timestampMs: baseMs + i * 1000, line: `x ${i}`, images: [] }, baseMs + i * 1000);
    }
    expect(buffer.consume('G1', baseMs + 40_000).lines).toHaveLength(35);
  });
});

describe('normalize (QQ Official API v2)', () => {
  it('renders C2C messages with quote elements, voice ASR transcript, and images', () => {
    const rendered = renderC2CMessage(
      {
        id: 'ROBOT1.0_c1',
        author: { user_openid: 'USER_OPENID_1', username: '阿明' },
        content: '刚那条语音听到了吗',
        message_type: 103,
        timestamp: '2026-12-29T10:15:00+08:00',
        msg_elements: [
          { msg_idx: 'REFIDX_1', message_type: 103, content: '上次说好周末去吃火锅' },
        ],
        attachments: [
          { content_type: 'voice', asr_refer_text: '晚上七点老地方见' },
          { content_type: 'image/png', url: 'https://cdn.qq.com/a.png', filename: 'a.png' },
        ],
      },
      { timezone: 'Asia/Shanghai', convLabel: '私聊', shortId: 7, canUseImages: true },
    );

    expect(rendered.text).toContain('#7 [私聊 10:15] 阿明(USER_OPENID_1):');
    expect(rendered.text).toContain('[引用内容: 上次说好周末去吃火锅]');
    expect(rendered.text).toContain('[语音转写: 晚上七点老地方见]');
    expect(rendered.images).toEqual([{ url: 'https://cdn.qq.com/a.png', isGif: false }]);
  });

  it('renders group messages with mention replacement, nudge, and markdown @ formatting', () => {
    const rendered = renderGroupMessage(
      {
        id: 'ROBOT1.0_g1',
        group_openid: 'GRP_1',
        author: { member_openid: 'MEM_A', member_nickname: '小红' },
        content: '<@MEM_B> 帮我问问机器人',
        timestamp: '2026-12-29T11:00:00+08:00',
        mentions: [
          { member_openid: 'MEM_B', member_nickname: '小刚', is_you: false },
          { member_openid: 'BOT_OID', username: 'Coo', is_you: true },
        ],
      },
      false,
      { timezone: 'Asia/Shanghai', convLabel: '群「摸鱼群」', shortId: 9, selfName: 'Coo', canUseImages: true },
    );

    expect(rendered.mentionedSelf).toBe(true);
    expect(rendered.text).toContain('@小刚(MEM_B)');

    const plainPayload = buildTextPayload({ kind: 'group', text: '收到啦 😅', msgId: 'M1', msgSeq: 1 });
    expect(plainPayload).toEqual({ msg_type: 0, content: '收到啦 😅', msg_id: 'M1', msg_seq: 1 });

    const atPayload = buildTextPayload({
      kind: 'group',
      text: '叫我干嘛',
      at: ['MEM_A'],
      msgId: 'M1',
      msgSeq: 2,
      refIdx: 'REFIDX_9',
    });
    expect(atPayload).toEqual({
      msg_type: 2,
      markdown: { content: '<qqbot-at-user id="MEM_A" /> 叫我干嘛' },
      msg_id: 'M1',
      msg_seq: 2,
      message_reference: { message_id: 'REFIDX_9' },
    });
  });

  it('parses/formats member aliases, prefers alias over platform nickname, and matches bot aliases safely', () => {
    const map = parseMemberAliases('# comment\nMEM_001=老王\nMEM_002: 阿杰；MEM_003：大锤');
    expect(map.get('MEM_001')).toBe('老王');
    expect(map.get('MEM_002')).toBe('阿杰');
    expect(map.get('MEM_003')).toBe('大锤');
    expect(formatMemberAliases(map)).toBe('MEM_001=老王\nMEM_002=阿杰\nMEM_003=大锤');

    const rendered = renderGroupMessage(
      {
        id: 'ROBOT1.0_g2',
        group_openid: 'GRP_1',
        author: { member_openid: 'MEM_001', member_nickname: '原始昵称' },
        content: '你好',
        timestamp: '2026-12-29T11:05:00+08:00',
      },
      false,
      {
        timezone: 'Asia/Shanghai',
        convLabel: '群「测试」',
        aliasOf: (id) => map.get(id),
        canUseImages: false,
      },
    );
    expect(rendered.senderName).toBe('老王');
    expect(rendered.text).toContain('老王(MEM_001): 你好');

    const aliases = parseAliasList('Coo, 狗子，小酷\nCoo\na');
    expect(aliases).toEqual(['Coo', '狗子', '小酷']);

    // Pure ASCII alias must not falsely trigger on substrings like "cool" or "cookie"
    expect(matchesAnyAlias('this is so cool!', aliases)).toBe(false);
    expect(matchesAnyAlias('吃个 cookie', aliases)).toBe(false);
    // Mixed Chinese + ASCII or standalone ASCII should match
    expect(matchesAnyAlias('Coo你在吗', aliases)).toBe(true);
    expect(matchesAnyAlias('hey coo!', aliases)).toBe(true);
    expect(matchesAnyAlias('狗子出来挨打', aliases)).toBe(true);

    // Raw <@openid> tags containing "coo" must be stripped before matching spoken text
    const spoken = extractSpokenGroupText({
      id: 'G_M1',
      group_openid: 'GRP_1',
      author: { member_openid: 'U1' },
      content: '<@MEM_COO_999> 晚上吃火锅吗',
    });
    expect(spoken).toBe('晚上吃火锅吗');
    expect(matchesAnyAlias(spoken, aliases)).toBe(false);
  });

  it('decodes QQ native qface tags, warns non-vision models on images, preserves ark_data with content, and builds plain fallback + URL detection', () => {
    const superExt = Buffer.from(JSON.stringify({ text: '/爆笑' }), 'utf8').toString('base64');
    expect(replaceQQFaces('哈哈<faceType=1,faceId="264",ext="e30="> <faceType=4,faceId="",ext="' + superExt + '">')).toBe(
      '哈哈[表情:捂脸] [超级表情:爆笑]',
    );

    // Non-vision model receives explicit warning not to guess image content
    const c2cNoVision = renderC2CMessage(
      {
        id: 'C_NV',
        author: { user_openid: 'U1', username: '阿明' },
        content: '你看这个 <faceType=1,faceId="179",ext="">',
        timestamp: '2026-12-30T10:00:00+08:00',
        ark_data: {
          ark_name: '分享卡片',
          prompt: '[分享] 好文章',
          fields: { title: '好文章', jump_url: 'https://example.com/post', preview: 'https://example.com/p.png' },
        },
        attachments: [
          { content_type: 'image/png', url: 'https://cdn.qq.com/x.png' },
          { content_type: 'image/gif', url: 'https://cdn.qq.com/y.gif' },
        ],
      },
      { timezone: 'Asia/Shanghai', convLabel: '私聊', canUseImages: false },
    );
    expect(c2cNoVision.text).toContain('[表情:doge]');
    expect(c2cNoVision.text).toContain('[卡片 类型:分享卡片 标题:好文章 链接:https://example.com/post]');
    expect(c2cNoVision.text).toContain('当前模型不支持看图');
    expect(c2cNoVision.text).toContain('[图片(GIF，当前模型不支持看图)]');

    // Plain fallback strips Markdown tags and uses readable @nickname
    const fallback = buildPlainFallbackTextPayload(
      { kind: 'group', text: '快看 <at id="MEM_B" />', at: ['MEM_A'], msgId: 'M1', msgSeq: 2 },
      (id) => (id === 'MEM_A' ? '阿离' : id === 'MEM_B' ? '老王' : undefined),
    );
    expect(fallback).toEqual({
      msg_type: 0,
      content: '@阿离 快看 @老王',
      msg_id: 'M1',
      msg_seq: 2,
    });

    // URL detector catches real URLs / bare domains / localhost:port without flagging filenames or version numbers
    expect(detectBlockedUrls('看 https://github.com/a/b 或者 bilibili.com 和 localhost:3000')).toEqual([
      'https://github.com/a/b',
      'bilibili.com',
      'localhost:3000',
    ]);
    expect(detectBlockedUrls('今天更新了 v2.3.4 版本，看了 PARTNER.md 和 Node.js 代码')).toEqual([]);
  });
});
