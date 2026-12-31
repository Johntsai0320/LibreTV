/**
 * 直播模块专用的大对象 TTL 缓存（EPG 节目单等）。
 *
 * 刻意不复用 fetch-utils.ts 的通用缓存：其条目数超限时会整体 clear()，
 * 一个几十 MB 的 EPG 条目即可连带清掉豆瓣推荐等热点数据。
 * 这里独立实例 + 按字节数与条目数双重上限，超限逐出最旧条目。
 */

interface Entry {
  value: unknown;
  expiresAt: number;
  /** 过期后仍可作为 SWR 兜底返回的硬截止时间（未指定 staleTtlMs 时等于 expiresAt） */
  staleUntil: number;
  /** 估算字节数（sizeHint 或保守估计） */
  bytes: number;
}

const MAX_ENTRIES = 100;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024; // 256MB

const store = new Map<string, Entry>();

export function getLiveCacheEntry<T>(key: string): { value: T; fresh: boolean } | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  const now = Date.now();
  if (now > entry.staleUntil) {
    store.delete(key);
    return undefined;
  }
  return { value: entry.value as T, fresh: now <= entry.expiresAt };
}

export function getLiveCache<T>(key: string): T | undefined {
  const hit = getLiveCacheEntry<T>(key);
  return hit?.fresh ? hit.value : undefined;
}

export function setLiveCache(
  key: string,
  value: unknown,
  ttlMs: number,
  sizeHint?: number,
  staleTtlMs?: number
): void {
  const now = Date.now();
  const bytes = Math.max(sizeHint ?? 0, 64 * 1024);

  // 先删除同 key：更新已有条目时移到最新位置，且不会挤占无关条目名额
  store.delete(key);

  // 先清理已彻底过期（超过 staleUntil）的条目
  for (const [k, v] of store) {
    if (now > v.staleUntil) store.delete(k);
  }

  // 容量上限：逐出最旧写入的条目（Map 迭代序即插入序）
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  let total = 0;
  for (const v of store.values()) total += v.bytes;
  while (total + bytes > MAX_TOTAL_BYTES && store.size > 0) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    total -= store.get(oldest)!.bytes;
    store.delete(oldest);
  }

  const expiresAt = now + ttlMs;
  const staleUntil = now + Math.max(ttlMs, staleTtlMs ?? ttlMs);
  store.set(key, { value, expiresAt, staleUntil, bytes });
}

export function clearLiveCache(): void {
  store.clear();
}
