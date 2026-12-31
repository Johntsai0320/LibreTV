import { describe, expect, it } from 'vitest';
import {
  buildCastStreamUrl,
  buildExternalPlayerLinks,
  detectClientPlatform,
  inferCastContentType,
  isLoopbackOrigin,
  needsProxyForCast,
} from './tv-cast';

describe('inferCastContentType', () => {
  it('按扩展名与直播特征推断 MIME', () => {
    expect(inferCastContentType('https://cdn.test/live/index.m3u8')).toBe('application/x-mpegURL');
    expect(inferCastContentType('https://cdn.test/manifest(format=m3u8-cmaf)', true)).toBe('application/x-mpegURL');
    expect(inferCastContentType('https://cdn.test/movie.mp4')).toBe('video/mp4');
    expect(inferCastContentType('https://cdn.test/video.webm')).toBe('video/webm');
    expect(inferCastContentType('https://cdn.test/live.flv', true)).toBe('video/x-flv');
    expect(inferCastContentType('https://cdn.test/live.ts', true)).toBe('video/mp2t');
    expect(inferCastContentType('https://cdn.test/stream.mpd')).toBe('application/dash+xml');
    expect(inferCastContentType('https://tsb-mega.i9.ee/stream/nhkg_avc_1080p', true)).toBe('video/mp2t');
    expect(inferCastContentType('https://cdn.test/unknown')).toBe('application/x-mpegURL');
  });
});

describe('isLoopbackOrigin', () => {
  it('识别 localhost 与常见回环地址', () => {
    expect(isLoopbackOrigin('http://localhost:8080')).toBe(true);
    expect(isLoopbackOrigin('http://127.0.0.1:3000')).toBe(true);
    expect(isLoopbackOrigin('http://[::1]:8080')).toBe(true);
    expect(isLoopbackOrigin('http://0.0.0.0:8080')).toBe(true);
    expect(isLoopbackOrigin('https://tv.example.com')).toBe(false);
    expect(isLoopbackOrigin('http://192.168.1.20:8080')).toBe(false);
  });
});

describe('needsProxyForCast', () => {
  it('mov3.co 或带自定义 Referer/UA 的频道默认推荐代理', () => {
    expect(needsProxyForCast({ url: 'https://nhk4.mov3.co/hls/nhk.m3u8' })).toBe(true);
    expect(needsProxyForCast({ url: 'https://cdn.test/a.m3u8', referrer: 'https://site.test/' })).toBe(true);
    expect(needsProxyForCast({ url: 'https://cdn.test/a.m3u8', userAgent: 'CustomUA' })).toBe(true);
    expect(needsProxyForCast({ url: 'https://cdn.test/a.m3u8' })).toBe(false);
  });
});

describe('buildCastStreamUrl', () => {
  it('直连、缺失 token、或回环 origin 时返回原始地址', () => {
    const target = { url: 'https://cdn.test/a.m3u8', title: 'A', isLive: false };
    expect(buildCastStreamUrl(target, { mode: 'direct', origin: 'https://tv.example.com', castToken: 'tok' })).toBe(
      target.url
    );
    expect(buildCastStreamUrl(target, { mode: 'proxy', origin: 'http://localhost:8080', castToken: 'tok' })).toBe(
      target.url
    );
    expect(buildCastStreamUrl(target, { mode: 'proxy', origin: 'https://tv.example.com' })).toBe(target.url);
  });

  it('点播代理模式拼装 /api/proxy 與 ct 參數', () => {
    const out = buildCastStreamUrl(
      { url: 'https://cdn.test/vod.m3u8', title: 'Movie', isLive: false },
      { mode: 'proxy', origin: 'https://tv.example.com/', castToken: '123.abc' }
    );
    expect(out).toBe(
      'https://tv.example.com/api/proxy?url=' +
        encodeURIComponent('https://cdn.test/vod.m3u8') +
        '&ct=123.abc'
    );
  });

  it('直播代理模式拼装 /api/live/stream、自动推断 Referer、UA 与 ct 參數', () => {
    const out = buildCastStreamUrl(
      {
        url: 'https://nhk4.mov3.co/hls/nhk.m3u8',
        title: 'NHK G',
        isLive: true,
        userAgent: 'JapanTV/1.0',
      },
      { mode: 'proxy', origin: 'https://tv.example.com', castToken: '999.sig' }
    );
    expect(out).toBe(
      'https://tv.example.com/api/live/stream?url=' +
        encodeURIComponent('https://nhk4.mov3.co/hls/nhk.m3u8') +
        '&ref=' +
        encodeURIComponent('https://mov3.co/') +
        '&ua=' +
        encodeURIComponent('JapanTV/1.0') +
        '&ct=999.sig'
    );
  });
});

describe('detectClientPlatform & buildExternalPlayerLinks', () => {
  it('按 UA 识别平台', () => {
    expect(detectClientPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)')).toBe('ios');
    expect(detectClientPlatform('Mozilla/5.0 (Linux; Android 14)')).toBe('android');
    expect(detectClientPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('mac');
    expect(detectClientPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectClientPlatform('SomeTVBrowser/1.0')).toBe('other');
  });

  it('仅放行 http/https 地址，拒绝 javascript:/file: 等非法协议', () => {
    expect(buildExternalPlayerLinks('javascript:alert(1)', 'X', 'ios')).toEqual([]);
    expect(buildExternalPlayerLinks('file:///etc/passwd', 'X', 'mac')).toEqual([]);
    expect(buildExternalPlayerLinks('not-a-url', 'X', 'android')).toEqual([]);
  });

  it('按平台优先排列外部播放器深链', () => {
    const ios = buildExternalPlayerLinks('https://cdn.test/live.m3u8', 'NHK G', 'ios');
    expect(ios.map((l) => l.id)).toEqual(['wvc', 'infuse', 'vlc']);
    expect(ios[2].href).toContain('vlc-x-callback://');

    const android = buildExternalPlayerLinks('https://cdn.test/live.m3u8', 'NHK G', 'android');
    expect(android.map((l) => l.id)).toEqual(['wvc', 'android-intent', 'vlc']);
    expect(android[1].href).toContain('intent://cdn.test/live.m3u8#Intent;');

    const mac = buildExternalPlayerLinks('https://cdn.test/live.m3u8', 'NHK G', 'mac');
    expect(mac.map((l) => l.id)).toEqual(['iina', 'infuse', 'vlc']);

    const win = buildExternalPlayerLinks('https://cdn.test/live.m3u8', 'NHK G', 'windows');
    expect(win.map((l) => l.id)).toEqual(['potplayer', 'vlc']);
  });
});
