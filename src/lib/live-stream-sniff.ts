/**
 * 直播流类型探测、画质选项构建与分辨率徽章格式化（纯函数，无 React/DOM 依赖）。
 *
 * 用于解决无扩展名直链直播流（如 raw MPEG-TS `https://tsb-mega.i9.ee/stream/nhkg_avc_1080p`）
 * 此前被无条件交给 hls.js 等待超时的问题，并为多码率 HLS 提供手动清晰度选择。
 */

export type LiveStreamEngine = 'hls' | 'flv' | 'mpegts' | 'native';

export interface SniffResult {
  engine: LiveStreamEngine | null;
  networkFailed: boolean;
}

export interface HlsLevelLike {
  height?: number;
  width?: number;
  bitrate?: number;
  videoCodec?: string;
}

export interface LiveQualityOption {
  label: string;
  levelIndex: number;
  isDefault?: boolean;
}

/** 仅按 URL 扩展名/查询参数识别引擎；无特征时返回 null，交由 sniffLiveStreamEngine 探测 */
export function detectEngineFromUrl(url: string): LiveStreamEngine | null {
  if (/\.flv(\?|$)/i.test(url)) return 'flv';
  if (/\.(ts|mts)(\?|$)/i.test(url)) return 'mpegts';
  if (/\.(mp4|m4v|webm|ogv|ogg|mov)(\?|$)/i.test(url)) return 'native';
  if (/\.m3u8?(\?|$)|format=m3u8/i.test(url)) return 'hls';
  return null;
}

/** 根据 HTTP Content-Type 推断播放引擎；通用二进制/文本类型返回 null */
export function detectEngineFromContentType(contentType: string): LiveStreamEngine | null {
  const ct = contentType.toLowerCase().split(';')[0]?.trim() || '';
  if (!ct) return null;
  if (ct.includes('mpegurl') || ct.includes('x-mpegurl')) return 'hls';
  if (ct === 'video/mp2t' || ct === 'video/mpeg') return 'mpegts';
  if (ct === 'video/x-flv' || ct === 'flv-application/octet-stream') return 'flv';
  if (ct === 'video/mp4' || ct === 'video/webm' || ct === 'video/ogg') return 'native';
  return null;
}

/** 根据流首字节魔数推断播放引擎 */
export function sniffEngineFromBytes(bytes: Uint8Array): LiveStreamEngine | null {
  if (bytes.length === 0) return null;

  // 跳过可选 UTF-8 BOM 与前导 ASCII 空白，检测 #EXTM3U 播放列表头
  let offset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < bytes.length &&
    (bytes[offset] === 0x20 || bytes[offset] === 0x09 || bytes[offset] === 0x0a || bytes[offset] === 0x0d)
  ) {
    offset++;
  }
  // ASCII "#EXTM3U"
  if (
    bytes.length - offset >= 7 &&
    bytes[offset] === 0x23 &&
    bytes[offset + 1] === 0x45 &&
    bytes[offset + 2] === 0x58 &&
    bytes[offset + 3] === 0x54 &&
    bytes[offset + 4] === 0x4d &&
    bytes[offset + 5] === 0x33 &&
    bytes[offset + 6] === 0x55
  ) {
    return 'hls';
  }

  // FLV: "FLV"
  if (bytes.length >= 3 && bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56) {
    return 'flv';
  }

  // MPEG-TS (188-byte packets, sync byte 0x47)
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) {
    return 'mpegts';
  }

  // M2TS (192-byte packets, 4-byte timestamp prefix + sync byte 0x47)
  if (bytes.length >= 197 && bytes[4] === 0x47 && bytes[196] === 0x47) {
    return 'mpegts';
  }

  // MP4: "ftyp" at offset 4
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'native';
  }

  // WebM / Matroska EBML header
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return 'native';
  }

  return null;
}

const SNIFF_READ_TARGET = 256;
const SNIFF_MAX_BYTES = 512;

/**
 * 探测无扩展名直播流的实际容器格式：
 * - 先看 Content-Type，命中即断开；
 * - 否则最多读取 256–512 字节识别魔数后立即 cancel + abort（禁止对无限流调用 text()/arrayBuffer()）。
 */
export async function sniffLiveStreamEngine(
  mediaUrl: string,
  signal?: AbortSignal,
  timeoutMs = 4000
): Promise<SniffResult> {
  const ac = new AbortController();
  const onCallerAbort = () => ac.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetch(mediaUrl, { signal: ac.signal });
    } catch {
      return { engine: null, networkFailed: true };
    }

    if (!res.ok) {
      if (res.body) {
        try { await res.body.cancel(); } catch { /* ignore */ }
      }
      return { engine: null, networkFailed: true };
    }

    const fromType = detectEngineFromContentType(res.headers.get('content-type') || '');
    if (fromType) {
      if (res.body) {
        try { await res.body.cancel(); } catch { /* ignore */ }
      }
      ac.abort();
      return { engine: fromType, networkFailed: false };
    }

    if (!res.body) {
      return { engine: null, networkFailed: false };
    }

    const reader = res.body.getReader();
    const buf = new Uint8Array(SNIFF_MAX_BYTES);
    let total = 0;
    try {
      while (total < SNIFF_READ_TARGET) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          const copyLen = Math.min(value.length, SNIFF_MAX_BYTES - total);
          buf.set(value.subarray(0, copyLen), total);
          total += copyLen;
        }
      }
    } catch {
      // 读取过程中超时或中断：仍尝试用已读到的字节判断
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      ac.abort();
    }

    return { engine: sniffEngineFromBytes(buf.subarray(0, total)), networkFailed: false };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

/** 将视频高度格式化为简短徽章文本（如 4K / 1080p / 720p） */
export function formatResolutionBadge(videoHeight: number): string {
  if (!Number.isFinite(videoHeight) || videoHeight <= 0) return '';
  if (videoHeight >= 2160) return '4K';
  return `${Math.round(videoHeight)}p`;
}

function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)}M`;
  return `${Math.round(bps / 1000)}k`;
}

/**
 * 构建 HLS 手动清晰度选项：
 * - 若存在非 MPEG-2 轨道，则隐藏浏览器无法解复用/解码的 mp2v 轨道；
 * - 少于 2 个可用档位时不展示选择器（返回空数组）；
 * - 按分辨率降序、同分辨率按码率降序排列，重名分辨率附加码率区分；
 * - 顶部附加默认「自动」选项（levelIndex = -1）。
 */
export function buildHlsQualityOptions(levels: readonly HlsLevelLike[]): LiveQualityOption[] {
  const indexed = levels.map((level, index) => ({ level, index }));
  const nonMpeg2 = indexed.filter(({ level }) => !/^mp2v\b/i.test(level.videoCodec || ''));
  const usable = nonMpeg2.length > 0 ? nonMpeg2 : indexed;
  if (usable.length < 2) return [];

  usable.sort(
    (a, b) =>
      (b.level.height || 0) - (a.level.height || 0) ||
      (b.level.bitrate || 0) - (a.level.bitrate || 0)
  );

  const heightCounts = new Map<number, number>();
  for (const { level } of usable) {
    const h = level.height && level.height > 0 ? Math.round(level.height) : 0;
    if (h > 0) heightCounts.set(h, (heightCounts.get(h) || 0) + 1);
  }

  const options: LiveQualityOption[] = [{ label: '自动', levelIndex: -1, isDefault: true }];
  for (const { level, index } of usable) {
    const h = level.height && level.height > 0 ? Math.round(level.height) : 0;
    const bps = level.bitrate && level.bitrate > 0 ? level.bitrate : 0;
    let label: string;
    if (h > 0) {
      const base = formatResolutionBadge(h);
      label = (heightCounts.get(h) || 0) > 1 && bps > 0 ? `${base} · ${formatBitrate(bps)}` : base;
    } else if (bps > 0) {
      label = formatBitrate(bps);
    } else {
      label = `线路 ${index + 1}`;
    }
    options.push({ label, levelIndex: index });
  }
  return options;
}
