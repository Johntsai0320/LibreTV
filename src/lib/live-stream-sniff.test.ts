import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildHlsQualityOptions,
  detectEngineFromContentType,
  detectEngineFromUrl,
  formatResolutionBadge,
  sniffEngineFromBytes,
  sniffLiveStreamEngine,
} from './live-stream-sniff';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('detectEngineFromUrl', () => {
  it('按扩展名与查询参数识别已知直播引擎', () => {
    expect(detectEngineFromUrl('https://a.test/live.flv')).toBe('flv');
    expect(detectEngineFromUrl('https://a.test/live.flv?token=1')).toBe('flv');
    expect(detectEngineFromUrl('https://a.test/live.ts')).toBe('mpegts');
    expect(detectEngineFromUrl('https://a.test/live.mts?k=v')).toBe('mpegts');
    expect(detectEngineFromUrl('https://a.test/video.mp4')).toBe('native');
    expect(detectEngineFromUrl('https://a.test/video.webm?x=1')).toBe('native');
    expect(detectEngineFromUrl('https://a.test/live.m3u8')).toBe('hls');
    expect(detectEngineFromUrl('https://a.test/manifest(format=m3u8-cmaf)')).toBe('hls');
  });

  it('无扩展名地址返回 null 以便进一步嗅探', () => {
    expect(detectEngineFromUrl('https://tsb-mega.i9.ee/stream/nhkg_avc_1080p')).toBeNull();
    expect(detectEngineFromUrl('http://203.162.235.41:16903')).toBeNull();
  });
});

describe('detectEngineFromContentType', () => {
  it('识别常见流媒体 Content-Type', () => {
    expect(detectEngineFromContentType('application/vnd.apple.mpegurl; charset=utf-8')).toBe('hls');
    expect(detectEngineFromContentType('application/x-mpegURL')).toBe('hls');
    expect(detectEngineFromContentType('video/mp2t')).toBe('mpegts');
    expect(detectEngineFromContentType('video/mpeg')).toBe('mpegts');
    expect(detectEngineFromContentType('video/x-flv')).toBe('flv');
    expect(detectEngineFromContentType('flv-application/octet-stream')).toBe('flv');
    expect(detectEngineFromContentType('video/mp4')).toBe('native');
    expect(detectEngineFromContentType('video/webm')).toBe('native');
    expect(detectEngineFromContentType('video/ogg')).toBe('native');
  });

  it('通用 octet-stream / 空类型返回 null', () => {
    expect(detectEngineFromContentType('application/octet-stream')).toBeNull();
    expect(detectEngineFromContentType('text/plain')).toBeNull();
    expect(detectEngineFromContentType('')).toBeNull();
  });
});

describe('sniffEngineFromBytes', () => {
  it('识别带 BOM / 空白的 #EXTM3U', () => {
    const bomHls = new Uint8Array([0xef, 0xbb, 0xbf, 0x0a, 0x20, ...Buffer.from('#EXTM3U\n')]);
    expect(sniffEngineFromBytes(bomHls)).toBe('hls');
  });

  it('识别 FLV 魔数', () => {
    expect(sniffEngineFromBytes(new Uint8Array([0x46, 0x4c, 0x56, 0x01, 0x05]))).toBe('flv');
  });

  it('识别 188 字节 MPEG-TS 与 192 字节 M2TS 同步字节', () => {
    const ts = new Uint8Array(200);
    ts[0] = 0x47;
    ts[188] = 0x47;
    expect(sniffEngineFromBytes(ts)).toBe('mpegts');

    const badTs = new Uint8Array(200);
    badTs[0] = 0x47;
    badTs[188] = 0x00;
    expect(sniffEngineFromBytes(badTs)).toBeNull();

    const m2ts = new Uint8Array(200);
    m2ts[4] = 0x47;
    m2ts[196] = 0x47;
    expect(sniffEngineFromBytes(m2ts)).toBe('mpegts');
  });

  it('识别 MP4 ftyp 与 WebM EBML 头', () => {
    expect(sniffEngineFromBytes(new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]))).toBe('native');
    expect(sniffEngineFromBytes(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]))).toBe('native');
  });

  it('未知或空字节返回 null', () => {
    expect(sniffEngineFromBytes(new Uint8Array([]))).toBeNull();
    expect(sniffEngineFromBytes(Buffer.from('<html>error</html>'))).toBeNull();
  });
});

describe('sniffLiveStreamEngine', () => {
  it('命中 Content-Type 时立即取消响应体并返回引擎', async () => {
    const cancel = vi.fn(async () => {});
    const body = new ReadableStream({ start() {}, cancel });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'video/mp2t' } }))
    );

    const res = await sniffLiveStreamEngine('https://a.test/live');
    expect(res).toEqual({ engine: 'mpegts', networkFailed: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('application/octet-stream 无限 MPEG-TS 流读完首包后立即 cancel 不挂起', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(188 * 2);
    chunk[0] = 0x47;
    chunk[188] = 0x47;

    const infinite = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(infinite, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
    );

    const res = await sniffLiveStreamEngine('https://tsb-mega.i9.ee/stream/nhkg_avc_1080p');
    expect(res).toEqual({ engine: 'mpegts', networkFailed: false });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(2);
  });

  it('网络异常或非 2xx 响应标记 networkFailed=true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403 }))
    );
    expect(await sniffLiveStreamEngine('https://a.test/403')).toEqual({ engine: null, networkFailed: true });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      })
    );
    expect(await sniffLiveStreamEngine('https://a.test/cors')).toEqual({ engine: null, networkFailed: true });
  });
});

describe('formatResolutionBadge', () => {
  it('格式化分辨率徽章文本', () => {
    expect(formatResolutionBadge(2160)).toBe('4K');
    expect(formatResolutionBadge(1080)).toBe('1080p');
    expect(formatResolutionBadge(720)).toBe('720p');
    expect(formatResolutionBadge(540)).toBe('540p');
    expect(formatResolutionBadge(0)).toBe('');
    expect(formatResolutionBadge(Number.NaN)).toBe('');
  });
});

describe('buildHlsQualityOptions', () => {
  it('少于 2 个可用轨道时返回空数组', () => {
    expect(buildHlsQualityOptions([{ height: 1080, bitrate: 5_000_000 }])).toEqual([]);
    // daydreamer: 1 HEVC + 1 MPEG-2 => 过滤 MPEG-2 后仅剩 1 档，不显示选择器
    expect(
      buildHlsQualityOptions([
        { height: 1080, bitrate: 14_256_000, videoCodec: 'hvc1.1.6.L120.B0' },
        { height: 1080, bitrate: 20_256_000, videoCodec: 'mp2v.61' },
      ])
    ).toEqual([]);
  });

  it('按分辨率与码率降序排列，重复分辨率附加码率区分', () => {
    const opts = buildHlsQualityOptions([
      { height: 720, bitrate: 1_856_404, videoCodec: 'avc1.4d401f' },
      { height: 1080, bitrate: 7_003_216, videoCodec: 'avc1.4d4029' },
      { height: 720, bitrate: 3_572_008, videoCodec: 'avc1.4d401f' },
      { height: 360, bitrate: 1_170_162, videoCodec: 'avc1.4d401f' },
    ]);
    expect(opts).toEqual([
      { label: '自动', levelIndex: -1, isDefault: true },
      { label: '1080p', levelIndex: 1 },
      { label: '720p · 3.6M', levelIndex: 2 },
      { label: '720p · 1.9M', levelIndex: 0 },
      { label: '360p', levelIndex: 3 },
    ]);
  });

  it('无高度信息时回退到码率或线路号', () => {
    const opts = buildHlsQualityOptions([
      { bitrate: 800_000 },
      { bitrate: 2_500_000 },
      {},
    ]);
    expect(opts).toEqual([
      { label: '自动', levelIndex: -1, isDefault: true },
      { label: '2.5M', levelIndex: 1 },
      { label: '800k', levelIndex: 0 },
      { label: '线路 3', levelIndex: 2 },
    ]);
  });
});
