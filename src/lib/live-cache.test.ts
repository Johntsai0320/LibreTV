import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLiveCache, getLiveCache, getLiveCacheEntry, setLiveCache } from './live-cache';

describe('live-cache', () => {
  beforeEach(() => {
    clearLiveCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('可同时容纳超过 26 个直播源而不发生淘汰抖动', () => {
    for (let i = 0; i < 40; i++) {
      setLiveCache(`live:playlist:${i}`, { idx: i }, 60_000, 1024);
    }
    for (let i = 0; i < 40; i++) {
      expect(getLiveCache<{ idx: number }>(`live:playlist:${i}`)).toEqual({ idx: i });
    }
  });

  it('支持 fresh / stale / hard-expired 状态转换且 getLiveCache 不提前删除 stale 条目', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    setLiveCache('swr-key', { v: 1 }, 10_000, 1024, 60_000);

    // fresh 阶段
    expect(getLiveCache('swr-key')).toEqual({ v: 1 });
    expect(getLiveCacheEntry('swr-key')).toEqual({ value: { v: 1 }, fresh: true });

    // stale 阶段（超过 10s，未超过 60s）
    vi.advanceTimersByTime(15_000);
    expect(getLiveCache('swr-key')).toBeUndefined();
    expect(getLiveCacheEntry('swr-key')).toEqual({ value: { v: 1 }, fresh: false });

    // 超过 staleUntil（60s）后彻底失效并删除
    vi.advanceTimersByTime(50_000);
    expect(getLiveCacheEntry('swr-key')).toBeUndefined();
    expect(getLiveCache('swr-key')).toBeUndefined();
  });

  it('更新已有 key 时刷新其位置且不会误淘汰其他条目', () => {
    for (let i = 0; i < 100; i++) {
      setLiveCache(`k:${i}`, i, 60_000, 1024);
    }
    // 更新最旧的 k:0 应移至最新位置，不挤占 k:1..k:99
    setLiveCache('k:0', 999, 60_000, 1024);
    for (let i = 1; i < 100; i++) {
      expect(getLiveCache(`k:${i}`)).toBe(i);
    }
    expect(getLiveCache('k:0')).toBe(999);

    // 再写入新 key 时，被淘汰的应是 k:1 而非已刷新的 k:0
    setLiveCache('k:new', 'new', 60_000, 1024);
    expect(getLiveCache('k:1')).toBeUndefined();
    expect(getLiveCache('k:0')).toBe(999);
    expect(getLiveCache('k:new')).toBe('new');
  });
});
