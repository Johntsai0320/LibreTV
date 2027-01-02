import { AsyncLocalStorage } from 'node:async_hooks';
import type { LookupAddress } from 'node:dns';
import { lookup as callbackLookup } from 'node:dns';
import dns from 'node:dns/promises';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';

/** 去掉 URL.hostname 对 IPv6 附加的方括号（"[::1]" → "::1"） */
function stripBrackets(host: string): string {
  return host.trim().replace(/^\[+|\]+$/g, '');
}

/**
 * IPv4-mapped / IPv4-compatible IPv6 还原为点分十进制，命中不到时返回 null。
 * "::ffff:192.168.1.100" 与 "::ffff:c0a8:164" 都会归一化成 "192.168.1.100"，
 * 否则这类地址会绕过下面的私网规则被当成公网放行。
 */
function toIPv4(ip: string): string | null {
  const v = ip.replace(/^0:0:0:0:0:/i, '::'); // 全写形式
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v);
  if (dotted) return dotted[1];
  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v);
  if (!hex) return null;
  const n = (((parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)) >>> 0);
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** 判断 IP 是否为私有/回环/链路本地/保留地址（SSRF 防护） */
export function isPrivateIP(ip: string): boolean {
  let v = stripBrackets(ip.trim());
  v = toIPv4(v) ?? v;
  if (/^(127\.|0\.0\.0\.0$|::1$|::$|fe80:|fc|fd)/i.test(v)) return true;
  if (v.startsWith('10.')) return true;
  if (v.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return true;
  if (v.startsWith('169.254.')) return true; // 链路本地（含云元数据 169.254.169.254）
  if (v.startsWith('100.64.')) return true; // CGNAT
  if (v.startsWith('192.0.0.')) return true; // 协议分配块
  return false;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/** URL 字面量校验：协议白名单 + 主机名/字面量 IP 黑名单 */
export function isValidProxyUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = stripBrackets(parsed.hostname); // "[::1]" 也要能被黑名单命中
    if (BLOCKED_HOSTNAMES.has(host)) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      if (isPrivateIP(host)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** DNS 缓存 TTL 与容量上限（仅缓存不含私有/保留地址的成功解析结果） */
const DNS_CACHE_TTL_MS = 20_000;
const DNS_CACHE_MAX = 512;

interface DnsCacheEntry {
  addresses: LookupAddress[];
  expiresAt: number;
}

const promisesDnsCache = new Map<string, DnsCacheEntry>();
const promisesDnsInflight = new Map<string, Promise<LookupAddress[]>>();
const safeDnsCache = new Map<string, DnsCacheEntry>();
const safeDnsInflight = new Map<string, Promise<LookupAddress[]>>();

function getCachedDns(cache: Map<string, DnsCacheEntry>, key: string): LookupAddress[] | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  // LRU: 命中移至末尾
  cache.delete(key);
  cache.set(key, entry);
  return entry.addresses;
}

function setCachedDns(cache: Map<string, DnsCacheEntry>, key: string, addresses: LookupAddress[]): void {
  // 绝不缓存包含私有/保留地址的解析结果，防止状态陈旧或跨策略污染
  if (addresses.length === 0 || addresses.some((item) => isPrivateIP(item.address))) return;
  cache.delete(key);
  if (cache.size >= DNS_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now > v.expiresAt) cache.delete(k);
    }
    while (cache.size >= DNS_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { addresses, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
}

/** 清空 SSRF DNS 缓存（供单元测试使用） */
export function clearDnsCache(): void {
  promisesDnsCache.clear();
  promisesDnsInflight.clear();
  safeDnsCache.clear();
  safeDnsInflight.clear();
}

/** DNS 解析后校验目标主机名是否解析到内网/保留地址 */
export async function isBlockedByDNS(urlString: string): Promise<boolean> {
  try {
    const hostname = stripBrackets(new URL(urlString).hostname);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
      return isPrivateIP(hostname);
    }
    const cacheKey = hostname.toLowerCase();
    const cached = getCachedDns(promisesDnsCache, cacheKey);
    if (cached) {
      return cached.some((r) => isPrivateIP(r.address));
    }
    let pending = promisesDnsInflight.get(cacheKey);
    if (!pending) {
      pending = dns
        .lookup(hostname, { all: true })
        .then((result) => {
          setCachedDns(promisesDnsCache, cacheKey, result);
          return result;
        })
        .finally(() => {
          promisesDnsInflight.delete(cacheKey);
        });
      promisesDnsInflight.set(cacheKey, pending);
    }
    const result = await pending;
    return result.some((r) => isPrivateIP(r.address));
  } catch {
    return false; // 解析失败不阻断，交给后续请求处理
  }
}

export type UpstreamVerdict = { ok: true } | { ok: false; reason: string };

/**
 * 出网请求的统一校验入口：字面量校验 + DNS 解析校验。
 *
 * 任何由用户输入驱动的服务端请求（采集站搜索/详情、代理转发）都必须先过这一关，
 * 否则服务器会变成内网探测跳板（/api/search 曾直接用用户传的 source.url 发请求）。
 */
export async function checkUpstreamAllowed(urlString: string): Promise<UpstreamVerdict> {
  if (!isValidProxyUrl(urlString)) {
    return { ok: false, reason: '目标地址不在允许范围内（仅支持公网 http/https）' };
  }
  if (await isBlockedByDNS(urlString)) {
    return { ok: false, reason: '目标地址解析到私有/保留网络' };
  }
  return { ok: true };
}

/** 直播场景是否放行内网地址（自建 IPTV）；由部署者显式开启 */
export function allowLivePrivate(): boolean {
  return process.env.LIVE_ALLOW_PRIVATE === '1';
}

/**
 * 直播地址专用校验：协议必须 http(s)，默认仍拒绝内网，但部署者可用
 * LIVE_ALLOW_PRIVATE=1 显式放行（自建 IPTV 常位于内网）。
 *
 * 与点播侧 checkUpstreamAllowed 的区别只在这一处开关：
 * 订阅/播放列表若沿用点播那把尺子，会静默过滤掉内网自建源。
 */
export async function checkLiveUrlAllowed(urlString: string): Promise<UpstreamVerdict> {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: '直播地址仅支持 http/https 协议' };
    }
  } catch {
    return { ok: false, reason: '无效的直播地址' };
  }
  if (allowLivePrivate()) return { ok: true };
  return checkUpstreamAllowed(urlString);
}


export interface SSRFProtectionContext {
  active: boolean;
  allowPrivate?: boolean;
}

const ssrfStorage = new AsyncLocalStorage<SSRFProtectionContext>();

export interface SSRFAgentOptions {
  allowPrivate?: boolean;
  keepAliveTimeout?: number;
  keepAliveMaxTimeout?: number;
  connections?: number;
  pipelining?: number;
}

function lookupValidatedAddresses(
  cleanHost: string,
  hints: number | undefined
): Promise<LookupAddress[]> {
  const cacheKey = `${cleanHost.toLowerCase()}|${typeof hints === 'number' ? hints : ''}`;
  const cached = getCachedDns(safeDnsCache, cacheKey);
  if (cached) return Promise.resolve(cached);

  const inflight = safeDnsInflight.get(cacheKey);
  if (inflight) return inflight;

  const pending = new Promise<LookupAddress[]>((resolve, reject) => {
    callbackLookup(
      cleanHost,
      {
        all: true,
        ...(typeof hints === 'number' ? { hints } : {}),
      },
      (err, addresses) => {
        if (err) return reject(err);
        const list = Array.isArray(addresses) ? addresses : [];
        if (list.length === 0) {
          return reject(new Error(`未找到主机地址: ${cleanHost}`));
        }
        setCachedDns(safeDnsCache, cacheKey, list);
        resolve(list);
      }
    );
  }).finally(() => {
    safeDnsInflight.delete(cacheKey);
  });

  safeDnsInflight.set(cacheKey, pending);
  return pending;
}

/**
 * 创建受连接级 SSRF / DNS Rebinding 防护的专用 undici Agent。
 *
 * 核心机制（解决 #941）：
 * 1. 独立 Dispatcher：strict 与 livePrivate 各自维护独立连接池，杜绝跨权限复用 socket；
 * 2. 连接前检查：拦截目标为字面量私网 IP 及黑名单主机名（如 127.0.0.1、localhost）；
 * 3. 连接时 DNS 校验：通过 safeLookup（使用标准 callback 签名的 node:dns 接口 + 20s 校验缓存）
 *    解析域名，只要解析结果包含任何私网/保留 IP，立即抛出 ERR_SSRF_BLOCKED 中断 TCP 建连，
 *    杜绝 DNS Rebinding TOCTOU 绕过；
 * 4. 仅复用已通过连接级校验的 keep-alive socket。
 */
export function createSSRFAgent(options: SSRFAgentOptions = {}): Agent {
  const {
    allowPrivate = false,
    keepAliveTimeout = 1,
    keepAliveMaxTimeout = 1,
    connections,
    pipelining = 0,
  } = options;

  function safeLookup(
    hostname: string,
    opts: unknown,
    cb: (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void
  ): void {
    const cleanHost = stripBrackets(hostname);
    if (!allowPrivate && BLOCKED_HOSTNAMES.has(cleanHost.toLowerCase())) {
      const blockErr = Object.assign(new Error(`目标主机名在黑名单中 (${hostname})`), {
        code: 'ERR_SSRF_BLOCKED',
      });
      return cb(blockErr, '');
    }

    const reqOpts =
      opts && typeof opts === 'object'
        ? (opts as { all?: boolean; hints?: number; family?: number })
        : {};

    lookupValidatedAddresses(cleanHost, reqOpts.hints).then(
      (list) => {
        if (!allowPrivate) {
          for (const item of list) {
            if (isPrivateIP(item.address)) {
              const blockErr = Object.assign(new Error(`目标地址解析到私有/保留网络 (${item.address})`), {
                code: 'ERR_SSRF_BLOCKED',
              });
              return cb(blockErr, '');
            }
          }
        }

        if (reqOpts.all) {
          cb(null, list);
        } else {
          const picked =
            (reqOpts.family === 4 || reqOpts.family === 6
              ? list.find((item) => item.family === reqOpts.family)
              : undefined) ?? list[0];
          cb(null, picked.address, picked.family);
        }
      },
      (err: unknown) => {
        const lookupErr =
          err instanceof Error
            ? (err as NodeJS.ErrnoException)
            : (new Error(String(err)) as NodeJS.ErrnoException);
        cb(lookupErr, '');
      }
    );
  }

  const baseConnector = buildConnector({
    lookup: safeLookup as unknown as (hostname: string, options: import('node:dns').LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | import('node:dns').LookupAddress[], family?: number) => void) => void,
  });

  function ssrfConnect(opts: buildConnector.Options, cb: buildConnector.Callback) {
    const cleanHost = stripBrackets(opts.hostname || '');
    if (!allowPrivate) {
      if (BLOCKED_HOSTNAMES.has(cleanHost.toLowerCase())) {
        const blockErr = Object.assign(new Error(`目标主机名在黑名单中 (${cleanHost})`), {
          code: 'ERR_SSRF_BLOCKED',
        });
        return cb(blockErr, null);
      }
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleanHost) || cleanHost.includes(':')) {
        if (isPrivateIP(cleanHost)) {
          const blockErr = Object.assign(new Error(`目标地址属于私有/保留网络 (${cleanHost})`), {
            code: 'ERR_SSRF_BLOCKED',
          });
          return cb(blockErr, null);
        }
      }
    }
    return baseConnector(opts, cb);
  }

  return new Agent({
    connect: ssrfConnect,
    pipelining,
    ...(connections !== undefined ? { connections } : {}),
    keepAliveTimeout,
    keepAliveMaxTimeout,
  });
}

let ssrfStrictAgent: Agent | undefined;
let ssrfLivePrivateAgent: Agent | undefined;

function getSSRFAgent(allowPrivate: boolean): Agent {
  if (allowPrivate) {
    ssrfLivePrivateAgent ??= createSSRFAgent({
      allowPrivate: true,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 30_000,
      connections: 16,
      pipelining: 1,
    });
    return ssrfLivePrivateAgent;
  }
  ssrfStrictAgent ??= createSSRFAgent({
    allowPrivate: false,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 30_000,
    connections: 16,
    pipelining: 1,
  });
  return ssrfStrictAgent;
}

const GLOBAL_FETCH_WRAPPED = Symbol.for('libretv.ssrf.fetch.wrapped');

/**
 * 安装安全的 fetch SSRF 防护包装器。
 * 仅在 runWithSSRFProtection 激活的作用域内生效，自动注入安全专用的 Agent，
 * 不影响外部全局网络通信，杜绝 monkey-patch net.Socket.prototype 造成的全局副作用。
 *
 * 受保护的那一路必须用**依赖自带的 undici 的 fetch** 发请求，不能把我们的 Agent
 * 当 dispatcher 交给运行时内置 fetch：dispatcher 与 fetch 分属两个 undici 副本时，
 * 接口并不保证兼容。实测（issue #984）：
 * - Node 22 / 24：内置 undici 与 undici@6 同代，能接受，请求正常出网；
 * - Node 26：内置 undici 已换到 7.x，对 6.x dispatcher 递进来的 handler 校验
 *   `onError` 不通过，在建立连接之前就同步抛 `TypeError: fetch failed`
 *   （cause: `InvalidArgumentError: invalid onError method`，耗时 11ms、请求根本没出网），
 *   表现得像「网络挂了」。连不带自定义 connector 的裸 `new Agent()` 也一样失败，
 *   说明与我们的 safeLookup 无关，纯粹是跨副本不兼容。
 * 用同一份 undici 的 fetch 之后，运行时内置 undici 怎么换代都影响不到这里。
 */
export function installFetchSSRFProtection(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[GLOBAL_FETCH_WRAPPED]) return;
  g[GLOBAL_FETCH_WRAPPED] = true;

  const originalFetch = globalThis.fetch;

  globalThis.fetch = async function ssrfProtectedFetch(
    input: RequestInfo | URL,
    init?: RequestInit & { dispatcher?: unknown }
  ): Promise<Response> {
    const ctx = ssrfStorage.getStore();
    if (!ctx || !ctx.active) {
      return originalFetch(input, init);
    }

    // 复用模块级隔离连接池（strict / livePrivate 严格分离），避免每次请求重建 Agent 与 TCP/TLS 握手
    const agent = getSSRFAgent(Boolean(ctx.allowPrivate));
    // input/init 走 undici 自己的重载签名：DOM 的 Request 类型与 undici 的
    // Request 类型在 duplex 上要求不同，直接传会报类型不兼容，这里只是同族对象互转
    const res = await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as object),
      dispatcher: agent,
    });
    return res as unknown as Response;
  };
}

// 兼容别名
export const installConnectionSSRFProtection = installFetchSSRFProtection;

// 模块加载时自动安装防护
installFetchSSRFProtection();

/**
 * 在受连接级 SSRF / DNS Rebinding 防护的作用域中执行异步请求
 */
export function runWithSSRFProtection<T>(
  options: { allowPrivate?: boolean } = {},
  fn: () => Promise<T>
): Promise<T> {
  return ssrfStorage.run({ active: true, allowPrivate: options.allowPrivate }, fn);
}
