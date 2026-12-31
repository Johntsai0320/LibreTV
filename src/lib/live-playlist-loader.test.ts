import { describe, expect, it, vi } from 'vitest';
import { aggregateLivePlaylists, createConcurrencyLimiter } from './live-playlist-loader';
import type { LiveChannel } from './types';

function makeChannel(overrides: Partial<LiveChannel> & { url: string; name: string }): LiveChannel {
  return {
    id: overrides.url,
    ...overrides,
  };
}

describe('createConcurrencyLimiter', () => {
  it('限制最大并发数并按 FIFO 顺序启动任务', async () => {
    const limiter = createConcurrencyLimiter(2);
    let active = 0;
    let maxActive = 0;
    const startedOrder: number[] = [];
    const resolvers: Array<() => void> = [];

    const tasks = [0, 1, 2, 3].map((id) =>
      limiter.run(
        () =>
          new Promise<number>((resolve) => {
            startedOrder.push(id);
            active++;
            maxActive = Math.max(maxActive, active);
            resolvers.push(() => {
              active--;
              resolve(id);
            });
          })
      )
    );

    const flush = () => new Promise<void>((r) => setTimeout(r, 0));
    await flush();
    expect(startedOrder).toEqual([0, 1]);
    expect(maxActive).toBe(2);

    resolvers.shift()!();
    await flush();
    expect(startedOrder).toEqual([0, 1, 2]);

    resolvers.shift()!();
    await flush();
    expect(startedOrder).toEqual([0, 1, 2, 3]);

    while (resolvers.length > 0) resolvers.shift()!();
    await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3]);
    expect(maxActive).toBe(2);
  });

  it('入队前与排队中 abort 均立即 reject 且不调用任务函数', async () => {
    const limiter = createConcurrencyLimiter(1);
    const preAborted = new AbortController();
    preAborted.abort();
    const neverCalled = vi.fn(async () => 'x');
    await expect(limiter.run(neverCalled, preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(neverCalled).not.toHaveBeenCalled();

    let releaseFirst!: () => void;
    const first = limiter.run(() => new Promise<string>((resolve) => { releaseFirst = () => resolve('first'); }));

    const queuedCtrl = new AbortController();
    const queuedFn = vi.fn(async () => 'queued');
    const queuedPromise = limiter.run(queuedFn, queuedCtrl.signal);

    const thirdFn = vi.fn(async () => 'third');
    const thirdPromise = limiter.run(thirdFn);

    queuedCtrl.abort();
    await expect(queuedPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(queuedFn).not.toHaveBeenCalled();

    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(thirdPromise).resolves.toBe('third');
    expect(thirdFn).toHaveBeenCalledTimes(1);
  });
});

describe('aggregateLivePlaylists', () => {
  it('渐进式合并部分完成结果并去重回填 Referer/UA 且不修改缓存对象', () => {
    const ch1 = makeChannel({ url: 'https://s/1.m3u8', name: 'NHK G', group: '日本' });
    const ch1WithHeaders = makeChannel({
      url: 'https://s/1.m3u8',
      name: 'NHK G dup',
      group: '日本',
      referrer: 'https://mov3.co/',
      userAgent: 'CustomUA/1.0',
    });
    const ch2 = makeChannel({ url: 'https://s/2.m3u8', name: 'TBS', group: '新闻' });

    const sources = [
      { url: 'https://m3u/a', epg: 'https://epg/a' },
      { url: 'https://m3u/b', epg: 'https://epg/b' },
      { url: 'https://m3u/c' },
      { url: 'https://m3u/d' },
    ];
    const states = [
      { data: { channels: [ch1], groups: ['日本'] }, isPending: false, isError: false },
      { data: { channels: [ch1WithHeaders, ch2], groups: ['日本', '新闻'] }, isPending: false, isError: true },
      { data: undefined, isPending: true, isError: false },
      { data: undefined, isPending: false, isError: true },
    ];

    const result = aggregateLivePlaylists(sources, states);
    expect(result.loadedCount).toBe(2);
    expect(result.pendingCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.channels).toHaveLength(2);
    expect(result.channels[0]).toMatchObject({
      url: 'https://s/1.m3u8',
      name: 'NHK G',
      epg: 'https://epg/a',
      sourceUrl: 'https://m3u/a',
      referrer: 'https://mov3.co/',
      userAgent: 'CustomUA/1.0',
    });
    // 原始缓存对象不得被原地修改
    expect(ch1.referrer).toBeUndefined();
    expect(ch1.userAgent).toBeUndefined();
    expect(result.channels[1]).toMatchObject({
      url: 'https://s/2.m3u8',
      epg: 'https://epg/b',
      sourceUrl: 'https://m3u/b',
    });
    expect(result.groups).toHaveLength(2);
  });
});
