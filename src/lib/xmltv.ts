import { gunzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import type { EpgProgram } from './types';

const gunzipAsync = promisify(gunzip);

/**
 * XMLTV 节目单解析。
 *
 * XMLTV 文件常达数十 MB，这里不做完整 DOM 解析，而是单趟正则扫描
 * `<programme ...>` 节点，解析后按频道索引、按时间窗裁剪并丢弃原始文本，
 * 避免内存中同时持有原始 XML 与解析结果。
 *
 * 时间格式：`20240101120000 +0800`（秒可带毫秒小数，时区可省略或为 Z / ±hhmm）。
 */

const PROGRAMME_RE = /<programme\s+([^>]*?)\/>|<programme\s+([^>]*?)>([\s\S]*?)<\/programme>/g;
const ATTR_RE = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
const TITLE_RE = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i;
const DESC_RE = /<desc(?:\s[^>]*)?>([\s\S]*?)<\/desc>/i;

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 安全解码码点：畸形实体（越界/NaN）返回空串而非抛 RangeError，避免单条脏数据毁掉整份 EPG */
function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

/** 解析 XMLTV 实体（含 CDATA 与数字实体） */
function decodeXmlText(raw: string): string {
  let text = raw.trim();
  const cdata = text.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (cdata) text = cdata[1];
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 解析 `YYYYMMDDHHmmss(.fff)?( +hhmm | Z)?` 为 epoch ms；无法解析返回 NaN */
export function parseXmltvTime(raw: string): number {
  const m = raw
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?(?:\.(\d{1,3}))?(?:\s*([+-])(\d{2})(\d{2})|Z)?$/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s, frac, sign, tzh, tzm] = m;
  const utcMs = Date.UTC(
    +y,
    +mo - 1,
    +d,
    +(h || 0),
    +(mi || 0),
    +(s || 0),
    frac ? +(frac.padEnd(3, '0')) : 0
  );
  if (!sign) return utcMs; // 无时区按 UTC 处理
  const offsetMin = (+tzh) * 60 + (+tzm);
  const offsetMs = offsetMin * 60 * 1000 * (sign === '-' ? -1 : 1);
  return utcMs - offsetMs;
}

function extractAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrText))) attrs[m[1].toLowerCase()] = m[2];
  return attrs;
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function parseXmltvText(
  text: string,
  windowMs: number,
  now: number
): Map<string, EpgProgram[]> {
  const result = new Map<string, EpgProgram[]>();
  const windowEnd = now + windowMs;

  PROGRAMME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROGRAMME_RE.exec(text))) {
    const attrText = m[1] ?? m[2] ?? '';
    const inner = m[3] ?? '';
    const attrs = extractAttrs(attrText);
    const channelId = attrs['channel']?.trim();
    if (!channelId) continue;
    const start = parseXmltvTime(attrs['start'] || '');
    const stop = parseXmltvTime(attrs['stop'] || '');
    if (!Number.isFinite(start) || !Number.isFinite(stop)) continue;
    // 窗口裁剪：节目已完全播完或完全在未来窗口之外则丢弃
    if (stop <= now || start >= windowEnd) continue;

    const titleMatch = inner.match(TITLE_RE);
    const descMatch = inner.match(DESC_RE);
    const program: EpgProgram = {
      channelId,
      start,
      stop,
      title: titleMatch ? decodeXmlText(titleMatch[1]) : '',
    };
    if (descMatch) program.desc = decodeXmlText(descMatch[1]);
    if (!program.title) continue;

    const list = result.get(channelId);
    if (list) list.push(program);
    else result.set(channelId, [program]);
  }

  // 按开播时间排序（XMLTV 不保证顺序）
  for (const list of result.values()) list.sort((a, b) => a.start - b.start);
  return result;
}

/**
 * 解析 XMLTV 内容（同步版本）。string 直接入扫描；Buffer 自动识别 gzip（1f 8b 魔数）解压。
 * 只保留 `[now, now + windowMs]` 窗口内的节目，按频道分组并按开播时间排序。
 */
export function parseXmltv(
  content: string | Buffer,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now()
): Map<string, EpgProgram[]> {
  let text: string;
  if (Buffer.isBuffer(content)) {
    text = isGzipBuffer(content) ? gunzipSync(content).toString('utf8') : content.toString('utf8');
  } else {
    text = content;
  }
  return parseXmltvText(text, windowMs, now);
}

/**
 * 异步解析 XMLTV 内容：gzip 解压走 libuv 线程池（zlib.gunzip），避免阻塞主事件循环。
 */
export async function parseXmltvAsync(
  content: string | Buffer,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now()
): Promise<Map<string, EpgProgram[]>> {
  let text: string;
  if (Buffer.isBuffer(content)) {
    text = isGzipBuffer(content)
      ? (await gunzipAsync(content)).toString('utf8')
      : content.toString('utf8');
  } else {
    text = content;
  }
  return parseXmltvText(text, windowMs, now);
}

/** 取某频道当前正在播出的节目与下一个节目 */
export function currentAndNext(
  programs: EpgProgram[],
  at: number = Date.now()
): { current?: EpgProgram; next?: EpgProgram } {
  let current: EpgProgram | undefined;
  let next: EpgProgram | undefined;
  for (const p of programs) {
    if (p.start <= at && p.stop > at) {
      current = p;
      continue; // 同一时刻可能有重叠节目，取最后一个命中者
    }
    if (p.start > at) {
      next = p;
      break;
    }
  }
  return { current, next };
}

/**
 * 常见日本地上波/国际台 tvg-id 别名映射：
 * Free-TV 使用呼号 ID（如 JOAKDTV.jp），epgshare01 JP2 使用日文台名 ID（如 NHK東京　総合.jp），
 * iptv-org 则使用英文 ID（如 NHKGeneralTV.jp@JOJGDTV）。仅在精确匹配未命中时作为回退。
 */
const EPG_CHANNEL_ALIASES: Record<string, readonly string[]> = {
  'JOAKDTV.jp': ['NHK東京　総合.jp', 'NHKGeneralTV.jp'],
  'NHKGeneralTV.jp': ['NHK東京　総合.jp', 'JOAKDTV.jp'],
  'JOABDTV.jp': ['NHK東京　教育.jp', 'NHKEducationalTV.jp'],
  'NHKEducationalTV.jp': ['NHK東京　教育.jp', 'JOABDTV.jp'],
  'JOAXDTV.jp': ['日本テレビ.jp', 'NipponTV.jp'],
  'NipponTV.jp': ['日本テレビ.jp', 'JOAXDTV.jp'],
  'JOEXDTV.jp': ['テレビ朝日.jp', 'TVAsahi.jp'],
  'TVAsahi.jp': ['テレビ朝日.jp', 'JOEXDTV.jp'],
  'JORXDTV.jp': ['TBS.jp', 'TBSChannel.jp'],
  'TBS.jp': ['JORXDTV.jp'],
  'JOTXDTV.jp': ['テレ東.jp', 'TVTokyo.jp'],
  'TVTokyo.jp': ['テレ東.jp', 'JOTXDTV.jp'],
  'JOCXDTV.jp': ['フジテレビ.jp', 'FujiTV.jp'],
  'FujiTV.jp': ['フジテレビ.jp', 'JOCXDTV.jp'],
  'NHKWorldJapan.jp': ['NHKワールド.JAPAN.jp'],
  'NHKワールド.JAPAN.jp': ['NHKWorldJapan.jp'],
  'NHK総合': ['NHK東京　総合.jp', 'NHKGeneralTV.jp', 'JOAKDTV.jp'],
  'NHK WORLD-JAPAN': ['NHKワールド.JAPAN.jp', 'NHKWorldJapan.jp'],
};

/**
 * 按频道 tvg-id 查询节目单：
 * 1. 精确匹配；
 * 2. 去除 iptv-org 常见的 `@SD` / `@HD` / `@JOJGDTV` 等画质/地方台后缀；
 * 3. 查找常见呼号/区域别名。
 */
export function resolveEpgPrograms(
  programMap: Map<string, EpgProgram[]>,
  channelId: string
): EpgProgram[] {
  const exact = programMap.get(channelId);
  if (exact && exact.length > 0) return exact;

  const atIdx = channelId.indexOf('@');
  const baseId = atIdx > 0 ? channelId.slice(0, atIdx) : channelId;
  if (baseId !== channelId) {
    const byBase = programMap.get(baseId);
    if (byBase && byBase.length > 0) return byBase;
  }

  const aliases = EPG_CHANNEL_ALIASES[channelId] ?? EPG_CHANNEL_ALIASES[baseId];
  if (aliases) {
    for (const alias of aliases) {
      const hit = programMap.get(alias);
      if (hit && hit.length > 0) return hit;
    }
  }
  return [];
}

