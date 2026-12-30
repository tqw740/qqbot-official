import { describe, expect, it, vi } from 'vitest';
import {
  extractReadableHtml,
  fetchWebPage,
  isPrivateIp,
  webFetchTool,
} from '../src/web-fetch.ts';

describe('web_fetch SSRF protection & HTML extraction', () => {
  it('blocks private/loopback/link-local/metadata IPs and non-http protocols', async () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('10.0.0.5')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('172.20.1.2')).toBe(true);
    expect(isPrivateIp('192.168.1.1')).toBe(true);
    expect(isPrivateIp('100.64.0.1')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('fc00::1')).toBe(true);
    expect(isPrivateIp('fe80::1')).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false);
    expect(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    const fetchFn = vi.fn();
    await expect(fetchWebPage('file:///etc/passwd', { fetchFn })).rejects.toThrow(/仅支持 http\/https/);
    await expect(fetchWebPage('http://localhost:8080/admin', { fetchFn })).rejects.toThrow(/本地或内网/);
    await expect(fetchWebPage('http://169.254.169.254/latest/meta-data/', { fetchFn })).rejects.toThrow(/私网或回环/);
    await expect(
      fetchWebPage('https://evil.example.com/', {
        fetchFn,
        lookupFn: async () => [{ address: '127.0.0.1' }],
      }),
    ).rejects.toThrow(/内网地址/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('re-validates redirect targets and blocks redirect into internal network', async () => {
    const fetchFn = vi.fn(async () => new Response('', {
      status: 302,
      headers: { location: 'http://127.0.0.1:17789/push' },
    })) as unknown as typeof fetch;

    await expect(
      fetchWebPage('https://public.example.com/go', {
        fetchFn,
        lookupFn: async () => [{ address: '93.184.216.34' }],
      }),
    ).rejects.toThrow(/私网或回环/);
  });

  it('extracts title, meta description, and article body cleanly and formats web_fetch tool result', async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>今天学到一个冷知识 - 博客</title>
          <meta name="description" content="一篇轻松有趣的科普短文" />
          <style>.hidden { display: none; }</style>
        </head>
        <body>
          <nav>首页 关于 归档</nav>
          <article>
            <h1>为什么猫喜欢钻纸箱</h1>
            <p>猫觉得窄小的空间很有安全感 &amp; 还能保暖。</p>
            <p>实验表明，哪怕地上只贴一个正方形胶带框，很多猫也会乖乖坐进去。这其实跟它们的天性有关，狭小边界可以减少四面八方的视觉刺激，让人和猫都更放松。</p>
          </article>
          <script>alert("noise")</script>
          <footer>版权所有</footer>
        </body>
      </html>
    `;

    const parsed = extractReadableHtml(html);
    expect(parsed.title).toBe('今天学到一个冷知识 - 博客');
    expect(parsed.description).toBe('一篇轻松有趣的科普短文');
    expect(parsed.text).toContain('为什么猫喜欢钻纸箱');
    expect(parsed.text).toContain('安全感 & 还能保暖');
    expect(parsed.text).not.toContain('alert("noise")');
    expect(parsed.text).not.toContain('首页 关于');

    const tool = webFetchTool({
      lookupFn: async () => [{ address: '93.184.216.34' }],
      fetchFn: vi.fn(async () => new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch,
    });

    const out = String(await tool.handler({ url: 'https://blog.example.com/cats' }, { role: 'main', log: {} as never }));
    expect(out).toContain('标题：今天学到一个冷知识 - 博客');
    expect(out).toContain('为什么猫喜欢钻纸箱');
    expect(out).toContain('不要在回复里贴原始网址');
  });
});
