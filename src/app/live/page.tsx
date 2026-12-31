'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQueries } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { copyToClipboard } from '@/lib/clipboard';
import { loadLivePlaylists, saveLivePlaylist, type LivePlaylistCacheEntry } from '@/lib/db';
import {
  aggregateLivePlaylists,
  createConcurrencyLimiter,
  PLAYLIST_FETCH_CONCURRENCY,
} from '@/lib/live-playlist-loader';
import { Header } from '@/components/header';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
import dynamic from 'next/dynamic';
const LivePlayer = dynamic(() => import('@/components/live-player').then((m) => m.LivePlayer), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" />
    </div>
  ),
});
import { LiveChannelList, type LiveChannelItem } from '@/components/live-channel-list';
import { LiveEpgPanel } from '@/components/live-epg-panel';
import { TvCastBar, TvCastModal } from '@/components/tv-cast-modal';
import { useTvCast } from '@/components/use-tv-cast';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { Spinner } from '@/components/states';
import { useAuth } from '@/components/auth';
import { allLiveSources, useAppStore } from '@/lib/store';
import { qualityLabel } from '@/lib/quality';
import { isLoopbackOrigin, needsProxyForCast, type CastMediaTarget } from '@/lib/tv-cast';
import { parseYouTubeLiveTarget } from '@/lib/youtube';
import type { LiveMediaInfo, LivePlayerHandle } from '@/components/live-player';
import { cn } from '@/lib/utils';
import { SmartImage } from '@/components/smart-image';

/**
 * 直播页：左侧播放器 + 频道信息 + 节目单；右侧频道侧栏。
 * 状态由 URL 驱动（?url=&name=&group=&tvgId=&epg=），支持频道深链与刷新保持。
 * 换台路径：侧栏点击、全局 ↑↓ 键盘、播放器控制条上一台/下一台（全屏可用）。
 * 移动端侧栏为底部抽屉（右下角 FAB 呼出，选中频道后自动收起）。
 */
export default function LivePage() {
  return (
    <Suspense>
      <LiveContent />
    </Suspense>
  );
}

function LiveContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toast } = useToast();
  // 精确订阅所需字段：任何其他 store 变化（如测活写回）不应触发本组件重渲染
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);
  const liveEnvSources = useAppStore((s) => s.liveEnvSources);
  const liveSubscriptions = useAppStore((s) => s.liveSubscriptions);
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const volumeBoost = useAppStore((s) => s.volumeBoost);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const { verified } = useAuth();
  const [copied, setCopied] = useState(false);
  // 移动端频道抽屉开合
  const [listOpen, setListOpen] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<LiveMediaInfo | null>(null);
  const [castOpen, setCastOpen] = useState(false);
  const livePlayerRef = useRef<LivePlayerHandle | null>(null);
  const tvCast = useTvCast({
    enabled: verified,
    onCastStarted: () => livePlayerRef.current?.pause(),
  });
  const [idbCache, setIdbCache] = useState<Record<string, LivePlaylistCacheEntry>>({});
  const [checkedUrls, setCheckedUrls] = useState<ReadonlySet<string>>(() => new Set());
  const requestedIdbRef = useRef(new Set<string>());
  /** 侧栏上报的筛选排序结果（键盘换台沿此列表顺序）；ref 存储，不触发重渲染 */
  const filteredRef = useRef<LiveChannelItem[]>([]);
  /** 当前频道镜像：selectChannel 内读取最近一次播放的频道，用于记录"上一个频道" */
  const currentChannelRef = useRef<LiveChannelItem | undefined>(undefined);
  /** 上一个频道：退格键/按钮一键切回（电视遥控器 back 键习惯） */
  const lastChannelRef = useRef<LiveChannelItem | null>(null);

  // 仅聚合已启用的直播源（设置 → 直播源中的勾选状态）
  const sources = useMemo(() => {
    const selected = new Set(liveSelectedUrls);
    return allLiveSources({ liveEnvSources, liveSubscriptions }).filter((s) => selected.has(s.url));
  }, [liveSelectedUrls, liveEnvSources, liveSubscriptions]);

  const sourceUrls = useMemo(() => sources.map((s) => s.url), [sources]);

  // IndexedDB 本地缓存预读：挂载即与 /api/status 并行启动，跨刷新秒开频道列表
  useEffect(() => {
    const requested = requestedIdbRef.current;
    const unchecked = sourceUrls.filter((u) => !requested.has(u));
    if (unchecked.length === 0) return;
    for (const u of unchecked) requested.add(u);
    let cancelled = false;
    let settled = false;
    void loadLivePlaylists(unchecked).then((entries) => {
      settled = true;
      if (cancelled) return;
      if (Object.keys(entries).length > 0) {
        setIdbCache((prev) => ({ ...prev, ...entries }));
      }
      setCheckedUrls((prev) => {
        const next = new Set(prev);
        for (const u of unchecked) next.add(u);
        return next;
      });
    });
    return () => {
      cancelled = true;
      if (!settled) {
        for (const u of unchecked) requested.delete(u);
      }
    };
  }, [sourceUrls]);

  // 仅在鉴权通过且完成 IDB 预读后才创建对应 query，保证 initialData 生效且新增源不闪动既有列表
  const readySources = useMemo(
    () => (verified ? sources.filter((s) => checkedUrls.has(s.url)) : []),
    [verified, sources, checkedUrls]
  );
  const playlistLimiter = useMemo(() => createConcurrencyLimiter(PLAYLIST_FETCH_CONCURRENCY), []);

  // 按源独立并发拉取（上限 6），先到的订阅先渲染，不再被最慢源整体阻塞
  const playlistQueries = useQueries({
    queries: readySources.map((source) => {
      const cached = idbCache[source.url];
      return {
        queryKey: ['livePlaylist', source.url] as const,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          const playlist = await playlistLimiter.run(
            () => api.livePlaylist(source.url, false, signal),
            signal
          );
          void saveLivePlaylist(source.url, playlist);
          return playlist;
        },
        staleTime: 10 * 60_000,
        retry: 0,
        ...(cached
          ? { initialData: cached.playlist, initialDataUpdatedAt: cached.updatedAt }
          : {}),
      };
    }),
  });

  const { channels, groups, loadedCount, pendingCount, failedCount } = useMemo(
    () => aggregateLivePlaylists(readySources, playlistQueries),
    [readySources, playlistQueries]
  );
  const uncheckedCount = Math.max(0, sources.length - readySources.length);
  const remainingCount = pendingCount + uncheckedCount;
  const isInitialLoading = sources.length > 0 && channels.length === 0 && remainingCount > 0;
  const isLoadingMore = channels.length > 0 && remainingCount > 0;

  // 当前频道：优先取列表内完整对象（含台标），否则由 URL 参数重建
  const currentUrl = searchParams.get('url') || '';
  // 仅订阅当前频道的测活/画质记录，避免批量测活时整页重渲染
  const currentProbe = useAppStore((s) => (currentUrl ? s.liveProbeResults[currentUrl] : undefined));
  const currentChannel = useMemo(() => {
    const found = channels.find((c) => c.url === currentUrl);
    if (found) return found;
    if (!currentUrl) return undefined;
    return {
      id: searchParams.get('tvgId') || currentUrl,
      url: currentUrl,
      name: searchParams.get('name') || '未知频道',
      group: searchParams.get('group') || undefined,
      tvgId: searchParams.get('tvgId') || undefined,
      epg: searchParams.get('epg') || undefined,
      referrer: searchParams.get('ref') || undefined,
      userAgent: searchParams.get('ua') || undefined,
    } as LiveChannelItem;
  }, [channels, currentUrl, searchParams]);

  useEffect(() => {
    setLogoFailed(false);
  }, [currentChannel?.url]);
  useEffect(() => {
    setMediaInfo(null);
  }, [currentUrl]);
  useEffect(() => {
    currentChannelRef.current = currentChannel;
  }, [currentChannel]);

  const handleMediaInfo = useCallback((info: LiveMediaInfo | null) => {
    setMediaInfo(info);
    if (info && info.height > 0 && currentChannelRef.current?.url) {
      useAppStore.getState().recordLivePlaybackQuality(currentChannelRef.current.url, info.width, info.height);
    }
  }, []);

  const handlePlayerHandle = useCallback((handle: LivePlayerHandle | null) => {
    livePlayerRef.current = handle;
  }, []);

  const castTarget = useMemo<CastMediaTarget | null>(() => {
    if (!currentChannel) return null;
    const yt = parseYouTubeLiveTarget(currentChannel.url);
    return {
      url: currentChannel.url,
      title: currentChannel.name,
      subtitle: currentChannel.group,
      poster: currentChannel.logo,
      isLive: true,
      referrer: currentChannel.referrer,
      userAgent: currentChannel.userAgent,
      isYouTube: Boolean(yt),
      youtubeWatchUrl: yt && 'watchUrl' in yt ? yt.watchUrl : undefined,
    };
  }, [currentChannel]);

  // 已连接电视时换台自动同步到电视
  useEffect(() => {
    if (!tvCast.connected || !castTarget) return;
    if (castTarget.url === tvCast.castingUrl) return;
    if (castTarget.isYouTube) {
      toast('此频道为 YouTube 直播，请在 YouTube App 中投屏', 'info');
      return;
    }
    const isLoopback = typeof window !== 'undefined' ? isLoopbackOrigin(window.location.origin) : false;
    const mode = needsProxyForCast(castTarget) && !isLoopback ? 'proxy' : 'direct';
    void tvCast.loadOnConnectedTv(castTarget, mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [castTarget?.url, tvCast.connected]);

  const selectChannel = useCallback(
    (c: LiveChannelItem) => {
      const cur = currentChannelRef.current;
      if (cur && cur.url !== c.url) lastChannelRef.current = cur;
      const sp = new URLSearchParams({ url: c.url, name: c.name });
      if (c.group) sp.set('group', c.group);
      if (c.tvgId) sp.set('tvgId', c.tvgId);
      if (c.epg) sp.set('epg', c.epg);
      if (c.referrer) sp.set('ref', c.referrer);
      if (c.userAgent) sp.set('ua', c.userAgent);
      router.replace(`/live?${sp.toString()}`, { scroll: false });
      useAppStore.getState().addLiveRecent({
        url: c.url,
        name: c.name,
        logo: c.logo,
        group: c.group,
        tvgId: c.tvgId,
        epg: c.epg,
        sourceUrl: c.sourceUrl,
        referrer: c.referrer,
        userAgent: c.userAgent,
      });
    },
    [router]
  );

  const handleFilteredChange = useCallback((list: LiveChannelItem[]) => {
    filteredRef.current = list;
  }, []);

  /** 沿侧栏当前筛选排序的列表顺序切上一台/下一台（循环） */
  const switchChannelByOffset = useCallback(
    (delta: 1 | -1) => {
      const list = filteredRef.current;
      if (list.length === 0) return;
      const nowUrl = new URLSearchParams(window.location.search).get('url') || '';
      const idx = list.findIndex((c) => c.url === nowUrl);
      const next =
        idx === -1 ? (delta === 1 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
      selectChannel(list[next]);
    },
    [selectChannel]
  );

  const goPrevChannel = useCallback(() => switchChannelByOffset(-1), [switchChannelByOffset]);
  const goNextChannel = useCallback(() => switchChannelByOffset(1), [switchChannelByOffset]);

  /** 切回上一个频道（Backspace / 信息条按钮） */
  const backToPrevChannel = useCallback(() => {
    const prev = lastChannelRef.current;
    if (!prev) return;
    lastChannelRef.current = null;
    selectChannel(prev);
  }, [selectChannel]);

  // 全局键盘：↑↓ 直接切台，Backspace 切回上一个频道。
  // 输入框/列表光标导航场景让位（列表聚焦时由列表内 ↑↓ 管理光标）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isChannelKey = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Backspace';
      if (!isChannelKey) return;
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.closest('[data-channel-list]')) return;
      }
      e.preventDefault();
      if (e.key === 'Backspace') backToPrevChannel();
      else switchChannelByOffset(e.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [switchChannelByOffset, backToPrevChannel]);

  const handleSelect = useCallback(
    (c: LiveChannelItem) => {
      selectChannel(c);
      // 移动端抽屉：选中即收起
      setListOpen(false);
    },
    [selectChannel]
  );

  if (!verified) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-faint text-sm">等待访问验证...</p>
        </div>
      </div>
    );
  }

  const logo = currentChannel?.logo;
  const isFavorite = currentChannel ? liveFavorites.includes(currentChannel.url) : false;
  const displayHeight = mediaInfo?.height ?? (currentProbe?.ok ? currentProbe.height : undefined);
  const displayWidth = mediaInfo?.width ?? (currentProbe?.ok ? currentProbe.width : undefined);
  const tierHeight = displayWidth && displayHeight ? Math.min(displayWidth, displayHeight) : displayHeight;
  const qualityText = qualityLabel(tierHeight);
  const displayCodec = mediaInfo?.codec || (currentProbe?.ok ? currentProbe.codec : undefined);
  const isHevc = Boolean(displayCodec && /hvc1|hev1|hevc/i.test(displayCodec));
  const bitrateText = mediaInfo?.bitrate
    ? mediaInfo.bitrate >= 1_000_000
      ? `${(mediaInfo.bitrate / 1_000_000).toFixed(1)} Mbps`
      : `${Math.round(mediaInfo.bitrate / 1000)} kbps`
    : currentProbe?.ok && currentProbe.kbps
      ? currentProbe.kbps >= 1000
        ? `${(currentProbe.kbps / 1000).toFixed(1)} Mbps`
        : `${currentProbe.kbps} kbps`
      : '';
  const specParts = [
    displayWidth && displayHeight ? `${displayWidth}×${displayHeight}` : '',
    mediaInfo?.fps ? `${Math.round(mediaInfo.fps)}fps` : '',
    bitrateText,
  ].filter(Boolean);
  const qualityTitle = `${mediaInfo?.height || currentProbe?.qualityFrom === 'play' ? '实测画质' : '探测画质'}：${[qualityText, ...specParts].filter(Boolean).join(' · ')}`;

  return (
    <div className="min-h-screen flex flex-col">
      <Header showSearch />
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
          {/* 主栏：播放器 + 信息条 + 节目单 */}
          <div className="min-w-0">
            <div className="aspect-video bg-black rounded-lg overflow-hidden">
              {currentUrl ? (
                <LivePlayer
                  url={currentUrl}
                  title={currentChannel?.name || '直播'}
                  referrer={currentChannel?.referrer}
                  userAgent={currentChannel?.userAgent}
                  onPrevChannel={goPrevChannel}
                  onNextChannel={goNextChannel}
                  volumeBoost={volumeBoost}
                  onMediaInfo={handleMediaInfo}
                  onCast={() => setCastOpen(true)}
                  onPlayerHandle={handlePlayerHandle}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-black">
                  <span className="live-dot" />
                  <p className="text-white/60 text-sm">
                    {sources.length === 0
                      ? liveEnvSources.length + liveSubscriptions.length > 0
                        ? '所有直播源均已停用，请在设置中勾选启用'
                        : '请先在设置中添加直播源（M3U 订阅）'
                      : isInitialLoading
                        ? '频道列表加载中...'
                        : '从右侧选择一个频道开始观看'}
                  </p>
                </div>
              )}
            </div>
            <TvCastBar cast={tvCast} isLive onOpenModal={() => setCastOpen(true)} />

            {/* 频道信息条 */}
            {currentChannel && (
              <div className="bg-surface-raised border border-line rounded-lg p-3 mt-3 flex items-center gap-3">
                <div className="w-10 h-10 shrink-0 rounded bg-chip flex items-center justify-center overflow-hidden">
                  {logo && !logoFailed ? (
                    <SmartImage
                      url={logo}
                      mode={imageProxyMode}
                      customProxy={customImageProxy}
                      alt=""
                      className="w-full h-full object-contain"
                      onExhausted={() => setLogoFailed(true)}
                    />
                  ) : (
                    <span className="text-xs text-faint">{currentChannel.name.slice(0, 1)}</span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="live-dot shrink-0" />
                    <h1 className="text-sm font-semibold text-content truncate">{currentChannel.name}</h1>
                    {qualityText && (
                      <span
                        data-live-quality-badge
                        className={cn(
                          'tag shrink-0 tabular-nums font-medium',
                          (tierHeight ?? 0) >= 1080
                            ? 'bg-accent/15 text-accent'
                            : (tierHeight ?? 0) >= 480
                              ? 'bg-chip text-muted'
                              : 'bg-chip text-faint'
                        )}
                        title={qualityTitle}
                      >
                        {qualityText}
                      </span>
                    )}
                    {isHevc && (
                      <span
                        className="tag shrink-0 bg-warning/15 text-warning font-medium"
                        title="H.265 编码：Chromium 内核通常无法解码，建议用 Edge/Safari"
                      >
                        H.265
                      </span>
                    )}
                    {currentChannel.group && (
                      <span className="tag bg-chip text-faint shrink-0 hidden sm:inline-flex">
                        {currentChannel.group}
                      </span>
                    )}
                  </div>
                  {/* 手机上不展示完整流地址：占宽且无信息价值，横屏/桌面再显示 */}
                  <div className="hidden sm:flex items-center gap-2 text-xs text-faint mt-0.5 min-w-0">
                    {specParts.length > 0 && (
                      <>
                        <span className="text-muted tabular-nums shrink-0">{specParts.join(' · ')}</span>
                        <span className="shrink-0">·</span>
                      </>
                    )}
                    <p className="truncate min-w-0">{currentChannel.url}</p>
                  </div>
                  {(currentChannel.group || specParts.length > 0) && (
                    <p className="text-xs text-faint truncate mt-0.5 sm:hidden tabular-nums">
                      {[currentChannel.group, specParts.join(' · ')].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    className={cn(
                      'rounded-md p-2 transition-colors',
                      lastChannelRef.current
                        ? 'text-muted hover:text-accent hover:bg-hover'
                        : 'text-faint/40 cursor-default'
                    )}
                    aria-label="上一个频道"
                    title={lastChannelRef.current ? `上一个频道：${lastChannelRef.current.name}（Backspace）` : '暂无上一个频道'}
                    onClick={backToPrevChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M9 15L4 10l5-5m-5 5h10.5a5.5 5.5 0 015.5 5.5V17"
                      />
                    </svg>
                  </button>
                  <button
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="上一台"
                    title="上一台（↑）"
                    onClick={goPrevChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11 19l-7-7 7-7m8 14l-7-7 7-7"
                      />
                    </svg>
                  </button>
                  <button
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="下一台"
                    title="下一台（↓）"
                    onClick={goNextChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M13 5l7 7-7 7M5 5l7 7-7 7"
                      />
                    </svg>
                  </button>
                  <button
                    className={cn(
                      'rounded-md p-2 transition-colors',
                      isFavorite ? 'text-warning' : 'text-muted hover:text-warning hover:bg-hover'
                    )}
                    aria-label={isFavorite ? '取消收藏' : '收藏'}
                    title={isFavorite ? '取消收藏' : '收藏'}
                    onClick={() => useAppStore.getState().toggleLiveFavorite(currentChannel.url)}
                  >
                    <svg
                      className="w-4 h-4"
                      fill={isFavorite ? 'currentColor' : 'none'}
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className={cn(
                      'rounded-md p-2 transition-colors',
                      tvCast.connected
                        ? 'text-accent bg-accent/10'
                        : 'text-muted hover:text-accent hover:bg-hover'
                    )}
                    aria-label="投屏到电视"
                    title={tvCast.connected ? `正在投屏至 ${tvCast.deviceName || '电视'}` : '投屏到电视'}
                    onClick={() => setCastOpen(true)}
                  >
                    <Icon name="cast" className="w-4 h-4" />
                  </button>
                  <button
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="复制播放地址"
                    title="复制播放地址"
                    onClick={async () => {
                      const ok = await copyToClipboard(currentChannel.url);
                      if (ok) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }
                    }}
                  >
                    {copied ? (
                      <span className="text-[10px] text-success">已复制</span>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h8a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3"
                        />
                      </svg>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* 节目单 */}
            {currentChannel && (
              <section className="bg-surface-raised border border-line rounded-lg p-3 mt-3">
                <h2 className="text-sm font-semibold text-content mb-2.5">节目单</h2>
                <LiveEpgPanel epgUrl={currentChannel.epg} tvgId={currentChannel.tvgId} />
              </section>
            )}
          </div>

          {/* 移动端抽屉遮罩 */}
          {listOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/50 lg:hidden"
              aria-hidden="true"
              onClick={() => setListOpen(false)}
            />
          )}

          {/* 侧栏：桌面常驻 sticky；移动端底部抽屉 */}
          <aside
            className={cn(
              'bg-surface-raised border border-line flex-col overflow-hidden',
              'fixed inset-x-0 bottom-0 z-40 h-[75vh] rounded-t-2xl shadow-2xl',
              listOpen ? 'flex' : 'hidden',
              'lg:sticky lg:top-20 lg:flex lg:h-[calc(100vh-6.5rem)] lg:rounded-xl lg:shadow-none'
            )}
          >
            {/* 抽屉把手栏（仅移动端） */}
            <div className="flex items-center justify-between px-3 pt-3 pb-1 shrink-0 lg:hidden">
              <span className="text-sm font-semibold text-content">频道列表</span>
              <button
                className="rounded-md p-1.5 text-muted hover:text-content hover:bg-hover transition-colors"
                aria-label="关闭频道列表"
                onClick={() => setListOpen(false)}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="flex-1 min-h-0 flex flex-col">
              {isInitialLoading ? (
                <div className="flex-1 flex items-center justify-center">
                  <Spinner size="lg" />
                </div>
              ) : (
                <LiveChannelList
                  channels={channels}
                  groups={groups}
                  currentUrl={currentUrl}
                  onSelect={handleSelect}
                  onFilteredChange={handleFilteredChange}
                />
              )}
              {(isLoadingMore || failedCount > 0 || sources.length === 0) && (
                <p className="text-[10px] text-faint px-3 py-1.5 border-t border-line shrink-0">
                  {sources.length === 0
                    ? liveEnvSources.length + liveSubscriptions.length > 0
                      ? '所有直播源均已停用，请在设置中勾选启用'
                      : '暂无直播源，请在设置 → 直播源中添加'
                    : isLoadingMore
                      ? `正在加载订阅 ${loadedCount}/${sources.length}…${failedCount > 0 ? `（${failedCount} 个失败）` : ''}`
                      : `${failedCount} 个订阅拉取失败 · 共 ${sources.length} 个已启用源`}
                </p>
              )}
            </div>
          </aside>
        </div>

        {/* 移动端呼出频道列表的悬浮按钮 */}
        {!listOpen && channels.length > 0 && (
          <button
            className="fixed bottom-4 right-4 z-30 flex items-center gap-1.5 rounded-full bg-accent px-4 py-2.5 text-sm text-on-accent shadow-lg lg:hidden"
            onClick={() => setListOpen(true)}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 6h16M4 12h16M4 18h16"
              />
            </svg>
            频道
          </button>
        )}
      </main>

      {castOpen && castTarget && (
        <TvCastModal
          open={castOpen}
          onClose={() => setCastOpen(false)}
          target={castTarget}
          cast={tvCast}
          getVideoElement={() => livePlayerRef.current?.getVideoElement() ?? null}
        />
      )}
    </div>
  );
}
