import { describe, expect, it } from 'vitest';
import { inferDefaultLiveReferer, resolveLiveReferer } from './live-headers';

describe('live-headers', () => {
  it('为 *.mov3.co 子域与根域推断 https://mov3.co/ 默认 Referer', () => {
    expect(inferDefaultLiveReferer('https://nhk4.mov3.co/hls/nhk.m3u8')).toBe('https://mov3.co/');
    expect(inferDefaultLiveReferer('https://fujitv4.mov3.co/hls/fujitv.m3u8')).toBe('https://mov3.co/');
    expect(inferDefaultLiveReferer('https://mov3.co/hls/live.m3u8')).toBe('https://mov3.co/');
  });

  it('精确后缀匹配，拒绝伪造域名与无关域名', () => {
    expect(inferDefaultLiveReferer('https://evil-mov3.co/hls/nhk.m3u8')).toBeUndefined();
    expect(inferDefaultLiveReferer('https://cdn.example.com/live.m3u8')).toBeUndefined();
    expect(inferDefaultLiveReferer('not a url')).toBeUndefined();
  });

  it('显式 Referer 优先于默认推断', () => {
    expect(resolveLiveReferer('https://nhk4.mov3.co/hls/nhk.m3u8', 'https://custom.example/')).toBe(
      'https://custom.example/'
    );
    expect(resolveLiveReferer('https://nhk4.mov3.co/hls/nhk.m3u8')).toBe('https://mov3.co/');
    expect(resolveLiveReferer('https://cdn.example.com/live.m3u8')).toBeUndefined();
  });
});
