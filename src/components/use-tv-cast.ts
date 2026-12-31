'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
import {
  buildCastStreamUrl,
  inferCastContentType,
  isLoopbackOrigin,
  type CastMediaTarget,
  type CastStreamMode,
} from '@/lib/tv-cast';

/** Google Cast Default Media Receiver App ID（无需开发者注册） */
const DEFAULT_MEDIA_RECEIVER_APP_ID = 'CC1AD845';
const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const CAST_SDK_TIMEOUT_MS = 6000;
const TOKEN_REFRESH_MARGIN_MS = 15 * 60 * 1000;

export type CastSdkStatus = 'idle' | 'loading' | 'ready' | 'unavailable';
export type CastMediaState = 'IDLE' | 'BUFFERING' | 'PLAYING' | 'PAUSED' | 'UNKNOWN';

interface CastImage {
  new (url: string): unknown;
}

interface CastMetadata {
  title?: string;
  subtitle?: string;
  images?: unknown[];
}

interface CastMediaInfo {
  streamType?: string;
  metadata?: CastMetadata;
}

interface CastLoadRequest {
  autoplay?: boolean;
  currentTime?: number;
}

interface CastSession {
  getCastDevice(): { friendlyName?: string } | null;
  loadMedia(req: CastLoadRequest): Promise<void>;
  endSession(stopCasting: boolean): void;
}

interface CastContext {
  setOptions(options: { receiverApplicationId: string; autoJoinPolicy: string }): void;
  getCastState(): string;
  getCurrentSession(): CastSession | null;
  requestSession(): Promise<void>;
  addEventListener(type: string, handler: () => void): void;
  removeEventListener(type: string, handler: () => void): void;
}

interface RemotePlayer {
  isConnected: boolean;
  isPaused: boolean;
  isMuted: boolean;
  playerState: string | null;
  currentTime: number;
  duration: number;
  volumeLevel: number;
  savedPlayerState?: { playerState?: string | null };
}

interface RemotePlayerController {
  addEventListener(type: string, handler: () => void): void;
  removeEventListener(type: string, handler: () => void): void;
  playOrPause(): void;
  seek(): void;
  setVolumeLevel(): void;
  muteOrUnmute(): void;
}

interface CastWindow extends Window {
  __onGCastApiAvailable?: (isAvailable: boolean) => void;
  chrome?: {
    cast?: {
      AutoJoinPolicy: { ORIGIN_SCOPED: string };
      Image: CastImage;
      media: {
        StreamType: { LIVE: string; BUFFERED: string };
        MediaInfo: new (contentId: string, contentType: string) => CastMediaInfo;
        GenericMediaMetadata: new () => CastMetadata;
        LoadRequest: new (mediaInfo: CastMediaInfo) => CastLoadRequest;
      };
    };
  };
  cast?: {
    framework?: {
      CastContext: { getInstance(): CastContext };
      CastContextEventType: { CAST_STATE_CHANGED: string; SESSION_STATE_CHANGED: string };
      RemotePlayer: new () => RemotePlayer;
      RemotePlayerController: new (player: RemotePlayer) => RemotePlayerController;
      RemotePlayerEventType: {
        IS_CONNECTED_CHANGED: string;
        PLAYER_STATE_CHANGED: string;
        CURRENT_TIME_CHANGED: string;
        DURATION_CHANGED: string;
        VOLUME_LEVEL_CHANGED: string;
        IS_MUTED_CHANGED: string;
      };
    };
  };
}

let sdkLoadPromise: Promise<CastSdkStatus> | null = null;
let cachedCastToken: { token: string; expiresAt: number } | null = null;

function isChromiumLike(): boolean {
  return typeof window !== 'undefined' && 'chrome' in window;
}

/** 仅在 Chromium 浏览器按需注入 Google Cast Sender SDK（单例、带超时与失败降级） */
function ensureGoogleCastSdk(): Promise<CastSdkStatus> {
  if (typeof window === 'undefined') return Promise.resolve('unavailable');
  const win = window as CastWindow;
  if (win.cast?.framework?.CastContext && win.chrome?.cast?.media) {
    return Promise.resolve('ready');
  }
  if (!isChromiumLike()) {
    return Promise.resolve('unavailable');
  }
  if (sdkLoadPromise) return sdkLoadPromise;

  sdkLoadPromise = new Promise<CastSdkStatus>((resolve) => {
    let settled = false;
    const finish = (status: CastSdkStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(status);
    };

    const timer = setTimeout(() => finish('unavailable'), CAST_SDK_TIMEOUT_MS);
    const prevCallback = win.__onGCastApiAvailable;
    win.__onGCastApiAvailable = (isAvailable: boolean) => {
      prevCallback?.(isAvailable);
      if (isAvailable && win.cast?.framework?.CastContext && win.chrome?.cast?.media) {
        finish('ready');
      } else {
        finish('unavailable');
      }
    };

    const existing = document.querySelector<HTMLScriptElement>(`script[src="${CAST_SDK_URL}"]`);
    if (existing) {
      existing.addEventListener('error', () => finish('unavailable'), { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = CAST_SDK_URL;
    script.async = true;
    script.onerror = () => finish('unavailable');
    document.head.appendChild(script);
  });

  return sdkLoadPromise;
}

async function getCachedCastToken(): Promise<string | undefined> {
  if (cachedCastToken && cachedCastToken.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return cachedCastToken.token;
  }
  try {
    const res = await api.castToken();
    cachedCastToken = res;
    return res.token;
  } catch {
    return undefined;
  }
}

function normalizeMediaState(raw: string | null | undefined): CastMediaState {
  if (raw === 'PLAYING' || raw === 'PAUSED' || raw === 'BUFFERING' || raw === 'IDLE') return raw;
  return 'UNKNOWN';
}

function isUserCancelledError(err: unknown): boolean {
  if (!err) return false;
  const s = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
  return /cancel|dismiss/i.test(s);
}

export interface TvCastHandle {
  sdkStatus: CastSdkStatus;
  castState: string;
  connected: boolean;
  deviceName: string;
  mediaState: CastMediaState;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  castingUrl: string;
  error: string;
  busy: boolean;
  canAirPlay: boolean;
  canRemotePlayback: boolean;
  clearError: () => void;
  getCastStreamUrl: (target: CastMediaTarget, mode: CastStreamMode) => Promise<string>;
  startGoogleCast: (target: CastMediaTarget, mode: CastStreamMode) => Promise<boolean>;
  loadOnConnectedTv: (target: CastMediaTarget, mode: CastStreamMode) => Promise<boolean>;
  togglePlayPause: () => void;
  seek: (seconds: number) => void;
  setVolume: (level: number) => void;
  toggleMute: () => void;
  stopCasting: () => void;
  triggerAirPlay: (video: HTMLVideoElement | null) => boolean;
  triggerRemotePlayback: (video: HTMLVideoElement | null) => Promise<boolean>;
}

/**
 * 统一投屏控制 hook：封装 Google Cast（Chromecast / Google TV）、AirPlay 与原生 Remote Playback API。
 * SDK 仅在 Chromium 浏览器空闲后异步加载，不影响首屏性能与 SSR hydration。
 */
export function useTvCast({
  enabled = true,
  onCastStarted,
}: {
  enabled?: boolean;
  onCastStarted?: () => void;
} = {}): TvCastHandle {
  const [sdkStatus, setSdkStatus] = useState<CastSdkStatus>('idle');
  const [castState, setCastState] = useState('NO_DEVICES_AVAILABLE');
  const [connected, setConnected] = useState(false);
  const [deviceName, setDeviceName] = useState('');
  const [mediaState, setMediaState] = useState<CastMediaState>('IDLE');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(1);
  const [muted, setMuted] = useState(false);
  const [castingUrl, setCastingUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [canAirPlay, setCanAirPlay] = useState(false);
  const [canRemotePlayback, setCanRemotePlayback] = useState(false);

  const onCastStartedRef = useRef(onCastStarted);
  onCastStartedRef.current = onCastStarted;
  const castingUrlRef = useRef(castingUrl);
  castingUrlRef.current = castingUrl;
  const remotePlayerRef = useRef<RemotePlayer | null>(null);
  const remoteControllerRef = useRef<RemotePlayerController | null>(null);
  const contextInitializedRef = useRef(false);

  // 客户端能力检测放在 effect 中，避免 SSR hydration 不一致
  useEffect(() => {
    const probe = document.createElement('video') as HTMLVideoElement & {
      webkitShowPlaybackTargetPicker?: () => void;
      remote?: { prompt?: () => Promise<void> };
    };
    setCanAirPlay(
      'WebKitPlaybackTargetAvailabilityEvent' in window ||
        typeof probe.webkitShowPlaybackTargetPicker === 'function'
    );
    setCanRemotePlayback(typeof probe.remote?.prompt === 'function');
  }, []);

  const syncFromSession = useCallback(() => {
    const win = window as CastWindow;
    const ctx = win.cast?.framework?.CastContext?.getInstance();
    if (!ctx) return;
    setCastState(ctx.getCastState());
    const session = ctx.getCurrentSession();
    const isConn = Boolean(session);
    setConnected(isConn);
    if (session) {
      setDeviceName(session.getCastDevice()?.friendlyName || '电视');
    } else {
      setDeviceName('');
      setCastingUrl('');
      setMediaState('IDLE');
      setCurrentTime(0);
      setDuration(0);
    }
  }, []);

  const bindCastFramework = useCallback(() => {
    const win = window as CastWindow;
    const fw = win.cast?.framework;
    const castApi = win.chrome?.cast;
    if (!fw || !castApi) return null;

    const ctx = fw.CastContext.getInstance();
    if (!contextInitializedRef.current) {
      ctx.setOptions({
        receiverApplicationId: DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: castApi.AutoJoinPolicy.ORIGIN_SCOPED,
      });
      contextInitializedRef.current = true;
    }
    if (!remotePlayerRef.current || !remoteControllerRef.current) {
      const player = new fw.RemotePlayer();
      const controller = new fw.RemotePlayerController(player);
      remotePlayerRef.current = player;
      remoteControllerRef.current = controller;
    }
    return { ctx, player: remotePlayerRef.current, controller: remoteControllerRef.current, fw, castApi };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!isChromiumLike()) {
      setSdkStatus('unavailable');
      return;
    }
    let cancelled = false;
    let cleanup: (() => void) | undefined;

    const timer = setTimeout(() => {
      setSdkStatus((prev) => (prev === 'ready' ? prev : 'loading'));
      void ensureGoogleCastSdk().then((status) => {
        if (cancelled) return;
        setSdkStatus(status);
        if (status !== 'ready') return;
        const bound = bindCastFramework();
        if (!bound) {
          setSdkStatus('unavailable');
          return;
        }
        const { ctx, player, controller, fw } = bound;
        const onCtxChange = () => syncFromSession();
        const onConn = () => syncFromSession();
        const onState = () => {
          const state = player.playerState ?? player.savedPlayerState?.playerState;
          setMediaState(normalizeMediaState(state));
        };
        const onTime = () => setCurrentTime(Number.isFinite(player.currentTime) ? player.currentTime : 0);
        const onDuration = () => setDuration(Number.isFinite(player.duration) ? player.duration : 0);
        const onVolume = () => setVolumeState(Number.isFinite(player.volumeLevel) ? player.volumeLevel : 1);
        const onMuted = () => setMuted(Boolean(player.isMuted));

        ctx.addEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, onCtxChange);
        ctx.addEventListener(fw.CastContextEventType.SESSION_STATE_CHANGED, onCtxChange);
        controller.addEventListener(fw.RemotePlayerEventType.IS_CONNECTED_CHANGED, onConn);
        controller.addEventListener(fw.RemotePlayerEventType.PLAYER_STATE_CHANGED, onState);
        controller.addEventListener(fw.RemotePlayerEventType.CURRENT_TIME_CHANGED, onTime);
        controller.addEventListener(fw.RemotePlayerEventType.DURATION_CHANGED, onDuration);
        controller.addEventListener(fw.RemotePlayerEventType.VOLUME_LEVEL_CHANGED, onVolume);
        controller.addEventListener(fw.RemotePlayerEventType.IS_MUTED_CHANGED, onMuted);

        syncFromSession();
        onState();
        onVolume();
        onMuted();

        cleanup = () => {
          ctx.removeEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, onCtxChange);
          ctx.removeEventListener(fw.CastContextEventType.SESSION_STATE_CHANGED, onCtxChange);
          controller.removeEventListener(fw.RemotePlayerEventType.IS_CONNECTED_CHANGED, onConn);
          controller.removeEventListener(fw.RemotePlayerEventType.PLAYER_STATE_CHANGED, onState);
          controller.removeEventListener(fw.RemotePlayerEventType.CURRENT_TIME_CHANGED, onTime);
          controller.removeEventListener(fw.RemotePlayerEventType.DURATION_CHANGED, onDuration);
          controller.removeEventListener(fw.RemotePlayerEventType.VOLUME_LEVEL_CHANGED, onVolume);
          controller.removeEventListener(fw.RemotePlayerEventType.IS_MUTED_CHANGED, onMuted);
        };
      });
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      cleanup?.();
    };
  }, [enabled, bindCastFramework, syncFromSession]);

  const getCastStreamUrl = useCallback(async (target: CastMediaTarget, mode: CastStreamMode): Promise<string> => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    let castToken: string | undefined;
    if (mode === 'proxy' && origin && !isLoopbackOrigin(origin)) {
      castToken = await getCachedCastToken();
    }
    return buildCastStreamUrl(target, { mode, origin, castToken });
  }, []);

  const loadMediaOnSession = useCallback(
    async (session: CastSession, target: CastMediaTarget, mode: CastStreamMode) => {
      const bound = bindCastFramework();
      if (!bound) throw new Error('Cast SDK 未就绪');
      const { castApi } = bound;
      const streamUrl = await getCastStreamUrl(target, mode);
      const contentType = inferCastContentType(target.url, target.isLive);
      const mediaInfo = new castApi.media.MediaInfo(streamUrl, contentType);
      mediaInfo.streamType = target.isLive
        ? castApi.media.StreamType.LIVE
        : castApi.media.StreamType.BUFFERED;
      const metadata = new castApi.media.GenericMediaMetadata();
      metadata.title = target.title;
      if (target.subtitle) metadata.subtitle = target.subtitle;
      if (target.poster && /^https:\/\//i.test(target.poster)) {
        metadata.images = [new castApi.Image(target.poster)];
      }
      mediaInfo.metadata = metadata;

      const req = new castApi.media.LoadRequest(mediaInfo);
      req.autoplay = true;
      if (!target.isLive && target.startTime && target.startTime > 5) {
        req.currentTime = Math.floor(target.startTime);
      }
      await session.loadMedia(req);
      setCastingUrl(target.url);
      setError('');
      syncFromSession();
      onCastStartedRef.current?.();
    },
    [bindCastFramework, getCastStreamUrl, syncFromSession]
  );

  const startGoogleCast = useCallback(
    async (target: CastMediaTarget, mode: CastStreamMode): Promise<boolean> => {
      setBusy(true);
      setError('');
      try {
        const status = sdkStatus === 'ready' ? 'ready' : await ensureGoogleCastSdk();
        setSdkStatus(status);
        if (status !== 'ready') {
          setError('当前浏览器不支持 Google Cast，请使用 Chrome/Edge，或改用下方外部播放器/复制流地址。');
          return false;
        }
        const bound = bindCastFramework();
        if (!bound) {
          setError('Google Cast 初始化失败，请刷新后重试。');
          return false;
        }
        const { ctx } = bound;
        let session = ctx.getCurrentSession();
        if (!session) {
          await ctx.requestSession();
          session = ctx.getCurrentSession();
        }
        if (!session) {
          setError('未连接任何电视设备。');
          return false;
        }
        await loadMediaOnSession(session, target, mode);
        return true;
      } catch (err) {
        if (!isUserCancelledError(err)) {
          const origin = typeof window !== 'undefined' ? window.location.origin : '';
          const hint =
            mode === 'direct' && origin && !isLoopbackOrigin(origin)
              ? '投屏失败，可能是源站防盗链或跨域限制，请尝试切换为「经本站代理」。'
              : '投屏加载失败，可能该流编码或格式不受电视接收端支持，可改用外部播放器。';
          setError(hint);
        }
        return false;
      } finally {
        setBusy(false);
      }
    },
    [sdkStatus, bindCastFramework, loadMediaOnSession]
  );

  const loadOnConnectedTv = useCallback(
    async (target: CastMediaTarget, mode: CastStreamMode): Promise<boolean> => {
      if (!connected || target.isYouTube || !target.url || target.url === castingUrlRef.current) {
        return false;
      }
      const win = window as CastWindow;
      const session = win.cast?.framework?.CastContext?.getInstance()?.getCurrentSession();
      if (!session) return false;
      setBusy(true);
      try {
        await loadMediaOnSession(session, target, mode);
        return true;
      } catch {
        setError('切换电视播放内容失败，请打开投屏选项重试。');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [connected, loadMediaOnSession]
  );

  const togglePlayPause = useCallback(() => {
    remoteControllerRef.current?.playOrPause();
  }, []);

  const seek = useCallback((seconds: number) => {
    const player = remotePlayerRef.current;
    const controller = remoteControllerRef.current;
    if (!player || !controller || !Number.isFinite(seconds)) return;
    player.currentTime = Math.max(0, seconds);
    controller.seek();
    setCurrentTime(Math.max(0, seconds));
  }, []);

  const setVolume = useCallback((level: number) => {
    const player = remotePlayerRef.current;
    const controller = remoteControllerRef.current;
    if (!player || !controller || !Number.isFinite(level)) return;
    const clamped = Math.min(1, Math.max(0, level));
    player.volumeLevel = clamped;
    controller.setVolumeLevel();
    setVolumeState(clamped);
  }, []);

  const toggleMute = useCallback(() => {
    remoteControllerRef.current?.muteOrUnmute();
  }, []);

  const stopCasting = useCallback(() => {
    const win = window as CastWindow;
    const session = win.cast?.framework?.CastContext?.getInstance()?.getCurrentSession();
    try {
      session?.endSession(true);
    } catch { /* 忽略 */ }
    setConnected(false);
    setDeviceName('');
    setCastingUrl('');
    setMediaState('IDLE');
  }, []);

  const triggerAirPlay = useCallback((video: HTMLVideoElement | null): boolean => {
    const v = video as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null;
    if (!v || typeof v.webkitShowPlaybackTargetPicker !== 'function') {
      setError('当前浏览器不支持 AirPlay，请在 Safari / iOS 设备上打开。');
      return false;
    }
    try {
      v.webkitShowPlaybackTargetPicker();
      setError('');
      return true;
    } catch {
      setError('无法唤起 AirPlay 设备选择器，请确认视频已开始加载。');
      return false;
    }
  }, []);

  const triggerRemotePlayback = useCallback(async (video: HTMLVideoElement | null): Promise<boolean> => {
    const v = video as (HTMLVideoElement & { remote?: { prompt?: () => Promise<void> } }) | null;
    if (!v?.remote || typeof v.remote.prompt !== 'function') {
      setError('当前浏览器不支持原生无线投屏。');
      return false;
    }
    try {
      await v.remote.prompt();
      setError('');
      return true;
    } catch (err) {
      if (!isUserCancelledError(err)) {
        setError('未找到可用的投屏设备，或当前流不支持浏览器原生投屏。');
      }
      return false;
    }
  }, []);

  const clearError = useCallback(() => setError(''), []);

  return {
    sdkStatus,
    castState,
    connected,
    deviceName,
    mediaState,
    currentTime,
    duration,
    volume,
    muted,
    castingUrl,
    error,
    busy,
    canAirPlay,
    canRemotePlayback,
    clearError,
    getCastStreamUrl,
    startGoogleCast,
    loadOnConnectedTv,
    togglePlayPause,
    seek,
    setVolume,
    toggleMute,
    stopCasting,
    triggerAirPlay,
    triggerRemotePlayback,
  };
}
