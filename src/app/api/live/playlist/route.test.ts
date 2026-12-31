import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { clearLiveCache } from '@/lib/live-cache';

vi.mock('@/lib/ssrf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssrf')>();
  return {
    ...actual,
    checkLiveUrlAllowed: vi.fn(async () => ({ ok: true as const })),
  };
});

function makeM3u(name: string, streamUrl: string, group = 'Test'): string {
  return `#EXTM3U\n#EXTINF:-1 group-title="${group}",${name}\n${streamUrl}\n`;
}

function makeRequest(playlistUrl: string, force = false): Request {
  const { token } = signSession();
  const sp = new URLSearchParams({ url: playlistUrl });
  if (force) sp.set('force', '1');
  return new Request(`https://local.test/api/live/playlist?${sp.toString()}`, {
    method: 'GET',
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  });
}

describe('GET /api/live/playlist', () => {
  beforeAll(() => {
    process.env.PASSWORD = 'test-playlist-password';
  });

  beforeEach(() => {
    clearLiveCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('并发请求同一订阅 URL 时合并为 1 次上游抓取', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const url = 'https://example.test/coalesce.m3u';
    const p1 = GET(makeRequest(url));
    const p2 = GET(makeRequest(url));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    resolveFetch(
      new Response(makeM3u('NHK', 'https://stream.test/nhk.m3u8'), {
        status: 200,
        headers: { 'content-type': 'audio/x-mpegurl' },
      })
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
    expect(b1.channels).toHaveLength(1);
    expect(b2.channels).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('命中新鲜缓存时不重复请求上游，force=1 强制绕过并更新缓存', async () => {
    let count = 0;
    const fetchMock = vi.fn(async () => {
      count++;
      return new Response(makeM3u(`CH-${count}`, `https://stream.test/${count}.m3u8`), {
        status: 200,
        headers: { 'content-type': 'audio/x-mpegurl' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const url = 'https://example.test/fresh.m3u';
    const first = await (await GET(makeRequest(url))).json();
    const second = await (await GET(makeRequest(url))).json();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.channels[0].name).toBe('CH-1');
    expect(second.channels[0].name).toBe('CH-1');

    const forced = await (await GET(makeRequest(url, true))).json();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(forced.channels[0].name).toBe('CH-2');

    const afterForce = await (await GET(makeRequest(url))).json();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(afterForce.channels[0].name).toBe('CH-2');
  });

  it('缓存处于 stale 窗口（10~60 分钟）时立即返回旧数据并后台触发一次刷新', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    let count = 0;
    const fetchMock = vi.fn(async () => {
      count++;
      return new Response(makeM3u(`V${count}`, `https://stream.test/v${count}.m3u8`), {
        status: 200,
        headers: { 'content-type': 'audio/x-mpegurl' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const url = 'https://example.test/swr.m3u';
    const v1 = await (await GET(makeRequest(url))).json();
    expect(v1.channels[0].name).toBe('V1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 推进 15 分钟：超过 10 分钟新鲜期，仍在 60 分钟 SWR 窗口内
    vi.setSystemTime(new Date('2026-01-01T00:15:00Z'));
    const staleResp = await (await GET(makeRequest(url))).json();
    expect(staleResp.channels[0].name).toBe('V1');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // 等待后台刷新完成写入缓存（在途请求合并确保不会触发第 3 次抓取）
    await vi.waitFor(async () => {
      const v2 = await (await GET(makeRequest(url))).json();
      expect(v2.channels[0].name).toBe('V2');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('冷启动上游失败返回 502 且不污染缓存', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(
        new Response(makeM3u('Recovered', 'https://stream.test/ok.m3u8'), {
          status: 200,
          headers: { 'content-type': 'audio/x-mpegurl' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const url = 'https://example.test/fail.m3u';
    const failRes = await GET(makeRequest(url));
    expect(failRes.status).toBe(502);

    const okRes = await GET(makeRequest(url));
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.channels[0].name).toBe('Recovered');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
