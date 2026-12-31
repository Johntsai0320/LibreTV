import { resolveLiveReferer } from './live-headers';

/**
 * 电视投屏纯函数工具：MIME 推断、代理流地址组装、回环地址识别、平台检测与外部播放器链接。
 * 不依赖浏览器全局对象（origin / userAgent 均由调用方传入），便于 Node 单测覆盖。
 */

export type ClientPlatform = 'ios' | 'android' | 'mac' | 'windows' | 'other';
export type CastStreamMode = 'direct' | 'proxy';

export interface CastMediaTarget {
  url: string;
  title: string;
  subtitle?: string;
  poster?: string;
  isLive: boolean;
  startTime?: number;
  referrer?: string;
  userAgent?: string;
  isYouTube?: boolean;
  youtubeWatchUrl?: string;
}

export interface ExternalPlayerLink {
  id: string;
  name: string;
  href: string;
  hint: string;
}

/** 推断投屏媒体 MIME 类型（Chromecast / DLNA 接收端依赖此字段选择解码管线） */
export function inferCastContentType(url: string, isLive = false): string {
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (/format=m3u8/i.test(url) || path.endsWith('.m3u8') || path.endsWith('.m3u')) {
    return 'application/x-mpegURL';
  }
  if (path.endsWith('.mp4') || path.endsWith('.m4v')) return 'video/mp4';
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.flv')) return 'video/x-flv';
  if (path.endsWith('.ts') || path.endsWith('.mts')) return 'video/mp2t';
  if (path.endsWith('.mpd')) return 'application/dash+xml';
  // 无扩展名直播流（如 /stream/nhkg_avc_1080p）通常为 MPEG-TS
  if (isLive && (/\/stream\//i.test(path) || /mpegts/i.test(url))) {
    return 'video/mp2t';
  }
  return 'application/x-mpegURL';
}

/** 电视设备无法访问指向本机的回环地址，此时不应生成本站代理 URL */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

/** 频道带防盗链 Referer 或自定义 User-Agent 时默认建议经本站代理转发 */
export function needsProxyForCast(
  target: Pick<CastMediaTarget, 'url' | 'referrer' | 'userAgent'>
): boolean {
  return Boolean(resolveLiveReferer(target.url, target.referrer) || target.userAgent);
}

/** 生成传给电视 / 外部播放器的最终播放地址 */
export function buildCastStreamUrl(
  target: CastMediaTarget,
  opts: { mode: CastStreamMode; origin: string; castToken?: string }
): string {
  const { mode, origin, castToken } = opts;
  if (mode === 'direct' || !origin || isLoopbackOrigin(origin) || !castToken) {
    return target.url;
  }
  const base = origin.replace(/\/+$/, '');
  if (target.isLive) {
    const effectiveRef = resolveLiveReferer(target.url, target.referrer);
    let out = `${base}/api/live/stream?url=${encodeURIComponent(target.url)}`;
    if (effectiveRef) out += `&ref=${encodeURIComponent(effectiveRef)}`;
    if (target.userAgent) out += `&ua=${encodeURIComponent(target.userAgent)}`;
    out += `&ct=${encodeURIComponent(castToken)}`;
    return out;
  }
  return `${base}/api/proxy?url=${encodeURIComponent(target.url)}&ct=${encodeURIComponent(castToken)}`;
}

export function detectClientPlatform(ua: string): ClientPlatform {
  const s = ua.toLowerCase();
  if (/iphone|ipad|ipod/.test(s)) return 'ios';
  if (/android/.test(s)) return 'android';
  if (/macintosh|mac os x/.test(s)) return 'mac';
  if (/windows/.test(s)) return 'windows';
  return 'other';
}

/** 生成第三方投屏 / DLNA / 播放器深链（按平台排序，仅允许 http/https 流地址） */
export function buildExternalPlayerLinks(
  streamUrl: string,
  title: string,
  platform: ClientPlatform = 'other'
): ExternalPlayerLink[] {
  let parsed: URL;
  try {
    parsed = new URL(streamUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];

  const encUrl = encodeURIComponent(streamUrl);
  const encTitle = encodeURIComponent(title || 'LibreTV');
  const scheme = parsed.protocol.slice(0, -1);
  const hostAndPath = streamUrl.replace(/^https?:\/\//i, '');

  const wvc: ExternalPlayerLink = {
    id: 'wvc',
    name: 'Web Video Caster',
    href: `wvc-x-callback://open?url=${encUrl}&title=${encTitle}`,
    hint: 'DLNA / Chromecast / Roku',
  };
  const vlc: ExternalPlayerLink = {
    id: 'vlc',
    name: 'VLC',
    href:
      platform === 'ios'
        ? `vlc-x-callback://x-callback-url/stream?url=${encUrl}`
        : `vlc://${streamUrl}`,
    hint: '跨平台播放器',
  };
  const infuse: ExternalPlayerLink = {
    id: 'infuse',
    name: 'Infuse',
    href: `infuse://x-callback-url/play?url=${encUrl}`,
    hint: 'AirPlay / Apple TV',
  };
  const androidIntent: ExternalPlayerLink = {
    id: 'android-intent',
    name: '系统播放器 / DLNA',
    href: `intent://${hostAndPath}#Intent;action=android.intent.action.VIEW;type=video/*;scheme=${scheme};S.title=${encTitle};end`,
    hint: '调用手机投屏应用',
  };
  const iina: ExternalPlayerLink = {
    id: 'iina',
    name: 'IINA',
    href: `iina://weblink?url=${encUrl}`,
    hint: 'macOS 播放器',
  };
  const potplayer: ExternalPlayerLink = {
    id: 'potplayer',
    name: 'PotPlayer',
    href: `potplayer://${streamUrl}`,
    hint: 'Windows 播放器',
  };

  switch (platform) {
    case 'ios':
      return [wvc, infuse, vlc];
    case 'android':
      return [wvc, androidIntent, vlc];
    case 'mac':
      return [iina, infuse, vlc];
    case 'windows':
      return [potplayer, vlc];
    default:
      return [vlc, wvc];
  }
}
