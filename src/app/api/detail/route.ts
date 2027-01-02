import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from '@/lib/cms-parser';
import { fetchUpstream, getOrFetchCached, isSSRFBlockedError } from '@/lib/fetch-utils';
import { readTextWithLimit } from '@/lib/response-limit';
import { isValidProxyUrl } from '@/lib/ssrf';
import type { SourceConfig, VideoDetail } from '@/lib/types';

export const runtime = 'nodejs';

/** 详情结果短缓存：换源测速/多人观看同一影片时避免重复打上游 */
const DETAIL_CACHE_TTL = 60 * 1000;
const MAX_DETAIL_HTML_BYTES = 5 * 1024 * 1024;

function parseSource(raw: string | null): SourceConfig | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as SourceConfig;
    if (!obj || !/^https?:\/\//.test(obj.url || '')) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * 视频详情：优先走列表接口 ?ac=videolist&ids=，
 * 拿不到播放地址时（部分源需要爬详情页）降级到 detail 页 HTML 提取。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const source = parseSource(url.searchParams.get('source'));
  const baseUrl = (url.searchParams.get('baseUrl') || '').trim(); // 可选：详情页根地址

  if (!id || !/^[\w-]+$/.test(id)) {
    return NextResponse.json({ error: '无效的视频ID' }, { status: 400 });
  }
  if (!source) {
    return NextResponse.json({ error: '无效的点播源配置' }, { status: 400 });
  }

  try {
    // 详情页根地址：显式 detail 优先，其次 baseUrl 参数，最后用接口地址的 origin 推导
    // （Apple CMS 的详情页通常与接口同域）。脏 URL 会让 new URL 抛错，由外层 catch 兜底
    const detailRoot = (source.detail || baseUrl || new URL(source.url).origin).replace(/\/+$/, '');
    // 先做同步字面量 SSRF 校验（零 DNS 开销），实际出网由 fetchUpstream 逐跳与连接级校验兜底
    if (!isValidProxyUrl(source.url)) {
      return NextResponse.json({ error: '目标地址不在允许范围内（仅支持公网 http/https）' }, { status: 400 });
    }

    const cacheKey = `detail:${source.url}|${detailRoot}|${id}`;
    const resolved = await getOrFetchCached<VideoDetail | null>(
      cacheKey,
      DETAIL_CACHE_TTL,
      async () => {
        let found: VideoDetail | null = null;

        // 1) 标准列表接口
        const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
        const res = await fetchUpstream(api, { timeoutMs: 10000, headers: cmsRequestHeaders() });
        if (res.ok) {
          const data = await res.json();
          try {
            const detail = parseDetail(data, source);
            if (detail.episodes.length > 0) {
              found = detail;
            }
            // 有详情但无播放地址 → 继续尝试详情页
          } catch {
            // 列表接口无内容 → 继续尝试详情页
          }
        }

        // 2) 详情页 HTML 提取
        if (!found && /^https?:\/\//.test(detailRoot)) {
          if (!isValidProxyUrl(detailRoot)) {
            throw Object.assign(new Error('目标地址不在允许范围内（仅支持公网 http/https）'), {
              code: 'ERR_SSRF_BLOCKED',
            });
          }
          const detailUrl = `${detailRoot}/index.php/vod/detail/id/${id}.html`;
          const detailRes = await fetchUpstream(detailUrl, {
            timeoutMs: 10000,
            headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
          });
          if (detailRes.ok) {
            const html = await readTextWithLimit(detailRes, MAX_DETAIL_HTML_BYTES, '详情页 HTML');
            found = parseDetailPageHtml(html, source);
          }
        }

        return found && found.episodes.length > 0 ? found : null;
      },
      (v) => v !== null
    );

    if (!resolved) {
      return NextResponse.json({ error: '未找到播放资源' }, { status: 404 });
    }
    return NextResponse.json(resolved);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取详情失败' },
      { status: isSSRFBlockedError(err) ? 400 : 502 }
    );
  }
}
