import type { LiveChannel, LivePlaylistResponse } from './types';

/** /live 页面并发拉取 M3U 订阅上限：避免 20+ 源瞬间打满浏览器与服务端连接池 */
export const PLAYLIST_FETCH_CONCURRENCY = 6;

const zhCollator = new Intl.Collator('zh');

export interface PlaylistQueryState {
  data?: LivePlaylistResponse;
  isPending: boolean;
  isError: boolean;
}

export interface AggregatedLiveChannel extends LiveChannel {
  epg?: string;
  sourceUrl?: string;
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * FIFO 并发限制器：支持 AbortSignal。
 * 已取消或在排队期间被取消的任务会立即 reject 并移出队列，绝不占用并发槽位。
 */
export function createConcurrencyLimiter(limit: number) {
  const max = Math.max(1, limit);
  let active = 0;
  const queue: Array<() => void> = [];

  const pump = () => {
    while (active < max && queue.length > 0) {
      const next = queue.shift()!;
      next();
    }
  };

  const run = <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortError());

    return new Promise<T>((resolve, reject) => {
      let started = false;
      const onAbort = () => {
        if (started) return;
        const idx = queue.indexOf(start);
        if (idx >= 0) queue.splice(idx, 1);
        reject(abortError());
      };
      const start = () => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        started = true;
        signal?.removeEventListener('abort', onAbort);
        active++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active--;
            pump();
          });
      };

      if (active < max) {
        start();
      } else {
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(start);
      }
    });
  };

  return { run };
}

/**
 * 渐进式聚合多个订阅的查询状态：
 * - 按 sources 顺序合并已就绪的数据并按 URL 去重（后续源带防盗链 Referer/UA 时回填到新克隆对象，不污染缓存）；
 * - loadedCount 统计已有 data 的源，pendingCount / failedCount 仅统计尚未有 data 的源。
 */
export function aggregateLivePlaylists(
  sources: ReadonlyArray<{ url: string; epg?: string }>,
  states: ReadonlyArray<PlaylistQueryState | undefined>
): {
  channels: AggregatedLiveChannel[];
  groups: string[];
  loadedCount: number;
  pendingCount: number;
  failedCount: number;
} {
  const list: AggregatedLiveChannel[] = [];
  const seen = new Map<string, number>();
  const groupSet = new Set<string>();
  let loadedCount = 0;
  let pendingCount = 0;
  let failedCount = 0;

  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const state = states[i];
    if (state?.data) {
      loadedCount++;
      for (const c of state.data.channels) {
        const existingIdx = seen.get(c.url);
        if (existingIdx !== undefined) {
          const existing = list[existingIdx];
          if (!existing.referrer && c.referrer) existing.referrer = c.referrer;
          if (!existing.userAgent && c.userAgent) existing.userAgent = c.userAgent;
          continue;
        }
        seen.set(c.url, list.length);
        list.push({ ...c, epg: source.epg, sourceUrl: source.url });
        if (c.group) groupSet.add(c.group);
      }
    } else if (state?.isError) {
      failedCount++;
    } else if (state?.isPending) {
      pendingCount++;
    }
  }

  const groups = [...groupSet].sort(zhCollator.compare);
  return { channels: list, groups, loadedCount, pendingCount, failedCount };
}
