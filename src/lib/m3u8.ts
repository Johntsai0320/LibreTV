/**
 * m3u8 处理：代理路径重写与广告分片过滤
 *
 * 鉴权说明：重构后代理走同源 httpOnly cookie 鉴权，
 * hls.js 拉取重写后的分片时浏览器自动携带 cookie，无需再往 URL 上拼接 token，
 * 从根本上修复旧版「重写分片丢失鉴权参数导致 401」的问题。
 */

/** 点播代理地址（查询串形式，路径形式会被 EdgeOne 等网关的 URL 归一化破坏，见 proxy-handlers.ts） */
export const PROXY_BASE = '/api/proxy?url=';
/** 直播流代理地址（查询串形式） */
export const LIVE_STREAM_BASE = '/api/live/stream?url=';

/** URI 已是本站代理地址（新旧两种形式：/api/proxy/…、/api/proxy?url=…、/api/live/stream/…、/api/live/stream?url=…）时不再二次改写 */
export function isProxiedUri(uri: string): boolean {
  return uri.startsWith('/api/proxy') || uri.startsWith('/api/live/stream');
}

/**
 * 文档基址：把本站根相对地址锚成绝对地址时使用。
 * 代理形态的地址形如 `/api/proxy?url=…`（见 PROXY_BASE），而
 * `new URL(相对串, 相对基址)` 必然抛错、只能原样返回，于是同一个分片在
 * 预取侧与播放器侧会是两个不同的字符串。SSR 下没有 document，返回
 * undefined，由调用方按「无法锚定」降级处理。
 */
export function documentBaseURI(): string | undefined {
  return typeof document === 'undefined' ? undefined : document.baseURI;
}

export function makeAbsolute(url: string, base: string | undefined): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/** 通过 URI 属性引用资源的标签：key/map，以及主播放列表里的备用音轨/字幕（EXT-X-MEDIA）和 I 帧播放列表 */
const URI_ATTR_TAGS = ['#EXT-X-KEY', '#EXT-X-MAP', '#EXT-X-MEDIA:', '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-SESSION-KEY'];

/** 将 m3u8 中的地址改写为经过本站代理的地址（分片/key/map 同样改写）。
 *  prefix 可指定代理地址基座（直播流走 /api/live/stream?url=，点播默认 /api/proxy?url=） */
export function rewriteM3u8(
  content: string,
  baseUrl: string,
  depth = 0,
  prefix: string = PROXY_BASE,
  suffix = ''
): string {
  if (depth > 5) return content;
  const lines = content.split('\n');
  const out = lines.map((line) => {
    if (URI_ATTR_TAGS.some((tag) => line.startsWith(tag))) {
      return line.replace(/(URI=")([^"]+)(")/g, (m, p1: string, uri: string, p2: string) => {
        if (isProxiedUri(uri)) return m;
        return p1 + prefix + encodeURIComponent(makeAbsolute(uri, baseUrl)) + suffix + p2;
      });
    }
    if (line.startsWith('#') || line.trim() === '') return line;
    if (isProxiedUri(line)) return line;
    return prefix + encodeURIComponent(makeAbsolute(line, baseUrl)) + suffix;
  });
  return out.join('\n');
}

/**
 * 片头广告段判定上限。dytt 等采集站把固定一支广告（约 15-60s，10 片左右）
 * 作为首个 DISCONTINUITY 段混入所有视频；正片分段（每段 20-40s）与其结构相同，
 * 只能靠「位于片头 + 短小 + 之后仍有分段」这三个特征保守区分，超限即不动。
 */
const LEAD_AD_MAX_SECONDS = 90;
const LEAD_AD_MAX_SEGMENTS = 20;

/**
 * 剔除 m3u8 片头插入的广告段（整段移除分片，而不是像旧实现那样删除
 * #EXT-X-DISCONTINUITY 标记——实测 dytt 源每段 PTS 基准独立跳变，删标记会让
 * hls.js 把整条流当连续时间轴，视频丢帧、音频错位，出现「只闻广告声不见其画面」）。
 *
 * 保守判定（全部满足才剔除）：
 * 0. 多分组封装下片头组与其余组同构时跳过（分组多且片头组大小≈其余组中位数 ⇒ 封装边界，以免误杀）；
 * 1. 首个分片之前存在 DISCONTINUITY（存在「片头插入段」结构）；
 * 2. 该段以下一个 DISCONTINUITY 结束，且其后仍有分段（否则无法与正片区分）；
 * 3. 段时长 ≤ 90s 且分片数 ≤ 20。
 *
 * 段内的 EXT-X-KEY / EXT-X-MAP 保留：若正片复用该解密/初始化配置，误删会导致
 * 无法解密；多声明一个 KEY 无副作用。剔除后新开头的 DISCONTINUITY（首分片之前
 * 没有「前文」）一并清掉。
 */
export function stripLeadAdGroup(m3u8Content: string): string {
  if (!m3u8Content) return '';
  const lines = m3u8Content.split('\n');
  const isDisc = (l: string) => l.trim() === '#EXT-X-DISCONTINUITY';
  const isSegment = (l: string) => {
    const t = l.trim();
    return t !== '' && !t.startsWith('#');
  };

  // 多分组封装（采集站把流按固定块切分、每个衔接处都打 DISCONTINUITY）不是广告。
  // 实测两类源均在片头误删过正片：rycjapi 每组 5 片（间隙完全均匀），
  // dytt 每组多为 5 片但偶有 10/15/20 片长组（间隙不均匀，均匀性判据失灵）。
  // 两者的共性是：片头组与其余分组同构（大小一致），任何启发式都无法区分——
  // 这种情况下跳过片头剔除。仅当片头组大小明显异于其余组的中位数（疑似真插入段）才继续。
  const discIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) if (isDisc(lines[i])) discIdx.push(i);
  if (discIdx.length >= 4) {
    const groupSize = (from: number, to: number) => {
      let seg = 0;
      for (let k = from; k < to; k++) if (isSegment(lines[k])) seg += 1;
      return seg;
    };
    const leadSize = groupSize(discIdx[0] + 1, discIdx[1]);
    const others: number[] = [];
    for (let g = 1; g < discIdx.length; g++) {
      others.push(groupSize(discIdx[g] + 1, g + 1 < discIdx.length ? discIdx[g + 1] : lines.length));
    }
    const sorted = [...others].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    // 与中位数偏差在阈值内视为同构（阈值下限 3 片，避免小分组时过度敏感）
    const typical = Math.abs(leadSize - median) <= Math.max(3, median * 0.5);
    if (typical) return m3u8Content; // 片头组与其余组无异 ⇒ 封装边界，跳过片头剔除
  }

  const firstDisc = discIdx[0];
  if (firstDisc === undefined) return m3u8Content;
  if (lines.slice(0, firstDisc).some(isSegment)) return m3u8Content;

  const nextDisc = discIdx.slice(1).find((i) => i > firstDisc);
  if (nextDisc === undefined) return m3u8Content;

  let seconds = 0;
  let count = 0;
  for (let i = firstDisc + 1; i < nextDisc; i++) {
    const m = lines[i].trim().match(/^#EXTINF:([\d.]+)/);
    if (m) seconds += parseFloat(m[1]) || 0;
    else if (isSegment(lines[i])) count += 1;
  }
  if (count === 0 || count > LEAD_AD_MAX_SEGMENTS) return m3u8Content;
  if (seconds <= 0 || seconds > LEAD_AD_MAX_SECONDS) return m3u8Content;

  const kept = lines.filter((l, i) => {
    if (i < firstDisc || i >= nextDisc) return true;
    const t = l.trim();
    return t.startsWith('#EXT-X-KEY') || t.startsWith('#EXT-X-MAP');
  });
  const out: string[] = [];
  let seenSegment = false;
  for (const l of kept) {
    if (!seenSegment && isDisc(l)) continue;
    if (isSegment(l)) seenSegment = true;
    out.push(l);
  }
  return out.join('\n');
}

/**
 * 广告分片 URL 特征。暴风等采集云把中插广告放在明显的路径里
 * （实测：`/video/adjump/time/….ts`，"adjump" = ad jump），与正片分片
 * 的命名完全不同——这是比时长/位置可靠得多的识别信号。
 */
const AD_URL_PATTERN = /adjump|advert|\/ads?\/|\/ad[-_]/i;

/** 仅丢弃广告组內的分片与其随附标签，保留全局变量标签（#EXTM3U/#EXT-X-TARGETDURATION）与 KEY/MAP */
function markAdBodyForDrop(lines: string[], from: number, to: number, drop: boolean[]): void {
  const isSegment = (l: string) => {
    const t = l.trim();
    return t !== '' && !t.startsWith('#');
  };
  let bodyStart = -1;
  for (let i = from; i < to; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXTINF:') || t.startsWith('#EXT-X-BYTERANGE:') || isSegment(lines[i])) {
      bodyStart = i;
      break;
    }
  }
  if (bodyStart < 0) return;
  for (let i = bodyStart; i < to; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-KEY') || t.startsWith('#EXT-X-MAP')) continue;
    drop[i] = true;
  }
}

/**
 * 剔除「首个 DISCONTINUITY 之前」的片头插入广告段：
 * 部分采集站把片头广告直接放在首分片处、广告播完后再插一个 #EXT-X-DISCONTINUITY 切回正片
 * （此时首分片前没有 DISCONTINUITY，stripLeadAdGroup 无法覆盖）。
 *
 * 保守判定（全部满足才剔除）：
 * 1. 存在后续分段，且组数 ≥ 4 时首组大小未与其余组中位数同构（避开周期性分片封装）；
 * 2. 首组时长 ≤ 90s 且分片数 ≤ 20；
 * 3. 后续正片总时长 ≥ 120s 且至少为首组时长的 3 倍（避免误伤短测试流或两半拆分流）。
 */
export function stripPreDiscOpeningAdGroup(m3u8Content: string): string {
  if (!m3u8Content) return '';
  const lines = m3u8Content.split('\n');
  const isDisc = (l: string) => l.trim() === '#EXT-X-DISCONTINUITY';
  const isSegment = (l: string) => {
    const t = l.trim();
    return t !== '' && !t.startsWith('#');
  };

  const groups = scanGroups(lines, isDisc, isSegment);
  if (groups.length < 2) return m3u8Content;
  const g0 = groups[0];
  if (g0.count === 0 || g0.count > LEAD_AD_MAX_SEGMENTS) return m3u8Content;
  if (g0.seconds <= 0 || g0.seconds > LEAD_AD_MAX_SECONDS) return m3u8Content;

  const rest = groups.slice(1);
  if (groups.length >= 4) {
    const sorted = rest.map((g) => g.count).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (Math.abs(g0.count - median) <= Math.max(3, median * 0.5)) return m3u8Content;
  }

  let restSeconds = 0;
  let restCount = 0;
  for (const g of rest) {
    restSeconds += g.seconds;
    restCount += g.count;
  }
  if (restCount === 0) return m3u8Content;
  if (restSeconds < INTERSTITIAL_NEIGHBOR_MIN_SECONDS || restSeconds < g0.seconds * 3) {
    return m3u8Content;
  }

  const drop = new Array<boolean>(lines.length).fill(false);
  markAdBodyForDrop(lines, g0.start, g0.end, drop);
  if (!drop.some(Boolean)) return m3u8Content;
  return lines.filter((_, idx) => !drop[idx]).join('\n');
}

/**
 * 中插广告段的时长判定阈值。dytt 式源（正片段本身就 15~40s 交替）绝不能
 * 触发本规则，因此除了「段超短」还要求「前后邻段都足够长」——两长夹一短
 * 才视为插入广告（实测 phimgood 源：298s/1198s/2163s/1737s/588s 长正片段
 * 之间夹 4 个 15~19s 广告段）。
 */
const INTERSTITIAL_MAX_SECONDS = 30;
const INTERSTITIAL_NEIGHBOR_MIN_SECONDS = 120;

interface AdGroupScan {
  /** 组内容行区间 [start, end)，不含组前的 DISCONTINUITY 行 */
  start: number;
  end: number;
  /** 组前 DISCONTINUITY 行下标（首组为 -1） */
  discLine: number;
  seconds: number;
  count: number;
}

/** 按 DISCONTINUITY 把播放列表切成组：组 k（k≥1）前的边界行是 discIdx[k-1] */
function scanGroups(lines: string[], isDisc: (l: string) => boolean, isSegment: (l: string) => boolean): AdGroupScan[] {
  const discIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) if (isDisc(lines[i])) discIdx.push(i);

  const groups: AdGroupScan[] = [];
  const bounds = [0, ...discIdx, lines.length];
  for (let k = 0; k < bounds.length - 1; k++) {
    // 组 0 从文件头开始；组 k（k≥1）跳过作为边界的 DISCONTINUITY 行
    const start = k === 0 ? 0 : bounds[k] + 1;
    const end = bounds[k + 1];
    let seconds = 0;
    let count = 0;
    for (let i = start; i < end; i++) {
      const m = lines[i].trim().match(/^#EXTINF:([\d.]+)/);
      if (m) seconds += parseFloat(m[1]) || 0;
      else if (isSegment(lines[i])) count += 1;
    }
    groups.push({ start, end, discLine: k === 0 ? -1 : bounds[k], seconds, count });
  }
  return groups;
}

/**
 * 广告过滤总入口（播放 loader 与下载解析共用），单趟分词/分组完成全部规则：
 * 1. URL 特征广告段（adjump 等，含首个 DISCONTINUITY 前与任意中插）；
 * 2. 长正片段之间的超短插入段（纯时长型中插广告）；
 * 3. 首分片无前导标记的片头广告段（首组短段 + 长正片）；
 * 4. 片头无特征插入段（dytt 式，首个 DISCONTINUITY 后的短插入段）；
 * 最后统一清掉首分片前失去语义的 DISCONTINUITY。
 */
export function stripAdGroups(m3u8Content: string): string {
  if (!m3u8Content) return '';
  const lines = m3u8Content.split('\n');
  const len = lines.length;
  const trimmed = new Array<string>(len);
  const isDiscArr = new Uint8Array(len);
  const isSegArr = new Uint8Array(len);
  const isKeyOrMapArr = new Uint8Array(len);
  const isBodyTagArr = new Uint8Array(len);

  const discIdx: number[] = [];
  for (let i = 0; i < len; i++) {
    const t = lines[i].trim();
    trimmed[i] = t;
    if (t === '#EXT-X-DISCONTINUITY') {
      isDiscArr[i] = 1;
      discIdx.push(i);
    } else if (t.startsWith('#EXT-X-KEY') || t.startsWith('#EXT-X-MAP')) {
      isKeyOrMapArr[i] = 1;
    } else if (t.startsWith('#EXTINF:') || t.startsWith('#EXT-X-BYTERANGE:')) {
      isBodyTagArr[i] = 1;
    } else if (t !== '' && !t.startsWith('#')) {
      isSegArr[i] = 1;
    }
  }
  if (discIdx.length === 0) return m3u8Content;

  interface SinglePassGroup {
    start: number;
    end: number;
    discLine: number;
    seconds: number;
    count: number;
    allAd: boolean;
  }

  let groups: SinglePassGroup[] = [];
  const bounds = [0, ...discIdx, len];
  for (let k = 0; k < bounds.length - 1; k++) {
    const start = k === 0 ? 0 : bounds[k] + 1;
    const end = bounds[k + 1];
    let seconds = 0;
    let count = 0;
    let allAd = true;
    for (let i = start; i < end; i++) {
      if (isBodyTagArr[i] && trimmed[i].startsWith('#EXTINF:')) {
        const m = trimmed[i].match(/^#EXTINF:([\d.]+)/);
        if (m) seconds += parseFloat(m[1]) || 0;
      } else if (isSegArr[i]) {
        count += 1;
        if (allAd && !AD_URL_PATTERN.test(trimmed[i])) allAd = false;
      }
    }
    groups.push({ start, end, discLine: k === 0 ? -1 : bounds[k], seconds, count, allAd });
  }

  const drop = new Uint8Array(len);
  let hasDrop = false;

  const dropGroupBody = (start: number, end: number, onlyFromBodyStart: boolean) => {
    let bodyStart = start;
    if (onlyFromBodyStart) {
      bodyStart = -1;
      for (let i = start; i < end; i++) {
        if (isBodyTagArr[i] || isSegArr[i]) {
          bodyStart = i;
          break;
        }
      }
      if (bodyStart < 0) return;
    }
    for (let i = bodyStart; i < end; i++) {
      if (isKeyOrMapArr[i]) continue;
      drop[i] = 1;
      hasDrop = true;
    }
  };

  // 1. URL 特征广告段（adjump 等）
  if (groups.length >= 2) {
    let hasOtherSegments = false;
    for (let k = 1; k < groups.length; k++) {
      if (groups[k].count > 0) {
        hasOtherSegments = true;
        break;
      }
    }
    const nextGroups: SinglePassGroup[] = [];
    for (let k = 0; k < groups.length; k++) {
      const g = groups[k];
      if (g.count > 0 && g.allAd && (k !== 0 || hasOtherSegments)) {
        if (g.discLine >= 0) {
          drop[g.discLine] = 1;
          hasDrop = true;
          dropGroupBody(g.start, g.end, false);
          // 合并语义：剔除组前 DISCONTINUITY 后，该组残余（KEY/MAP）并入前一组，seconds/count 不变
          continue;
        }
        dropGroupBody(g.start, g.end, true);
        nextGroups.push({ ...g, seconds: 0, count: 0, allAd: false });
        continue;
      }
      nextGroups.push(g);
    }
    groups = nextGroups;
  }

  // 2. 长正片段之间的超短插入段（基于本阶段原始分组快照一次性评估，不级联）
  if (groups.length >= 3) {
    const keep = new Uint8Array(groups.length);
    keep.fill(1);
    for (let k = 1; k < groups.length; k++) {
      const g = groups[k];
      const prev = groups[k - 1];
      const next = groups[k + 1];
      if (g.count === 0 || g.discLine < 0) continue;
      if (g.seconds <= 0 || g.seconds > INTERSTITIAL_MAX_SECONDS) continue;
      if (!prev || prev.seconds < INTERSTITIAL_NEIGHBOR_MIN_SECONDS) continue;
      if (!next || next.seconds < INTERSTITIAL_NEIGHBOR_MIN_SECONDS) continue;
      drop[g.discLine] = 1;
      hasDrop = true;
      dropGroupBody(g.start, g.end, false);
      keep[k] = 0;
    }
    groups = groups.filter((_, k) => keep[k] === 1);
  }

  // 3. 首个 DISCONTINUITY 之前的短片头广告段（首组短段 + 后续长正片）
  if (groups.length >= 2) {
    const g0 = groups[0];
    if (
      g0.discLine < 0 &&
      g0.count > 0 &&
      g0.count <= LEAD_AD_MAX_SEGMENTS &&
      g0.seconds > 0 &&
      g0.seconds <= LEAD_AD_MAX_SECONDS
    ) {
      let typical = false;
      if (groups.length >= 4) {
        const sorted = groups.slice(1).map((g) => g.count).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        typical = Math.abs(g0.count - median) <= Math.max(3, median * 0.5);
      }
      if (!typical) {
        let restSeconds = 0;
        let restCount = 0;
        for (let k = 1; k < groups.length; k++) {
          restSeconds += groups[k].seconds;
          restCount += groups[k].count;
        }
        if (
          restCount > 0 &&
          restSeconds >= INTERSTITIAL_NEIGHBOR_MIN_SECONDS &&
          restSeconds >= g0.seconds * 3
        ) {
          dropGroupBody(g0.start, g0.end, true);
          g0.seconds = 0;
          g0.count = 0;
        }
      }
    }
  }

  // 4. 片头无特征插入段（dytt 式：首个分片前存在 DISCONTINUITY）
  const discGroups: SinglePassGroup[] = [];
  let segBeforeFirstDisc = false;
  for (const g of groups) {
    if (g.discLine >= 0) discGroups.push(g);
    else if (g.count > 0) segBeforeFirstDisc = true;
  }
  if (!segBeforeFirstDisc && discGroups.length >= 2) {
    const lead = discGroups[0];
    let typical = false;
    if (discGroups.length >= 4) {
      const sorted = discGroups.slice(1).map((g) => g.count).sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      typical = Math.abs(lead.count - median) <= Math.max(3, median * 0.5);
    }
    if (
      !typical &&
      lead.count > 0 &&
      lead.count <= LEAD_AD_MAX_SEGMENTS &&
      lead.seconds > 0 &&
      lead.seconds <= LEAD_AD_MAX_SECONDS
    ) {
      dropGroupBody(lead.start, lead.end, false);
    }
  }

  // 5. 清除首个存活分片之前的 DISCONTINUITY
  let firstSeg = -1;
  for (let i = 0; i < len; i++) {
    if (!drop[i] && isSegArr[i]) {
      firstSeg = i;
      break;
    }
  }
  if (firstSeg > 0) {
    for (let i = 0; i < firstSeg; i++) {
      if (!drop[i] && isDiscArr[i]) {
        drop[i] = 1;
        hasDrop = true;
      }
    }
  }

  if (!hasDrop) return m3u8Content;
  const out: string[] = [];
  for (let i = 0; i < len; i++) {
    if (!drop[i]) out.push(lines[i]);
  }
  return out.join('\n');
}
