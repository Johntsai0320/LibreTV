'use client';

import { useEffect, useRef, useState } from 'react';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';
import { Spinner } from './states';
import { prefersTouchPointer } from '@/lib/touch-pointer';
import { ART_DEFAULT_CONTROL_HIDE_MS, TOUCH_CONTROL_HIDE_MS } from '@/lib/control-hide';
import { attachVolumeBoost, type VolumeBoostHandle } from '@/lib/volume-boost';
import { resolveLiveReferer } from '@/lib/live-headers';
import {
  buildHlsQualityOptions,
  detectEngineFromUrl,
  formatResolutionBadge,
  sniffLiveStreamEngine,
} from '@/lib/live-stream-sniff';
import { parseYouTubeLiveTarget } from '@/lib/youtube';

/**
 * 直播播放器：与点播 player-shell 完全独立。
 * - 引擎分发：YouTube 直播页 → youtube-nocookie iframe 嵌入（或引導外部開啟）；
 *   .m3u8 → hls.js（直播参数 + 多码率画质选择器）；.flv / .ts → mpegts.js（动态加载，按需 ~150KB）；
 *   mp4/webm 等原生容器 → <video> 直接播放；
 * - 无扩展名的地址（如 /stream/nhkg_avc_1080p）先轻量嗅探 Content-Type / 首包魔数，
 *   再直接分发给 mpegts.js / hls.js / 原生播放，避免 raw MPEG-TS 誤入 hls.js 等到超时；
 *   HLS 直连与代理均失败后**回退原生播放**一次（覆盖"内容是 MP4 却无 .m3u8 后缀"的源）；
 * - 带 Referer/User-Agent 的频道直接走 /api/live/stream 代理通道（浏览器不允许前端设置受限请求头）；
 *   其余频道直连优先，失败自动切换到 /api/live/stream 代理通道重试一次；
 * - 直播态 UI：无进度条、无倍速、无截图、无连播，右上角 LIVE 徽章附带实时分辨率。
 */

/** 代理地址前缀（新旧形式 /api/live/stream/… 与 /api/live/stream?url=… 的共同前缀，用于防二次代理） */
const STREAM_PROXY_PREFIX = '/api/live/stream';
/** 代理地址（查询串形式：路径里的 %2F 会被 EdgeOne 等网关归一化，查询串不受影响） */
const STREAM_PROXY_BASE = '/api/live/stream?url=';

export function isFlvUrl(url: string): boolean {
  return /\.flv(\?|$)/i.test(url);
}

export function isMpegTsUrl(url: string): boolean {
  return /\.(ts|mts)(\?|$)/i.test(url);
}

export function isDashUrl(url: string): boolean {
  return /\.mpd(\?|$)|format=mpd/i.test(url);
}

function proxyUrl(url: string, referrer?: string, userAgent?: string): string {
  let out = STREAM_PROXY_BASE + encodeURIComponent(url);
  if (referrer) out += `&ref=${encodeURIComponent(referrer)}`;
  if (userAgent) out += `&ua=${encodeURIComponent(userAgent)}`;
  return out;
}

export interface LiveMediaInfo {
  width: number;
  height: number;
  bitrate?: number;
  codec?: string;
  fps?: number;
}

export interface LivePlayerHandle {
  pause(): void;
  getVideoElement(): HTMLVideoElement | null;
}

interface LivePlayerProps {
  /** 上游直播流地址（直连优先，失败自动走代理；带 Referer/UA 直接走代理） */
  url: string;
  title: string;
  referrer?: string;
  userAgent?: string;
  /** 上一台/下一台：传入时注册为播放器控制条按钮（全屏内也可操作） */
  onPrevChannel?: () => void;
  onNextChannel?: () => void;
  /** 音量放大（Web Audio 增益链）：默认关闭，关闭时完全不接入音频链路 */
  volumeBoost: boolean;
  /** 实时播放媒体信息回调（分辨率 / 码率 / 编码 / 帧率） */
  onMediaInfo?: (info: LiveMediaInfo | null) => void;
  /** 控制条投屏按钮回调（通过 ref 持有，不触发播放器重建） */
  onCast?: () => void;
  /** 播放器句柄（用于投屏起播后暂停本地播放、唤起 AirPlay / 原生投屏） */
  onPlayerHandle?: (handle: LivePlayerHandle | null) => void;
}

export function LivePlayer({
  url,
  title,
  referrer,
  userAgent,
  onPrevChannel,
  onNextChannel,
  volumeBoost,
  onMediaInfo,
  onCast,
  onPlayerHandle,
}: LivePlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mpegtsRef = useRef<any>(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(true);
  // 实时播放分辨率徽章（如 1080p / 720p / 540p）
  const [resolution, setResolution] = useState('');
  // 手动重试计数：变化时重建整个播放器实例（比 location.reload() 轻得多）
  const [retryNonce, setRetryNonce] = useState(0);
  // 起播前的品牌占位图（与点播 player-shell 共用 /player-poster.png），实际开始播放后隐藏
  const [showPoster, setShowPoster] = useState(true);
  // 换台 OSD：切台后短暂显示频道名（键盘换台/控制条换台时的视觉反馈，全屏内同样可见）
  const [osdTitle, setOsdTitle] = useState('');
  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 音量放大句柄（换台销毁播放器时释放）；用 ref 才能在设置变化时被另一个 effect 操作 */
  const volumeBoostRef = useRef<VolumeBoostHandle | null>(null);
  // 创建实例的 effect 不依赖 volumeBoost（换台才重建），起播回调靠这个 ref 读最新设置
  const volumeBoostSettingRef = useRef(volumeBoost);
  volumeBoostSettingRef.current = volumeBoost;
  // 同理，回调通过 ref 持有，避免引用变化重建 Artplayer 实例
  const onMediaInfoRef = useRef(onMediaInfo);
  onMediaInfoRef.current = onMediaInfo;
  const onCastRef = useRef(onCast);
  onCastRef.current = onCast;
  const onPlayerHandleRef = useRef(onPlayerHandle);
  onPlayerHandleRef.current = onPlayerHandle;

  const ytTarget = url ? parseYouTubeLiveTarget(url) : null;
  const dashUnsupported = url ? isDashUrl(url) : false;

  // url 变化即换台：显示频道名 2.5s
  useEffect(() => {
    if (!url) return;
    setOsdTitle(title);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => setOsdTitle(''), 2500);
    return () => {
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    };
  }, [url, title]);

  const showHint = (text: string) => {
    setHint(text);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(''), 2500);
  };

  useEffect(() => {
    if (!url) return;
    setResolution('');
    onMediaInfoRef.current?.(null);
    if (ytTarget) {
      setShowPoster(false);
      setLoading(false);
      setError(ytTarget.kind === 'invalid' ? '无效的 YouTube 直播地址，请尝试其他频道' : '');
      return;
    }
    if (dashUnsupported) {
      setShowPoster(false);
      setLoading(false);
      setError('暂不支持 MPEG-DASH (.mpd) 格式直播流，请尝试其他频道');
      return;
    }
    if (!containerRef.current) return;
    setError('');
    setLoading(true);
    setShowPoster(true);

    let playbackStarted = false;
    let disposed = false;
    let destroyed = false;
    /** 原生播放注册的 error 监听清理函数（切台/销毁时调用） */
    let nativeCleanup: (() => void) | null = null;
    /** 无扩展名流嗅探请求控制器（切台/销毁时中断，避免过期嗅探回调覆盖新频道） */
    let sniffController: AbortController | null = null;
    /** 最近一次向父组件上报的媒体信息指纹，用于去重 */
    let lastEmittedKey = '';
    /** 供 HLS LEVEL_SWITCHED 在 art 创建后触发分辨率同步 */
    let onResolutionSync: (() => void) | null = null;
    const effectiveReferrer = resolveLiveReferer(url, referrer);
    const mustProxy = Boolean(effectiveReferrer || userAgent);
    const proxiedEntry = proxyUrl(url, effectiveReferrer, userAgent);

    const removeQualityControl = () => {
      try {
        if (artRef.current?.controls?.['live-quality']) {
          artRef.current.controls.remove('live-quality');
        }
      } catch { /* 忽略 */ }
    };

    const cleanupEngines = () => {
      sniffController?.abort();
      sniffController = null;
      removeQualityControl();
      hlsRef.current?.destroy();
      hlsRef.current = null;
      if (mpegtsRef.current) {
        try { mpegtsRef.current.pause(); } catch { /* 忽略 */ }
        try { mpegtsRef.current.destroy(); } catch { /* 忽略 */ }
        mpegtsRef.current = null;
      }
      if (nativeCleanup) {
        try { nativeCleanup(); } catch { /* 忽略 */ }
        nativeCleanup = null;
      }
    };

    /**
     * 原生播放：mp4/webm 等容器交给 <video> 直接播放。
     * 也作为 HLS 两级都失败后的兜底——覆盖"地址没有 .m3u8 后缀但内容其实是 MP4"的源。
     * 直连失败（CORS/混合内容）时再走一次代理。
     */
    const setupNative = (
      video: HTMLVideoElement,
      mediaUrl: string,
      allowProxyFallback: boolean,
      failMessage?: string
    ) => {
      cleanupEngines();
      const onError = () => {
        video.removeEventListener('error', onError);
        nativeCleanup = null;
        if (disposed || destroyed) return;
        if (allowProxyFallback && !mediaUrl.startsWith(STREAM_PROXY_PREFIX)) {
          showHint('直连失败，改用代理重试...');
          setupNative(video, proxiedEntry, false, failMessage);
          return;
        }
        setError(failMessage || '该地址不是可播放的直播流（内容可能是文件或错误提示）');
      };
      video.addEventListener('error', onError);
      nativeCleanup = () => video.removeEventListener('error', onError);
      video.src = mediaUrl;
      video.load();
      video.play().catch(() => {});
    };

    /** HLS 直播参数：小缓冲、快速追帧；与点播（大缓冲、进度恢复）刻意区分 */
    const setupHls = (video: HTMLVideoElement, mediaUrl: string, stage: 'direct' | 'proxy') => {
      cleanupEngines();
      let liveNetRetryCount = 0;
      let mediaRecoverCount = 0;
      const hlsConfig: Partial<HlsConfig> = {
        debug: false,
        enableWorker: true,
        liveSyncDurationCount: 3,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 20,
        maxMaxBufferLength: 40,
        abrEwmaDefaultEstimate: 5_000_000,
        capLevelToPlayerSize: false,
        manifestLoadingMaxRetry: 2,
        manifestLoadingRetryDelay: 1000,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 800,
      };
      const hls = new Hls(hlsConfig);
      hlsRef.current = hls;
      hls.loadSource(mediaUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, manifestData) => {
        // H.265 检测：大量国内 IPTV 源为 HEVC 编码，Chromium 内核通常无法软解
        const videoCodecs = (manifestData.levels || []).map((l) => l.videoCodec || '').join(',');
        if (/hvc1|hev1|hevc/i.test(videoCodecs)) {
          const support = video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"');
          if (!support) {
            showHint('该频道为 H.265 编码，当前浏览器可能无法解码，建议用 Edge/Safari');
          }
        }
        const qualityOptions = buildHlsQualityOptions(manifestData.levels || []);
        if (qualityOptions.length > 0 && artRef.current?.controls) {
          artRef.current.controls.update({
            name: 'live-quality',
            position: 'right',
            index: 10,
            style: { marginRight: '10px', fontSize: '12px' },
            html: '自动',
            tooltip: '画质',
            selector: qualityOptions.map((opt) => ({
              default: Boolean(opt.isDefault),
              html: opt.label,
              value: opt.levelIndex,
            })),
            onSelect: (item: { html: string; value?: number | string }) => {
              const idx = Number(item.value);
              if (hlsRef.current && Number.isInteger(idx)) {
                hlsRef.current.currentLevel = idx;
              }
              return item.html;
            },
          });
        }
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, () => {
        onResolutionSync?.();
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (disposed || destroyed) return;
        const httpCode = data.response?.code;
        const codeHint = httpCode ? `（HTTP ${httpCode}）` : '';
        if (!data.fatal) return;
        // 媒体错误：起播前后统一尝试恢复，次数受限防止无限 recover 循环
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoverCount < 2) {
            mediaRecoverCount++;
            hls.recoverMediaError();
            return;
          }
          setError('直播流解码失败，可能该频道编码不受当前浏览器支持，请尝试其他频道');
          return;
        }
        if (!playbackStarted) {
          if (
            stage === 'direct' &&
            !mediaUrl.startsWith(STREAM_PROXY_PREFIX) &&
            (data.details === 'manifestLoadError' || data.type === Hls.ErrorTypes.NETWORK_ERROR)
          ) {
            showHint('直连失败，改用代理重试...');
            // 直播 manifest 重写需要本站前缀，交给代理通道
            setupHls(video, proxiedEntry, 'proxy');
            return;
          }
          // HLS 直连与代理均失败：可能是"无 .m3u8 后缀但内容是 MP4"的源，回退原生播放
          showHint('HLS 解析失败，尝试原生播放...');
          setupNative(
            video,
            mustProxy ? proxiedEntry : url,
            !mustProxy,
            `直播流加载失败${codeHint}，可能该频道已失效，请尝试其他频道`
          );
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // 播放中网络抖动：尝试恢复拉流；连续失败达到阈值则报错退出
          liveNetRetryCount++;
          if (liveNetRetryCount > 5) {
            setError(`直播流中断${codeHint}，该源可能已失效，请尝试其他频道`);
            return;
          }
          hls.startLoad();
        }
      });
    };

    const setupMpegts = async (
      video: HTMLVideoElement,
      mediaUrl: string,
      streamType: 'flv' | 'mpegts',
      allowProxyFallback: boolean
    ) => {
      cleanupEngines();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let Mpegts: any;
      try {
        Mpegts = (await import('mpegts.js')).default;
      } catch {
        setError('流媒体播放模块加载失败，请检查网络后重试');
        return;
      }
      if (disposed || destroyed) return;
      if (!Mpegts.getFeatureList().mseLivePlayback) {
        setError('当前浏览器不支持该直播流播放');
        return;
      }
      const player = Mpegts.createPlayer(
        {
          type: streamType,
          isLive: true,
          url: mediaUrl,
        },
        {
          enableWorker: false,
          enableStashBuffer: streamType === 'mpegts',
          ...(streamType === 'flv' ? { stashInitialSize: 128 * 1024 } : {}),
          liveBufferLatencyChasing: true,
          liveBufferLatencyMaxLatency: streamType === 'mpegts' ? 5 : 1.5,
          liveBufferLatencyMinRemain: streamType === 'mpegts' ? 1.5 : 0.5,
          lazyLoad: false,
        }
      );
      mpegtsRef.current = player;
      player.attachMediaElement(video);
      player.load();
      player.on(Mpegts.Events.ERROR, (errType: string) => {
        if (disposed || destroyed) return;
        if (!playbackStarted && allowProxyFallback && !mediaUrl.startsWith(STREAM_PROXY_PREFIX)) {
          showHint('直连失败，改用代理重试...');
          void setupMpegts(video, proxiedEntry, streamType, false);
          return;
        }
        setError(`直播流加载失败（${errType}），请尝试其他频道`);
      });
      player.play().catch(() => {});
    };

    const setupAuto = async (video: HTMLVideoElement) => {
      sniffController?.abort();
      const ac = new AbortController();
      sniffController = ac;
      let targetUrl = initialUrl;
      let allowProxyFallback = !mustProxy;
      let sniff = await sniffLiveStreamEngine(targetUrl, ac.signal);
      if (disposed || destroyed || ac.signal.aborted) return;
      if (sniff.networkFailed && allowProxyFallback && !targetUrl.startsWith(STREAM_PROXY_PREFIX)) {
        showHint('直连失败，改用代理重试...');
        targetUrl = proxiedEntry;
        allowProxyFallback = false;
        sniff = await sniffLiveStreamEngine(targetUrl, ac.signal);
        if (disposed || destroyed || ac.signal.aborted) return;
      }
      if (sniffController === ac) sniffController = null;
      if (sniff.engine === 'mpegts') {
        void setupMpegts(video, targetUrl, 'mpegts', allowProxyFallback);
      } else if (sniff.engine === 'flv') {
        void setupMpegts(video, targetUrl, 'flv', allowProxyFallback);
      } else if (sniff.engine === 'native') {
        setupNative(video, targetUrl, allowProxyFallback);
      } else {
        setupHls(video, targetUrl, allowProxyFallback ? 'direct' : 'proxy');
      }
    };

    const urlEngine = detectEngineFromUrl(url);
    const initialUrl = mustProxy ? proxiedEntry : url;
    // 上一台/下一台：注册到播放器控制条（普通态与全屏均可见），未传不显示
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const controls: any[] = [];
    const channelBtnSvg = (path: string) =>
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="${path}"/></svg>`;
    if (onPrevChannel) {
      controls.push({
        name: 'prev-channel',
        position: 'left',
        index: 0,
        html: channelBtnSvg('M11 19l-7-7 7-7m8 14l-7-7 7-7'),
        tooltip: '上一台',
        click: () => onPrevChannel(),
      });
    }
    if (onNextChannel) {
      controls.push({
        name: 'next-channel',
        position: 'left',
        index: 1,
        html: channelBtnSvg('M13 5l7 7-7 7M5 5l7 7-7 7'),
        tooltip: '下一台',
        click: () => onNextChannel(),
      });
    }
    if (onCastRef.current) {
      controls.push({
        name: 'cast',
        position: 'right',
        index: 15,
        html: channelBtnSvg('M2 16.1A5 5 0 0 1 5.9 20M2 12.05A9 9 0 0 1 9.95 20M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6M2 20h.01'),
        tooltip: '投屏到电视',
        click: () => {
          try {
            if (artRef.current?.fullscreen) artRef.current.fullscreen = false;
            if (artRef.current?.fullscreenWeb) artRef.current.fullscreenWeb = false;
          } catch { /* 忽略 */ }
          onCastRef.current?.();
        },
      });
    }
    // 触屏没有 hover，原生 3 秒自动隐藏会让直播控制栏（上一台/下一台）点不到
    // （issue #937）：触屏常驻、由点按视频 toggle 收起；桌面行为不变
    const touchPointer = prefersTouchPointer();
    if (touchPointer) Artplayer.CONTROL_HIDE_TIME = TOUCH_CONTROL_HIDE_MS;

    const art = new Artplayer({
      container: containerRef.current,
      url: initialUrl,
      // 原生容器统一用 'mp4'；无扩展名地址先走 'auto' 嗅探真实容器
      type:
        urlEngine === 'flv'
          ? 'flv'
          : urlEngine === 'mpegts'
            ? 'mpegts'
            : urlEngine === 'native'
              ? 'mp4'
              : urlEngine === 'hls'
                ? 'm3u8'
                : 'auto',
      volume: 0.9,
      autoplay: true,
      // —— 直播态：关闭点播专属能力 ——
      pip: true,
      screenshot: false,
      setting: false,
      playbackRate: false,
      aspectRatio: false,
      fullscreen: true,
      fullscreenWeb: true,
      miniProgressBar: false,
      hotkey: false,
      mutex: true,
      backdrop: true,
      playsInline: true,
      airplay: true,
      theme: '#2563eb',
      controls,
      lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
      moreVideoAttr: { playsInline: true },
      customType: {
        m3u8: (video: HTMLVideoElement) => {
          setupHls(video, initialUrl, mustProxy ? 'proxy' : 'direct');
        },
        flv: (video: HTMLVideoElement) => {
          void setupMpegts(video, initialUrl, 'flv', !mustProxy);
        },
        mpegts: (video: HTMLVideoElement) => {
          void setupMpegts(video, initialUrl, 'mpegts', !mustProxy);
        },
        mp4: (video: HTMLVideoElement) => {
          setupNative(video, initialUrl, !mustProxy);
        },
        auto: (video: HTMLVideoElement) => {
          void setupAuto(video);
        },
      },
    });
    artRef.current = art;
    art.video?.setAttribute('x-webkit-airplay', 'allow');
    onPlayerHandleRef.current?.({
      pause: () => {
        try { art.pause(); } catch { /* 忽略 */ }
      },
      getVideoElement: () => (art.video as HTMLVideoElement | undefined) ?? null,
    });
    const syncResolution = () => {
      const video = art.video as HTMLVideoElement | undefined;
      const width = video?.videoWidth || 0;
      const height = video?.videoHeight || 0;
      const idx = hlsRef.current ? hlsRef.current.currentLevel : -1;
      const lvl = idx >= 0 ? hlsRef.current?.levels?.[idx] : undefined;
      const effectiveHeight = height || lvl?.height || 0;
      const effectiveWidth = width || lvl?.width || 0;
      if (effectiveHeight > 0) {
        const badge = formatResolutionBadge(
          effectiveWidth > 0 ? Math.min(effectiveWidth, effectiveHeight) : effectiveHeight
        );
        if (badge) setResolution(badge);
        const info: LiveMediaInfo = {
          width: effectiveWidth,
          height: effectiveHeight,
          ...(lvl?.bitrate ? { bitrate: lvl.bitrate } : {}),
          ...(lvl?.videoCodec ? { codec: lvl.videoCodec } : {}),
          ...(lvl?.frameRate ? { fps: lvl.frameRate } : {}),
        };
        const key = `${info.width}x${info.height}|${info.bitrate ?? ''}|${info.codec ?? ''}|${info.fps ?? ''}`;
        if (key !== lastEmittedKey) {
          lastEmittedKey = key;
          onMediaInfoRef.current?.(info);
        }
      }
    };
    onResolutionSync = syncResolution;
    art.on('video:loadedmetadata', () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (art as any).title = title;
      } catch { /* 忽略 */ }
      syncResolution();
    });
    art.on('video:resize', syncResolution);
    art.on('video:playing', () => {
      playbackStarted = true;
      setLoading(false);
      setShowPoster(false);
      setError('');
      // 音量放大：起播后（src 已就绪）才挂增益图。默认关闭时完全不接入；
      // 跨域直连流会自动跳过，代理/hls.js 的 blob: 源可安全放大；失败一律原样播放。
      if (volumeBoostSettingRef.current && !volumeBoostRef.current) {
        volumeBoostRef.current = attachVolumeBoost(art.video);
      }
    });
    art.on('video:error', () => {
      // mpegts 走自身 ERROR 事件；这里兜底其它未知错误
      if (!mpegtsRef.current) setError('视频播放失败，请尝试其他频道');
    });
    art.on('ready', () => {
      // 直播隐藏进度条（ArtPlayer 无原生 isLive 开关）
      try {
        const progress = art.controls?.progress as HTMLElement | undefined;
        if (progress) progress.style.display = 'none';
      } catch { /* 忽略 */ }
    });

    // 15s 内未起播则提示
    const startTimer = setTimeout(() => {
      if (!playbackStarted && !disposed && !destroyed) {
        setError('频道加载超时，可能该源已失效，请尝试其他频道');
      }
    }, 15000);

    return () => {
      disposed = true;
      onResolutionSync = null;
      onMediaInfoRef.current?.(null);
      onPlayerHandleRef.current?.(null);
      clearTimeout(startTimer);
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      cleanupEngines();
      volumeBoostRef.current?.dispose();
      volumeBoostRef.current = null;
      art.destroy();
      artRef.current = null;
      // CONTROL_HIDE_TIME 是全局 static：恢复库默认值，避免影响后续挂载的其它播放器
      if (touchPointer) Artplayer.CONTROL_HIDE_TIME = ART_DEFAULT_CONTROL_HIDE_MS;
      destroyed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, referrer, userAgent, retryNonce, onPrevChannel, onNextChannel]);

  // —— 音量放大开关：播放中改设置即时生效，不必等重新起播 ——
  // 关闭走「单位增益直通」而不是拆链：createMediaElementSource 之后元素输出只走
  // 音频图，拆链会永久静音且无法恢复直连，所以只旁路增益与限幅。
  useEffect(() => {
    const video = artRef.current?.video as HTMLVideoElement | undefined;
    if (!video) return;
    if (volumeBoost) {
      volumeBoostRef.current = attachVolumeBoost(video) ?? volumeBoostRef.current;
      volumeBoostRef.current?.setBoost(true);
    } else {
      volumeBoostRef.current?.setBoost(false);
    }
  }, [volumeBoost]);

  const canEmbedYouTube = ytTarget && (ytTarget.kind === 'video' || ytTarget.kind === 'channel');

  return (
    <div className="relative w-full h-full">
      {canEmbedYouTube ? (
        <iframe
          key={`${ytTarget.embedUrl}-${retryNonce}`}
          src={ytTarget.embedUrl}
          title={title}
          className="w-full h-full border-0 bg-black"
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      ) : ytTarget?.kind === 'handle' ? (
        <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-black/95 px-6 text-center">
          <p className="text-sm text-white/85">
            此頻道使用 YouTube 頻道頁連結，無法直接內嵌播放
          </p>
          <a
            href={ytTarget.watchUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary text-xs"
          >
            前往 YouTube 觀看直播
          </a>
        </div>
      ) : (
        <div ref={containerRef} className="w-full h-full" />
      )}
      {/* 起播前的品牌占位图 */}
      {!ytTarget && !dashUnsupported && showPoster && !error && (
        <div
          className="absolute inset-0 bg-black pointer-events-none"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        />
      )}
      {/* LIVE 呼吸标识（附带实时分辨率徽章） */}
      {!error && !canEmbedYouTube && (
        <div className="absolute top-3 right-3 flex items-center gap-1.5 bg-black/60 px-2 py-1 rounded-full pointer-events-none">
          <span className="live-dot" />
          <span className="text-[10px] font-semibold text-white tracking-wider">
            {resolution ? `LIVE · ${resolution}` : 'LIVE'}
          </span>
        </div>
      )}
      {/* 换台 OSD：频道名（全屏内同样可见） */}
      {osdTitle && !error && (
        <div className="absolute top-3 left-3 flex items-center max-w-[70%] bg-black/60 px-3 py-1.5 rounded-full pointer-events-none animate-fade-in">
          <span className="text-sm font-medium text-white truncate">{osdTitle}</span>
        </div>
      )}
      {!ytTarget && !dashUnsupported && loading && !error && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/40 pointer-events-none">
          <Spinner size="lg" tone="onDark" />
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80">
          <p className="text-danger text-sm px-4 text-center">{error}</p>
          <button
            className="btn-ghost text-xs !bg-white/10 !text-white !border-white/20"
            onClick={() => {
              // 重建播放器实例即可，无需整页刷新
              setError('');
              setHint('');
              setRetryNonce((n) => n + 1);
            }}
          >
            重新加载
          </button>
        </div>
      )}
      {hint && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-black/70 text-white text-sm px-3 py-1.5 rounded-full pointer-events-none animate-fade-in">
          {hint}
        </div>
      )}
    </div>
  );
}
