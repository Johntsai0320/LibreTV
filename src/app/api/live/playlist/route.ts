import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkLiveUrlAllowed } from '@/lib/ssrf';
import { fetchUpstream } from '@/lib/fetch-utils';
import { getLiveCacheEntry, setLiveCache } from '@/lib/live-cache';
import { parseM3u } from '@/lib/m3u-parser';
import { readTextWithLimit } from '@/lib/response-limit';
import type { LivePlaylistResponse } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CACHE_TTL_MS = 10 * 60 * 1000;
const STALE_TTL_MS = 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;
const MAX_PLAYLIST_BYTES = 20 * 1024 * 1024;
const zhCollator = new Intl.Collator('zh');
const inflight = new Map<string, Promise<LivePlaylistResponse>>();

function cacheKey(url: string): string {
  return `live:playlist:${url}`;
}

function extractPlaylistName(content: string): string | undefined {
  const m = content.match(/^#PLAYLIST:(.+)$/m);
  const name = m?.[1]?.trim();
  return name || undefined;
}

/** 拉取、解析并写入服务端缓存；非强制请求按 URL 合并在途 Promise，避免并发重复拉上游 */
function fetchAndCachePlaylist(url: string, bypassInflight = false): Promise<LivePlaylistResponse> {
  if (!bypassInflight) {
    const existing = inflight.get(url);
    if (existing) return existing;
  }

  const task = (async () => {
    // allowPrivate：与直播流代理同一把尺子，LIVE_ALLOW_PRIVATE=1 时自建内网 IPTV 订阅才能拉通。
    // 此前漏传该参数，fetchUpstream 的逐跳校验会回落到点播侧 checkUpstreamAllowed，
    // 内网订阅源在第一跳即被判为「目标地址不在允许范围内」，导致直播源无法添加/启用。
    const res = await fetchUpstream(url, {
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      retries: 0,
      allowPrivate: true,
    });
    if (!res.ok) {
      throw new Error(`订阅地址请求失败: ${res.status}`);
    }
    const text = await readTextWithLimit(res, MAX_PLAYLIST_BYTES, '直播订阅列表');
    const channels = parseM3u(text, url);
    const groups = [...new Set(channels.map((c) => c.group).filter((g): g is string => Boolean(g)))].sort(
      zhCollator.compare
    );
    const playlist: LivePlaylistResponse = { name: extractPlaylistName(text), channels, groups };
    setLiveCache(cacheKey(url), playlist, CACHE_TTL_MS, text.length, STALE_TTL_MS);
    return playlist;
  })();

  if (!bypassInflight) {
    inflight.set(url, task);
    task
      .finally(() => {
        if (inflight.get(url) === task) inflight.delete(url);
      })
      .catch(() => {});
  }

  return task;
}

/** 反序列化为 M3U 文本（订阅导出用） */
function toM3uText(playlist: LivePlaylistResponse): string {
  const esc = (s: string) => s.replace(/"/g, "'");
  const lines = ['#EXTM3U'];
  if (playlist.name) lines.push(`#PLAYLIST:${playlist.name}`);
  for (const c of playlist.channels) {
    const attrs = [
      `tvg-id="${esc(c.tvgId || c.id)}"`,
      c.rawName ? `tvg-name="${esc(c.rawName)}"` : '',
      c.logo ? `tvg-logo="${esc(c.logo)}"` : '',
      `group-title="${esc(c.group || '')}"`,
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(`#EXTINF:-1 ${attrs},${c.name}`);
    if (c.referrer) lines.push(`#EXTVLCOPT:http-referrer=${c.referrer}`);
    if (c.userAgent) lines.push(`#EXTVLCOPT:http-user-agent=${c.userAgent}`);
    lines.push(c.url);
  }
  return lines.join('\n');
}

/**
 * 拉取并解析 M3U 直播订阅。
 * GET /api/live/playlist?url=<m3u>&force=1&format=json|m3u
 * - 服务端缓存 10 分钟新鲜 / 60 分钟 SWR 兜底，force=1 跳过缓存与在途合并强制刷新；
 * - format=m3u 返回解析后的标准 M3U 文本（订阅导出）。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const url = sp.get('url')?.trim();
  if (!url) return jsonError('缺少 url 参数', 400);
  const format = sp.get('format') || 'json';
  const force = sp.get('force') === '1';

  // 直播专用校验：默认拒绝内网，部署者可设 LIVE_ALLOW_PRIVATE=1 放行自建 IPTV
  const verdict = await checkLiveUrlAllowed(url);
  if (!verdict.ok) return jsonError(verdict.reason, 403);

  // 直播专用缓存：数千频道的播放列表 JSON 不与豆瓣等热点数据共池（通用缓存超限会整体 clear）
  let playlist: LivePlaylistResponse;
  if (!force) {
    const cached = getLiveCacheEntry<LivePlaylistResponse>(cacheKey(url));
    if (cached?.fresh) {
      playlist = cached.value;
    } else if (cached) {
      playlist = cached.value;
      // SWR：立即返回过期缓存，后台异步刷新（失败静默保留旧缓存）
      void fetchAndCachePlaylist(url).catch(() => {});
    } else {
      try {
        playlist = await fetchAndCachePlaylist(url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '未知错误';
        return jsonError(msg.startsWith('订阅地址请求失败:') ? msg : `订阅地址请求失败: ${msg}`, 502);
      }
    }
  } else {
    try {
      playlist = await fetchAndCachePlaylist(url, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '未知错误';
      return jsonError(msg.startsWith('订阅地址请求失败:') ? msg : `订阅地址请求失败: ${msg}`, 502);
    }
  }

  if (format === 'm3u') {
    return new NextResponse(toM3uText(playlist), {
      headers: {
        'Content-Type': 'audio/x-mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  return NextResponse.json(playlist, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
