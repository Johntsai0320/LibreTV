import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE, signCastToken, signSession } from './auth';
import { fetchWithSafeRedirects } from './fetch-utils';
import { MAX_M3U8_BYTES, handleLiveStreamRequest, handleProxyRequest } from './proxy-handlers';

const state = vi.hoisted(() => ({
  responseFactory: (() => new Response('ok', { status: 200 })) as () => Response,
  finalUrl: 'https://cdn.example.com/live/index.m3u8',
}));

vi.mock('@/lib/ssrf', () => ({
  isValidProxyUrl: vi.fn(() => true),
  isBlockedByDNS: vi.fn(async () => false),
  checkLiveUrlAllowed: vi.fn(async () => ({ ok: true })),
}));

vi.mock('@/lib/fetch-utils', () => ({
  fetchWithSafeRedirects: vi.fn(async () => ({
    res: state.responseFactory(),
    finalUrl: state.finalUrl,
  })),
}));

function makeAuthedRequest(url = 'https://local.test/api/proxy'): Request {
  const { token } = signSession();
  return new Request(url, {
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  });
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password';
  delete process.env.PROXY_SECRET;
});

beforeEach(() => {
  state.finalUrl = 'https://cdn.example.com/live/index.m3u8';
  state.responseFactory = () => new Response('ok', { status: 200 });
  vi.mocked(fetchWithSafeRedirects).mockClear();
});

describe('proxy-handlers 安全加固', () => {
  it('透传上游 HTML/SVG 时附带 sandbox CSP 与 nosniff，阻断同源 XSS', async () => {
    state.responseFactory = () =>
      new Response('<svg onload="alert(1)"></svg>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      });

    const res = await handleProxyRequest(makeAuthedRequest(), 'https://cdn.example.com/evil.svg');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
  });

  it('正常 m3u8 播放列表正常重写并附带安全响应头', async () => {
    state.responseFactory = () =>
      new Response('#EXTM3U\n#EXTINF:5.0,\nseg0.ts\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

    const res = await handleProxyRequest(makeAuthedRequest(), 'https://cdn.example.com/live/index.m3u8');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    const body = await res.text();
    expect(body).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/seg0.ts'));
  });

  it('点播 m3u8 超过大小上限时返回 413 而非打爆内存', async () => {
    state.responseFactory = () =>
      new Response(new ReadableStream(), {
        status: 200,
        headers: {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': String(MAX_M3U8_BYTES + 1),
        },
      });

    const res = await handleProxyRequest(makeAuthedRequest(), 'https://cdn.example.com/live/huge.m3u8');
    expect(res.status).toBe(413);
  });

  it('直播 m3u8 超过大小上限时返回 413 JSON 错误', async () => {
    state.responseFactory = () =>
      new Response(new ReadableStream(), {
        status: 200,
        headers: {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': String(MAX_M3U8_BYTES + 1),
        },
      });

    const res = await handleLiveStreamRequest(makeAuthedRequest(), 'https://cdn.example.com/live/huge.m3u8');
    expect(res.status).toBe(413);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain('体积超出限制');
  });

  it('直播代理透傳 ref/ua 請求頭並在改寫 m3u8 時延續參數', async () => {
    state.finalUrl = 'https://nhk4.mov3.co/hls/nhk.m3u8';
    state.responseFactory = () =>
      new Response('#EXTM3U\n#EXTINF:5.0,\nseg1.ts\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

    const reqUrl =
      'https://local.test/api/live/stream?url=' +
      encodeURIComponent('https://nhk4.mov3.co/hls/nhk.m3u8') +
      '&ref=' +
      encodeURIComponent('https://mov3.co/') +
      '&ua=' +
      encodeURIComponent('JapanTV/1.0');

    const res = await handleLiveStreamRequest(
      makeAuthedRequest(reqUrl),
      'https://nhk4.mov3.co/hls/nhk.m3u8'
    );
    expect(res.status).toBe(200);
    expect(fetchWithSafeRedirects).toHaveBeenCalledWith(
      'https://nhk4.mov3.co/hls/nhk.m3u8',
      expect.objectContaining({
        headers: expect.objectContaining({
          Referer: 'https://mov3.co/',
          'User-Agent': 'JapanTV/1.0',
        }),
      }),
      expect.any(Object)
    );
    const body = await res.text();
    expect(body).toContain(
      '/api/live/stream?url=' +
        encodeURIComponent('https://nhk4.mov3.co/hls/seg1.ts') +
        '&ref=' +
        encodeURIComponent('https://mov3.co/') +
        '&ua=' +
        encodeURIComponent('JapanTV/1.0')
    );
  });

  it('辨識不含 .m3u8 副檔名的 format=m3u8 清單網址', async () => {
    const azUrl = 'https://gstv.azure.test/preview.ism/manifest(format=m3u8-cmaf)';
    state.finalUrl = azUrl;
    state.responseFactory = () =>
      new Response('#EXTM3U\n#EXTINF:4.0,\nQualityLevels(800000)/Fragments(video=0)\n', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });

    const res = await handleLiveStreamRequest(makeAuthedRequest(), azUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    const body = await res.text();
    expect(body).toContain('/api/live/stream?url=');
  });

  it('*.mov3.co 未傳 ref 參數時自動補上 https://mov3.co/ 並在改寫分片時延續', async () => {
    state.finalUrl = 'https://nhk4.mov3.co/hls/nhk.m3u8';
    state.responseFactory = () =>
      new Response('#EXTM3U\n#EXTINF:5.0,\nnhk-1.ts\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

    const reqUrl =
      'https://local.test/api/live/stream?url=' +
      encodeURIComponent('https://nhk4.mov3.co/hls/nhk.m3u8');

    const res = await handleLiveStreamRequest(
      makeAuthedRequest(reqUrl),
      'https://nhk4.mov3.co/hls/nhk.m3u8'
    );
    expect(res.status).toBe(200);
    expect(fetchWithSafeRedirects).toHaveBeenCalledWith(
      'https://nhk4.mov3.co/hls/nhk.m3u8',
      expect.objectContaining({
        headers: expect.objectContaining({
          Referer: 'https://mov3.co/',
        }),
      }),
      expect.any(Object)
    );
    const body = await res.text();
    expect(body).toContain(
      '/api/live/stream?url=' +
        encodeURIComponent('https://nhk4.mov3.co/hls/nhk-1.ts') +
        '&ref=' +
        encodeURIComponent('https://mov3.co/')
    );
  });

  it('有效投屏令牌 ?ct= 免 cookie 放行，并透传 CORS 头与延续 &ct=', async () => {
    const { token } = signCastToken();
    state.finalUrl = 'https://cdn.example.com/live/index.m3u8';
    state.responseFactory = () =>
      new Response('#EXTM3U\n#EXTINF:5.0,\nseg0.ts\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

    const liveRes = await handleLiveStreamRequest(
      new Request(`https://local.test/api/live/stream?url=${encodeURIComponent(state.finalUrl)}&ct=${encodeURIComponent(token)}`),
      state.finalUrl
    );
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(liveRes.headers.get('access-control-expose-headers')).toContain('Content-Range');
    const liveBody = await liveRes.text();
    expect(liveBody).toContain(`&ct=${encodeURIComponent(token)}`);

    const vodRes = await handleProxyRequest(
      new Request(`https://local.test/api/proxy?url=${encodeURIComponent(state.finalUrl)}&ct=${encodeURIComponent(token)}`),
      state.finalUrl
    );
    expect(vodRes.status).toBe(200);
    expect(vodRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(await vodRes.text()).toContain(`&ct=${encodeURIComponent(token)}`);
  });

  it('无效投屏令牌或拿会话 token 冒充 ?ct= 一律返回 401', async () => {
    const sessionToken = signSession().token;
    const url = 'https://cdn.example.com/live/index.m3u8';

    const badLive = await handleLiveStreamRequest(
      new Request(`https://local.test/api/live/stream?url=${encodeURIComponent(url)}&ct=bad.sig`),
      url
    );
    expect(badLive.status).toBe(401);

    const forgedVod = await handleProxyRequest(
      new Request(`https://local.test/api/proxy?url=${encodeURIComponent(url)}&ct=${encodeURIComponent(sessionToken)}`),
      url
    );
    expect(forgedVod.status).toBe(401);
  });

  it('带投屏令牌的非 m3u8 代理响应禁用公共缓存', async () => {
    const { token } = signCastToken();
    const url = 'https://cdn.example.com/vod/seg0.ts';
    state.responseFactory = () =>
      new Response('video-bytes', {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      });

    const res = await handleProxyRequest(
      new Request(`https://local.test/api/proxy?url=${encodeURIComponent(url)}&ct=${encodeURIComponent(token)}`),
      url
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});
