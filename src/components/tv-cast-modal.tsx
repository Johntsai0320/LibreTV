'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { copyToClipboard } from '@/lib/clipboard';
import {
  buildExternalPlayerLinks,
  detectClientPlatform,
  isLoopbackOrigin,
  needsProxyForCast,
  type CastMediaTarget,
  type CastStreamMode,
} from '@/lib/tv-cast';
import { cn, formatTime } from '@/lib/utils';
import { Icon } from './icon';
import { useFocusTrap } from './use-focus-trap';
import type { TvCastHandle } from './use-tv-cast';

function castStatusLabel(state: TvCastHandle['mediaState']): string {
  switch (state) {
    case 'PLAYING':
      return '播放中';
    case 'PAUSED':
      return '已暂停';
    case 'BUFFERING':
      return '缓冲中';
    default:
      return '已连接';
  }
}

/** 投屏连接中展示在播放器下方的迷你遥控条 */
export function TvCastBar({
  cast,
  isLive,
  onOpenModal,
}: {
  cast: TvCastHandle;
  isLive: boolean;
  onOpenModal: () => void;
}) {
  if (!cast.connected) return null;
  const paused = cast.mediaState === 'PAUSED' || cast.mediaState === 'IDLE';

  return (
    <div className="bg-surface-raised border border-accent/30 rounded-lg px-3 py-2.5 mt-3 flex flex-wrap items-center gap-2.5">
      <div className="flex items-center gap-2 min-w-0">
        <span className="w-2 h-2 rounded-full bg-accent animate-pulse shrink-0" />
        <span className="text-xs font-medium text-content truncate">
          正在投屏至 {cast.deviceName || '电视'}
        </span>
        <span className="tag bg-accent/15 text-accent shrink-0">{castStatusLabel(cast.mediaState)}</span>
      </div>

      <div className="flex items-center gap-1.5 ml-auto flex-wrap">
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={cast.togglePlayPause}
          aria-label={paused ? '继续播放' : '暂停'}
        >
          {paused ? '播放' : '暂停'}
        </button>

        <button
          type="button"
          className="btn-ghost btn-sm hidden sm:inline-flex"
          onClick={cast.toggleMute}
          aria-label={cast.muted ? '取消静音' : '静音'}
        >
          {cast.muted ? '取消静音' : '静音'}
        </button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={cast.muted ? 0 : cast.volume}
          onChange={(e) => cast.setVolume(Number(e.target.value))}
          aria-label="电视音量"
          className="hidden sm:block w-20 accent-accent cursor-pointer"
        />

        <button type="button" className="btn-ghost btn-sm" onClick={onOpenModal}>
          投屏选项
        </button>
        <button
          type="button"
          className="btn-ghost btn-sm text-danger hover:text-danger"
          onClick={cast.stopCasting}
        >
          断开
        </button>
      </div>

      {!isLive && cast.duration > 0 && (
        <div className="w-full flex items-center gap-2 text-[11px] text-faint tabular-nums pt-0.5">
          <span>{formatTime(cast.currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.floor(cast.duration)}
            step={1}
            value={Math.min(Math.floor(cast.currentTime), Math.floor(cast.duration))}
            onChange={(e) => cast.seek(Number(e.target.value))}
            aria-label="投屏播放进度"
            className="flex-1 accent-accent cursor-pointer"
          />
          <span>{formatTime(cast.duration)}</span>
        </div>
      )}
    </div>
  );
}

/** 投屏到电视弹窗：支持 Google Cast / AirPlay / 原生投屏 / 外部 DLNA 播放器与复制流地址 */
export function TvCastModal({
  open,
  onClose,
  target,
  cast,
  getVideoElement,
  getStartTime,
}: {
  open: boolean;
  onClose: () => void;
  target: CastMediaTarget;
  cast: TvCastHandle;
  getVideoElement: () => HTMLVideoElement | null;
  getStartTime?: () => number;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [resolvingUrl, setResolvingUrl] = useState(false);
  const [resolvedUrl, setResolvedUrl] = useState(target.url);

  const isLoopback = typeof window !== 'undefined' ? isLoopbackOrigin(window.location.origin) : false;
  const recommendProxy = needsProxyForCast(target) && !isLoopback;
  const [streamMode, setStreamMode] = useState<CastStreamMode>(recommendProxy ? 'proxy' : 'direct');

  // 换台/换集时重置默认传输模式与提示状态
  useEffect(() => {
    setStreamMode(needsProxyForCast(target) && !isLoopback ? 'proxy' : 'direct');
    setCopied(false);
    cast.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.url, isLoopback]);

  // 弹窗打开或模式切换时预生成最终流地址（代理模式自动签发/复用 ?ct= 令牌）
  useEffect(() => {
    if (!open || target.isYouTube) return;
    let cancelled = false;
    setResolvingUrl(true);
    void cast.getCastStreamUrl(target, streamMode).then((url) => {
      if (cancelled) return;
      setResolvedUrl(url);
      setResolvingUrl(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, target, streamMode, cast]);

  useFocusTrap(open, panelRef);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const platform = useMemo(
    () => (typeof navigator !== 'undefined' ? detectClientPlatform(navigator.userAgent) : 'other'),
    []
  );
  const externalLinks = useMemo(
    () => (target.isYouTube ? [] : buildExternalPlayerLinks(resolvedUrl, target.title, platform)),
    [target.isYouTube, resolvedUrl, target.title, platform]
  );

  if (!open) return null;

  const handleCopy = async (text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleGoogleCast = async () => {
    const payload: CastMediaTarget = target.isLive
      ? target
      : { ...target, startTime: getStartTime?.() ?? target.startTime };
    const ok = await cast.startGoogleCast(payload, streamMode);
    if (ok) onClose();
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/70 animate-fade-in" onClick={onClose} aria-hidden />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="投屏到电视"
        className="relative bg-surface-raised border border-line rounded-xl w-full max-w-md shadow-2xl p-5 animate-slide-up max-h-[85vh] overflow-y-auto focus:outline-none"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-content flex items-center gap-2">
              <Icon name="cast" className="w-5 h-5 text-accent shrink-0" />
              投屏到电视
            </h2>
            <p className="text-xs text-faint truncate mt-0.5">
              {target.title}
              {target.subtitle ? ` · ${target.subtitle}` : ''}
            </p>
          </div>
          <button
            type="button"
            className="rounded-md p-1.5 text-muted hover:text-content hover:bg-hover transition-colors shrink-0"
            aria-label="关闭投屏弹窗"
            onClick={onClose}
          >
            <Icon name="close" className="w-4 h-4" />
          </button>
        </div>

        {target.isYouTube ? (
          <div className="space-y-3">
            <p className="text-sm text-muted leading-relaxed">
              此频道使用 YouTube 直播链接，建议直接在 YouTube App 中打开并点击右上角投屏到电视，可获得更佳画质与兼容性。
            </p>
            <div className="flex flex-col gap-2">
              {target.youtubeWatchUrl && (
                <a
                  href={target.youtubeWatchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn-primary text-sm justify-center"
                >
                  在 YouTube 打开投屏
                </a>
              )}
              <button
                type="button"
                className="btn-ghost text-sm justify-center"
                onClick={() => void handleCopy(target.youtubeWatchUrl || target.url)}
              >
                {copied ? '已复制链接' : '复制 YouTube 链接'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* 无线投屏 */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted">无线投屏</p>
              <div className="flex flex-col gap-2">
                {cast.connected ? (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn-primary text-sm flex-1 justify-center"
                      disabled={cast.busy}
                      onClick={() => void handleGoogleCast()}
                    >
                      {cast.busy ? '正在推送…' : '推送当前画面到电视'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost text-sm text-danger hover:text-danger shrink-0"
                      onClick={cast.stopCasting}
                    >
                      断开投屏
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={cn(
                      'btn-primary text-sm w-full justify-center',
                      (cast.sdkStatus === 'unavailable' || cast.busy) && 'opacity-70'
                    )}
                    disabled={cast.busy || cast.sdkStatus === 'unavailable'}
                    onClick={() => void handleGoogleCast()}
                  >
                    <Icon name="cast" className="w-4 h-4 shrink-0" />
                    {cast.busy
                      ? '正在连接电视…'
                      : cast.sdkStatus === 'loading'
                        ? '正在加载 Google Cast…'
                        : cast.sdkStatus === 'unavailable'
                          ? '当前浏览器不支持 Google Cast'
                          : '投屏到 Chromecast / Google TV'}
                  </button>
                )}

                {cast.sdkStatus === 'unavailable' && (
                  <p className="text-[11px] text-faint">
                    提示：Google Cast 需在 Chrome / Edge 桌面或 Android 版使用；也可使用下方 AirPlay 或外部播放器。
                  </p>
                )}

                {cast.canAirPlay && (
                  <button
                    type="button"
                    className="btn-ghost text-sm w-full justify-center border border-line"
                    onClick={() => {
                      if (cast.triggerAirPlay(getVideoElement())) onClose();
                    }}
                  >
                    使用 AirPlay 投屏（Apple TV）
                  </button>
                )}

                {cast.canRemotePlayback && !cast.canAirPlay && (
                  <button
                    type="button"
                    className="btn-ghost text-sm w-full justify-center border border-line"
                    onClick={() => {
                      void cast.triggerRemotePlayback(getVideoElement()).then((ok) => {
                        if (ok) onClose();
                      });
                    }}
                  >
                    浏览器原生无线投屏
                  </button>
                )}
              </div>

              {cast.error && (
                <div className="rounded-lg bg-danger/10 border border-danger/20 px-3 py-2 text-xs text-danger leading-relaxed">
                  {cast.error}
                  {streamMode === 'direct' && !isLoopback && (
                    <button
                      type="button"
                      className="ml-2 underline font-medium"
                      onClick={() => {
                        setStreamMode('proxy');
                        cast.clearError();
                      }}
                    >
                      切换为经本站代理
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* 传输模式 */}
            <div className="space-y-2 border-t border-line pt-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted">流传输方式</p>
                {resolvingUrl && <span className="text-[11px] text-faint">生成链接中…</span>}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  className={cn(
                    'rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                    streamMode === 'direct'
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-line bg-chip text-muted hover:text-content'
                  )}
                  onClick={() => setStreamMode('direct')}
                >
                  <div className="font-medium">电视直连</div>
                  <div className="text-[10px] opacity-80 mt-0.5">推荐，延迟最低</div>
                </button>
                <button
                  type="button"
                  disabled={isLoopback}
                  className={cn(
                    'rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                    streamMode === 'proxy'
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-line bg-chip text-muted hover:text-content',
                    isLoopback && 'opacity-50 cursor-not-allowed'
                  )}
                  onClick={() => setStreamMode('proxy')}
                >
                  <div className="font-medium">经本站代理</div>
                  <div className="text-[10px] opacity-80 mt-0.5">解决跨域 / 防盗链</div>
                </button>
              </div>
              {isLoopback && (
                <p className="text-[11px] text-warning leading-relaxed">
                  当前地址为本机回环地址（localhost / 127.0.0.1），电视无法访问本站代理，已自动回退为电视直连。如需代理投屏，请通过局域网 IP 或公网域名打开本站。
                </p>
              )}
              {recommendProxy && streamMode === 'proxy' && (
                <p className="text-[11px] text-faint">
                  检测到该频道需要防盗链 Referer / User-Agent，已自动选择经本站代理转发（令牌 4 小时有效）。
                </p>
              )}
            </div>

            {/* 外部 DLNA / 电视播放器 */}
            <div className="space-y-2 border-t border-line pt-3">
              <p className="text-xs font-medium text-muted">外部播放器 / DLNA 投屏</p>
              {externalLinks.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {externalLinks.map((link) => (
                    <a
                      key={link.id}
                      href={link.href}
                      className="rounded-lg border border-line bg-chip hover:bg-hover px-3 py-2 transition-colors flex flex-col"
                    >
                      <span className="text-xs font-medium text-content">{link.name}</span>
                      <span className="text-[10px] text-faint mt-0.5">{link.hint}</span>
                    </a>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <code className="flex-1 min-w-0 truncate rounded-md bg-chip border border-line px-2.5 py-1.5 text-[11px] text-faint">
                  {resolvedUrl}
                </code>
                <button
                  type="button"
                  className="btn-ghost btn-sm shrink-0 border border-line"
                  onClick={() => void handleCopy(resolvedUrl)}
                >
                  {copied ? '已复制' : '复制流地址'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
