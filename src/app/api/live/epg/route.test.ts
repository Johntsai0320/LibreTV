import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { GET } from './route';

vi.mock('@/lib/ssrf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssrf')>();
  return {
    ...actual,
    checkLiveUrlAllowed: vi.fn(async () => ({ ok: true as const })),
  };
});

function makeXml(title: string): Buffer {
  const now = Date.now();
  const fmt = (ms: number) => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
  };
  return gzipSync(
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><tv><programme start="${fmt(now - 60_000)}" stop="${fmt(now + 3600_000)}" channel="cctv1"><title>${title}</title></programme></tv>`,
      'utf8'
    )
  );
}

function makeRequest(epgUrl: string, channel = 'cctv1', force = false): Request {
  const { token } = signSession();
  const sp = new URLSearchParams({ url: epgUrl, channel });
  if (force) sp.set('force', '1');
  return new Request(`https://local.test/api/live/epg?${sp.toString()}`, {
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  });
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /api/live/epg', () => {
  it('异步解压 gzip XMLTV 并合并同 URL 的并发冷启动请求，force=1 绕过缓存', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) await gate;
        const body = makeXml(calls === 1 ? '新闻联播' : '特别节目');
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        });
      })
    );

    const epgUrl = 'https://epg.example.com/async-coalesce.xml.gz';
    const p1 = GET(makeRequest(epgUrl));
    const p2 = GET(makeRequest(epgUrl));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const d1 = (await r1.json()) as { current?: { title: string } };
    const d2 = (await r2.json()) as { current?: { title: string } };
    expect(d1.current?.title).toBe('新闻联播');
    expect(d2.current?.title).toBe('新闻联播');
    expect(calls).toBe(1);

    // 命中缓存
    const cached = await GET(makeRequest(epgUrl));
    expect(((await cached.json()) as { current?: { title: string } }).current?.title).toBe('新闻联播');
    expect(calls).toBe(1);

    // force=1 强制重新抓取
    const forced = await GET(makeRequest(epgUrl, 'cctv1', true));
    expect(((await forced.json()) as { current?: { title: string } }).current?.title).toBe('特别节目');
    expect(calls).toBe(2);
  });
});
