/**
 * 直播流默认防盗链请求头推断（单源真理：供 M3U 解析、播放器、流代理、测活共用）。
 *
 * 部分公开 M3U 播放列表（如 Free-TV/IPTV 的日本频道列表）收录了严格校验 Referer
 * 的子域源，但未在播放列表里附带 `#EXTVLCOPT:http-referrer=`。缺失 Referer 时，
 * 浏览器直连会因 CORS 失败，服务端代理与测活也会拿到 403。
 *
 * 域名一律精确后缀匹配，避免 `evil-mov3.co` 一类伪造域误命中。
 */

function isHostOrSubdomain(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

/** 根据已知直播流域名推断所需的默认 Referer；未命中返回 undefined */
export function inferDefaultLiveReferer(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  // mov3.co 系列日本地上波源（nhk4/ntv5/tvasahi/tbs5/tvtokyo/fujitv4.mov3.co）
  // 严格校验 Referer 为根域 https://mov3.co/，连同子域自身 origin 都会返回 403。
  if (isHostOrSubdomain(host, 'mov3.co')) {
    return 'https://mov3.co/';
  }
  return undefined;
}

/** 合并显式指定的 Referer 与按域名推断的默认 Referer（显式配置优先） */
export function resolveLiveReferer(url: string, explicitReferer?: string): string | undefined {
  return explicitReferer || inferDefaultLiveReferer(url);
}
