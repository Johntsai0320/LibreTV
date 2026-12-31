import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';

/**
 * 测活接口单测：流式 NDJSON、codec 解析、内容校验、结果缓存、内网放行。
 * 上游一律用 mock fetch，不产生真实网络请求。
 */

const MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="hvc1.1.6.L93.B0,mp4a.40.2"',
  'media.m3u8',
  '',
].join('\n');

const MEDIA = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6.0,', 'seg1.ts', ''].join('\n');

const HTML = '<!doctype html><html><body>error</body></html>';

function jsonRes(body: string, contentType: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

/** 按 URL 分发的上游 mock：master / media / segment 正常，fake 站返回 HTML */
function mockUpstream(): { fn: ReturnType<typeof vi.fn> } {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/master.m3u8')) return jsonRes(MASTER, 'application/vnd.apple.mpegurl');
    if (url.includes('/media.m3u8')) return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
    if (url.includes('/seg1.ts')) {
      return new Response('binary', { status: 206, headers: { 'content-type': 'video/mp2t' } });
    }
    if (url.includes('/fake-page.m3u8')) return jsonRes(HTML, 'text/html; charset=utf-8');
    if (url.includes('/fake-stream.flv')) return jsonRes(HTML, 'text/html; charset=utf-8');
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  });
  vi.stubGlobal('fetch', fn);
  return { fn };
}

function makeRequest(
  urls: string[],
  stream: boolean,
  headers?: Record<string, { referrer?: string; userAgent?: string }>
): Request {
  const { token } = signSession();
  return new Request(`https://local.test/api/live/probe${stream ? '?stream=1' : ''}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: `${SESSION_COOKIE}=${token}`,
    },
    body: JSON.stringify(headers ? { urls, headers } : { urls }),
  });
}

async function readNdjson(res: Response) {
  const text = await res.text();
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password';
  delete process.env.PROXY_SECRET;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/live/probe', () => {
  it('stream=1 以 NDJSON 逐条返回，并解析 master 的 CODECS', async () => {
    mockUpstream();
    const res = await POST(makeRequest(['https://iptv.test/master.m3u8'], true));
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');

    const lines = await readNdjson(res);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      url: 'https://iptv.test/master.m3u8',
      ok: true,
      level: 'segment',
      codec: 'hvc1.1.6.L93.B0,mp4a.40.2',
    });
  });

  it('非流式请求保持原有 JSON 结构（向后兼容）', async () => {
    mockUpstream();
    const res = await POST(makeRequest(['https://iptv.test/master.m3u8?json=1'], false));
    const data = (await res.json()) as { results: Record<string, unknown>[] };
    expect(data.results).toHaveLength(1);
    expect(data.results[0]).toMatchObject({ ok: true, level: 'segment' });
  });

  it('返回 HTML 的伪 m3u8 判为不可用', async () => {
    mockUpstream();
    const res = await POST(makeRequest(['https://fake.test/fake-page.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(false);
    expect(String(line.error)).toContain('不是有效的 m3u8');
  });

  it('返回 HTML 的伪直链判为不可用（content-type 校验）', async () => {
    mockUpstream();
    const res = await POST(makeRequest(['https://fake.test/fake-stream.flv'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(false);
    expect(String(line.error)).toContain('不是流媒体');
  });

  it('成功结果命中服务端缓存，重复测活不再请求上游', async () => {
    const { fn } = mockUpstream();
    const url = 'https://iptv.test/master.m3u8?cache-check=1';
    // 必须读完流（读到 controller.close）才能确保首轮探测已完成
    const first = await POST(makeRequest([url], true));
    const [firstLine] = await readNdjson(first);
    expect(firstLine.ok).toBe(true);
    const callsAfterFirst = fn.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const res = await POST(makeRequest([url], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(fn.mock.calls.length).toBe(callsAfterFirst);
  });

  it('重定向到错误占位资源（令牌失效）时判为不可用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/channel/expired')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://static.err.test/status/error_account_pirated.mp4' },
          });
        }
        return new Response('mp4-bytes', {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      })
    );
    const res = await POST(makeRequest(['https://tv.test/channel/expired?token=x'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(false);
    expect(String(line.error)).toContain('错误占位');
  });

  it('重定向到仍在 /status/ 下的正常 m3u8 时不误判为错误占位', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/entry')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.ok.test/status/live.m3u8' },
          });
        }
        if (url.includes('/status/live.m3u8')) {
          return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
        }
        return new Response('x', { status: 206, headers: { 'content-type': 'video/mp2t' } });
      })
    );
    const res = await POST(makeRequest(['https://cdn.ok.test/entry?token=x'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('segment');
  });

  it('直链 MP4 只标记为 head（可达但未验证可播性）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('mp4-bytes', {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }))
    );
    const res = await POST(makeRequest(['https://direct.test/live/stream?id=1'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('head');
  });

  it('探测窗口内最新分片（滑动窗口下最不易过期）', async () => {
    const MEDIA3 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:5',
      '#EXTINF:5.0,',
      'old_seg.ts',
      '#EXTINF:5.0,',
      'mid_seg.ts',
      '#EXTINF:5.0,',
      'newest_seg.ts',
      '',
    ].join('\n');
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('newest.test')) {
          return jsonRes(MEDIA3, 'application/vnd.apple.mpegurl');
        }
        return new Response('x', {
          status: 206,
          headers: { 'content-type': 'video/mp2t' },
        });
      })
    );

    const res = await POST(makeRequest(['https://newest.test/live/index.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('segment');
    expect(requested.some((u) => u.includes('newest_seg.ts'))).toBe(true);
    expect(requested.some((u) => u.includes('old_seg.ts'))).toBe(false);
  });

  it('manifest 请求不携带 Range，分片请求才携带（避免被源截断成 2 字节误判）', async () => {
    const seen: { url: string; range?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push({ url, range: headers.Range });
        if (url.includes('/live/master.m3u8') || url.includes('/live/media.m3u8')) {
          // 模拟严格按 Range 截断的源：一旦带 Range 就只回 2 字节
          if (headers.Range) {
            return new Response('#E', {
              status: 206,
              headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            });
          }
          return jsonRes(
            url.includes('master.m3u8') ? MASTER : MEDIA,
            'application/vnd.apple.mpegurl'
          );
        }
        return new Response('x', {
          status: headers.Range ? 206 : 200,
          headers: { 'content-type': 'video/mp2t' },
        });
      })
    );

    const res = await POST(makeRequest(['https://range.test/live/master.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('segment');

    const manifestCalls = seen.filter((s) => s.url.includes('/live/') && !s.url.includes('seg1.ts'));
    expect(manifestCalls.length).toBeGreaterThan(0);
    expect(manifestCalls.every((c) => !c.range)).toBe(true);

    const segmentCalls = seen.filter((s) => s.url.includes('seg1.ts'));
    expect(segmentCalls.length).toBeGreaterThan(0);
    // 可达性检查 bytes=0-1（收到响应头即 cancel）+ 吞吐采样 bytes=0-131071
    expect(segmentCalls.some((c) => c.range === 'bytes=0-1')).toBe(true);
    expect(segmentCalls.every((c) => c.range === 'bytes=0-1' || c.range === 'bytes=0-131071')).toBe(true);
  });

  it('未开启 LIVE_ALLOW_PRIVATE 时拒绝内网地址', async () => {
    mockUpstream();
    delete process.env.LIVE_ALLOW_PRIVATE;
    const res = await POST(makeRequest(['http://127.0.0.1:8080/live.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(false);
    expect(String(line.error)).toContain('允许范围');
  });

  it('开启 LIVE_ALLOW_PRIVATE 后自建内网源可正常探测（与直播代理口径一致）', async () => {
    process.env.LIVE_ALLOW_PRIVATE = '1';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonRes(MASTER, 'application/vnd.apple.mpegurl'))
    );
    try {
      const res = await POST(makeRequest(['http://192.168.1.10:8080/iptv/master.m3u8'], true));
      const [line] = await readNdjson(res);
      expect(line.ok).toBe(true);
    } finally {
      delete process.env.LIVE_ALLOW_PRIVATE;
    }
  });

  it('攜帶自定義 headers 時將 Referer 與 User-Agent 透傳給上游', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const h = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push(h);
        if (h.Referer !== 'https://mov3.co/' || h['User-Agent'] !== 'JapanPlayer/1.0') {
          return new Response('forbidden', { status: 403 });
        }
        if (url.includes('nhk.m3u8')) return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
        return new Response('x', { status: 206, headers: { 'content-type': 'video/mp2t' } });
      })
    );

    const streamUrl = 'https://nhk4.mov3.co/hls/nhk.m3u8';
    const res = await POST(
      makeRequest([streamUrl], true, {
        [streamUrl]: { referrer: 'https://mov3.co/', userAgent: 'JapanPlayer/1.0' },
      })
    );
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('segment');
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((h) => h.Referer === 'https://mov3.co/' && h['User-Agent'] === 'JapanPlayer/1.0')).toBe(
      true
    );
  });

  it('YouTube 直播網址改走 oEmbed 探測可用性', async () => {
    const seenUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes('forbidden')) return new Response('Unauthorized', { status: 401 });
        return jsonRes('{"title":"Live News"}', 'application/json');
      })
    );

    const okUrl = 'https://www.youtube.com/watch?v=dZp87qnWelE';
    const forbiddenUrl = 'https://www.youtube.com/watch?v=forbidden123';
    const res = await POST(makeRequest([okUrl, forbiddenUrl], false));
    const data = (await res.json()) as { results: Array<Record<string, unknown>> };
    expect(data.results).toHaveLength(2);
    expect(data.results[0]).toMatchObject({ url: okUrl, ok: true, level: 'head' });
    expect(data.results[1]).toMatchObject({ url: forbiddenUrl, ok: false });
    expect(String(data.results[1].error)).toContain('禁止嵌入');
    expect(seenUrls.every((u) => u.startsWith('https://www.youtube.com/oembed?'))).toBe(true);
  });

  it('標記暫不支援的 MPEG-DASH (.mpd) 流為不可用', async () => {
    mockUpstream();
    const res = await POST(makeRequest(['https://cdn.test/live/stream.mpd'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(false);
    expect(String(line.error)).toContain('MPEG-DASH');
  });

  it('*.mov3.co 未顯式傳入 headers 時自動補上 https://mov3.co/ Referer 通過測活', async () => {
    const seenReferers: Array<string | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const h = (init?.headers ?? {}) as Record<string, string>;
        seenReferers.push(h.Referer);
        if (h.Referer !== 'https://mov3.co/') {
          return new Response('forbidden', { status: 403 });
        }
        if (url.includes('tvasahi.m3u8')) return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
        return new Response('x', { status: 206, headers: { 'content-type': 'video/mp2t' } });
      })
    );

    const res = await POST(makeRequest(['https://tvasahi.mov3.co/hls/tvasahi.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line.ok).toBe(true);
    expect(line.level).toBe('segment');
    expect(seenReferers.length).toBeGreaterThan(0);
    expect(seenReferers.every((r) => r === 'https://mov3.co/')).toBe(true);
  });

  /** 构造最小 fMP4 prefix（ftyp + moov/stsd/avc1），供 codec-parse 提取指定宽高 */
  function makeMp4Box(type: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  }

  function makeAvc1Mp4Sample(width: number, height: number): Uint8Array<ArrayBuffer> {
    const entryPayload = new Uint8Array(28);
    new DataView(entryPayload.buffer).setUint16(24, width, false);
    new DataView(entryPayload.buffer).setUint16(26, height, false);
    const avc1 = makeMp4Box('avc1', entryPayload);
    const stsdPayload = new Uint8Array(8 + avc1.length);
    stsdPayload.set(avc1, 8);
    const stsd = makeMp4Box('stsd', stsdPayload);
    const moov = makeMp4Box('moov', stsd);
    const ftyp = makeMp4Box('ftyp', new Uint8Array(4));
    const out = new Uint8Array(ftyp.length + moov.length);
    out.set(ftyp, 0);
    out.set(moov, ftyp.length);
    return out;
  }

  it('从 master playlist 提取最高非 MPEG-2 档位的 RESOLUTION', async () => {
    const masterWithRes = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=14256000,CODECS="hvc1.1.6.L120.B0,mp4a.40.2",RESOLUTION=1440x1080',
      'hevc/stream.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=20256000,CODECS="mp2v.61,mp4a.40.2",RESOLUTION=1920x1080',
      'mpeg2/stream.m3u8',
      '',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/res-master.m3u8')) return jsonRes(masterWithRes, 'application/vnd.apple.mpegurl');
        if (url.includes('/stream.m3u8')) return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
        return new Response('x', { status: 206, headers: { 'content-type': 'video/mp2t' } });
      })
    );

    const res = await POST(makeRequest(['https://res.test/res-master.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line).toMatchObject({ ok: true, level: 'segment', width: 1440, height: 1080 });
  });

  it('单码率 media playlist 在既有 128KB 采样内解析分片分辨率（零额外请求）', async () => {
    const sample = makeAvc1Mp4Sample(1280, 720);
    const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (url.includes('/single-media.m3u8')) return jsonRes(MEDIA, 'application/vnd.apple.mpegurl');
      if (h.Range === 'bytes=0-1') {
        return new Response(new Uint8Array([0, 0]), { status: 206, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response(sample, { status: 206, headers: { 'content-type': 'video/mp4' } });
    });
    vi.stubGlobal('fetch', fn);

    const res = await POST(makeRequest(['https://single.test/single-media.m3u8'], true));
    const [line] = await readNdjson(res);
    expect(line).toMatchObject({ ok: true, level: 'segment', width: 1280, height: 720 });
    // 仅 manifest + bytes=0-1 可达性 + bytes=0-131071 吞吐采样，共 3 次请求
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('直链流在前缀读取内提取宽高并保持 level=head', async () => {
    const sample = makeAvc1Mp4Sample(1920, 1080);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sample, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
    );

    const res = await POST(makeRequest(['https://direct-res.test/stream/hd'], true));
    const [line] = await readNdjson(res);
    expect(line).toMatchObject({ ok: true, level: 'head', width: 1920, height: 1080 });
  });

  function makeTsPkt(pid: number, payload: Uint8Array, payloadStart: boolean): Uint8Array {
    const pkt = new Uint8Array(188).fill(0xff);
    pkt[0] = 0x47;
    pkt[1] = (payloadStart ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    pkt[3] = 0x10;
    pkt.set(payload.subarray(0, 184), 4);
    return pkt;
  }

  function make1080pSpsNal(): Uint8Array {
    // Minimal H.264 High profile SPS for 1920x1080 (120x68 MBs, cropBottom=4)
    const bits: number[] = [];
    const wb = (v: number, n: number) => {
      for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
    };
    const wue = (v: number) => {
      const k = v + 1;
      const w = k.toString(2).length;
      for (let i = 0; i < w - 1; i++) bits.push(0);
      wb(k, w);
    };
    wb(100, 8); wb(0, 8); wb(40, 8); wue(0);
    wue(1); wue(0); wue(0); wb(0, 1); wb(0, 1);
    wue(0); wue(0); wue(2); wue(2); wb(0, 1);
    wue(119); wue(67); wb(1, 1); wb(1, 1);
    wb(1, 1); wue(0); wue(0); wue(0); wue(4); wb(1, 1);
    const out = new Uint8Array(Math.ceil(bits.length / 8));
    bits.forEach((b, i) => { out[i >> 3] |= b << (7 - (i & 7)); });
    return out;
  }

  it('非 TS / 非 MP4 直链流在首个 >=376B chunk 后立即取消读取', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        const chunk = new Uint8Array(512);
        if (pulls === 1) chunk.set([0x46, 0x4c, 0x56, 0x01]); // 'FLV'
        controller.enqueue(chunk);
        if (pulls >= 100) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'video/x-flv' } }))
    );

    const res = await POST(makeRequest(['https://flv-early.test/live.flv'], true));
    const [line] = await readNdjson(res);
    expect(line).toMatchObject({ ok: true, level: 'head' });
    expect(line.width).toBeUndefined();
    expect(line.height).toBeUndefined();
    expect(cancelled).toBe(true);
    expect(pulls).toBe(1);
  });

  it('直链 TS 流 SPS 超过 96KB 时仍能解析宽高并提前停止读取', async () => {
    const nullPkt = makeTsPkt(0x1fff, new Uint8Array(184), false);
    const pat = makeTsPkt(
      0x0000,
      new Uint8Array([0, 0x00, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0]),
      true
    );
    const pmt = makeTsPkt(
      0x1000,
      new Uint8Array([0, 0x02, 0xb0, 0x12, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, 0x1b, 0xe1, 0x00, 0xf0, 0, 0, 0, 0, 0]),
      true
    );
    const sps = make1080pSpsNal();
    const pes = new Uint8Array(9 + 4 + 1 + sps.length + 5);
    pes.set([0x00, 0x00, 0x01, 0xe0, 0, 0, 0x80, 0, 0], 0);
    pes.set([0x00, 0x00, 0x00, 0x01, 0x67], 9);
    pes.set(sps, 14);
    pes.set([0x00, 0x00, 0x00, 0x01, 0x68], 14 + sps.length);
    const videoPkt = makeTsPkt(0x0100, pes, true);

    // Construct 64KB chunks: chunks 0..2 are ~192KB null TS packets; chunk 3 starts with PAT/PMT/SPS; chunks 4..15 keep streaming past 768KB
    const chunkSize = 340 * 188; // 63,920 bytes (~64KB), TS-aligned
    let pulledBytes = 0;
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const buf = new Uint8Array(chunkSize);
        for (let off = 0; off < chunkSize; off += 188) buf.set(nullPkt, off);
        if (pulls === 3) {
          buf.set(pat, 0);
          buf.set(pmt, 188);
          buf.set(videoPkt, 376);
        }
        pulls++;
        pulledBytes += buf.length;
        controller.enqueue(buf);
        if (pulls >= 16) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
    );

    const res = await POST(makeRequest(['https://ts-midgop.test/stream/nhkg'], true));
    const [line] = await readNdjson(res);
    expect(line).toMatchObject({ ok: true, level: 'head', width: 1920, height: 1080 });
    expect(cancelled).toBe(true);
    expect(pulledBytes).toBeLessThan(768 * 1024);
  });
});
