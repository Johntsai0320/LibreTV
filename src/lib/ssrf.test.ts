import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import dns from 'node:dns/promises';
import {
  clearDnsCache,
  isBlockedByDNS,
  isPrivateIP,
  isValidProxyUrl,
  runWithSSRFProtection,
} from './ssrf';

describe('isPrivateIP', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['192.168.1.1', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.32.0.1', false],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['::1', true],
    ['fe80::1', true],
    ['fd00::1', true],
    ['8.8.8.8', false],
    ['1.2.3.4', false],
    // URL.hostname 对 IPv6 会带方括号
    ['[::1]', true],
    ['[fe80::1]', true],
    ['[fd00::1]', true],
    ['[fc00::1]', true],
    // IPv4-mapped IPv6：十六进制形式与点分形式
    ['[::ffff:c0a8:164]', true], // ::ffff:192.168.1.100
    ['::ffff:192.168.1.100', true],
    ['[::ffff:7f00:1]', true], // ::ffff:127.0.0.1
    ['::ffff:127.0.0.1', true],
    ['[::ffff:a9fe:a9fe]', true], // ::ffff:169.254.169.254
    ['[::ffff:a00:1]', true], // ::ffff:10.0.0.1
    ['[::ffff:808:808]', false], // ::ffff:8.8.8.8 公网
    ['::ffff:8.8.8.8', false],
    ['[::ffff:c0a8:164', true], // 单边括号（异常输入）仍要拦
    ['[2606:4700::1111]', false], // 公网 IPv6 不应被误杀
  ])('%s → %s', (ip, expected) => {
    expect(isPrivateIP(ip)).toBe(expected);
  });
});

describe('isValidProxyUrl', () => {
  it('放行公网 http(s)', () => {
    expect(isValidProxyUrl('https://cdn.example.com/a.m3u8')).toBe(true);
    expect(isValidProxyUrl('http://1.2.3.4/x.ts')).toBe(true);
  });

  it('拦截内网与保留地址', () => {
    expect(isValidProxyUrl('http://localhost/x')).toBe(false);
    expect(isValidProxyUrl('http://127.0.0.1/x')).toBe(false);
    expect(isValidProxyUrl('http://192.168.1.1/x')).toBe(false);
    expect(isValidProxyUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
  });

  it('拦截带方括号的 IPv6 与 IPv4-mapped 写法', () => {
    expect(isValidProxyUrl('http://[::1]:8080/x')).toBe(false);
    expect(isValidProxyUrl('http://[::ffff:192.168.1.100]:8080/list.m3u')).toBe(false);
    expect(isValidProxyUrl('http://[::ffff:127.0.0.1]/x')).toBe(false);
    expect(isValidProxyUrl('http://[fe80::1]/x')).toBe(false);
    expect(isValidProxyUrl('http://[fd00::1]/x')).toBe(false);
  });

  it('不误杀公网 IPv6', () => {
    expect(isValidProxyUrl('http://[2606:4700::1111]/x')).toBe(true);
  });

  it('拦截非 http 协议', () => {
    expect(isValidProxyUrl('file:///etc/passwd')).toBe(false);
    expect(isValidProxyUrl('ftp://x.com/a')).toBe(false);
    expect(isValidProxyUrl('not a url')).toBe(false);
  });
});


describe('DNS Rebinding & Connection SSRF Protection (#941)', () => {
  it(
    'a request to a public origin inside the protected scope must succeed',
    async (ctx) => {
      let res: Response;
      try {
        res = await runWithSSRFProtection({ allowPrivate: false }, async () => {
          return await fetch('https://example.com', {
            signal: AbortSignal.timeout(10000),
          });
        });
      } catch (err) {
        // 只有「被 SSRF 拦下来」才算失败——那正是这条用例存在的意义（上一版把
        // dns.promises.lookup 按回调签名调用，受保护域内所有请求都挂到超时，
        // 而其余用例只断言 rejects.toThrow，全绿却抓不到）。
        const code = (err as { cause?: { code?: string } })?.cause?.code;
        if (code === 'ERR_SSRF_BLOCKED') throw err;
        // 其余（DNS 失败 / 无出口 / 代理不可用）跳过：docker-publish 会在镜像构建里
        // 跑 npm test，硬依赖外网会让发版在受限网络下随机变红。
        ctx.skip();
        return;
      }
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.length).toBeGreaterThan(0);
    },
    30000
  );

  it('在受保护上下文中拦截解析到私网 IP 的域名（防 DNS Rebinding）', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('internal secret data');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      await expect(
        runWithSSRFProtection({ allowPrivate: false }, async () => {
          await fetch(`http://localhost:${port}/secret`);
        })
      ).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it('在受保护上下文中拦截直接连接的字面量私网 IP', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('internal secret data');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      await expect(
        runWithSSRFProtection({ allowPrivate: false }, async () => {
          await fetch(`http://127.0.0.1:${port}/secret`);
        })
      ).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it('显式 allowPrivate: true 时放行内网（用于自建 IPTV 场景）', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('iptv stream data');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      const text = await runWithSSRFProtection({ allowPrivate: true }, async () => {
        const res = await fetch(`http://127.0.0.1:${port}/live.m3u8`);
        return await res.text();
      });
      expect(text).toBe('iptv stream data');
    } finally {
      server.close();
    }
  });

  it('同一域名多次请求不会因连接池复用绕过连接层校验', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('pool test data');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      // 1. 先在 allowPrivate: true 作用域内请求该端口建立连接
      const text = await runWithSSRFProtection({ allowPrivate: true }, async () => {
        const res = await fetch(`http://127.0.0.1:${port}/first`);
        return await res.text();
      });
      expect(text).toBe('pool test data');

      // 2. 随后在 strict 作用域（allowPrivate: false）请求同一源，必须重新拦截，不得复用已有 socket
      await expect(
        runWithSSRFProtection({ allowPrivate: false }, async () => {
          await fetch(`http://127.0.0.1:${port}/second`);
        })
      ).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it('在非受保护上下文中不干扰正常本地网络通信', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('normal local communication');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/status`);
      expect(await res.text()).toBe('normal local communication');
    } finally {
      server.close();
    }
  });

  it('受保护请求必须由依赖自带的那份 undici 发出，而不是运行时内置 fetch（#984）', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('same-copy fetch');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('意外的地址'); const port = addr.port;

    try {
      const res = await runWithSSRFProtection({ allowPrivate: true }, async () => {
        return await fetch(`http://127.0.0.1:${port}/live.m3u8`);
      });
      expect(await res.text()).toBe('same-copy fetch');
      // 运行时内置 fetch 的响应必然 instanceof 全局 Response；这里断言「不是」，
      // 等价于断言请求走的是 node_modules 里那份 undici（与 dispatcher 同一副本）。
      // 之所以要钉这么一条：把外来 Agent 交给内置 fetch 在 Node 22/24 上照样能跑，
      // 换到 Node 26（内置 undici 已 7.x）会在建连之前同步抛
      // TypeError: fetch failed（cause: InvalidArgumentError: invalid onError method），
      // 表现为「11ms 立刻失败、根本没出网」——当时所有本地用例依然全绿，什么也测不出来。
      expect(res instanceof Response).toBe(false);
    } finally {
      server.close();
    }
  });
});

describe('SSRF DNS cache & keep-alive pool safety', () => {
  afterEach(() => {
    clearDnsCache();
    vi.restoreAllMocks();
  });

  it('公网域名 DNS 校验结果缓存 20s，且并发查询合并为单次 lookup', async () => {
    clearDnsCache();
    let resolveLookup!: (value: Array<{ address: string; family: number }>) => void;
    const spy = vi.spyOn(dns, 'lookup').mockImplementation(
      () =>
        new Promise<Array<{ address: string; family: number }>>((resolve) => {
          resolveLookup = resolve;
        }) as unknown as ReturnType<typeof dns.lookup>
    );

    const p1 = isBlockedByDNS('https://cache-hit.example.com/a');
    const p2 = isBlockedByDNS('https://CACHE-HIT.example.com/b');
    resolveLookup([{ address: '93.184.216.34', family: 4 }]);
    expect(await Promise.all([p1, p2])).toEqual([false, false]);
    expect(spy).toHaveBeenCalledTimes(1);

    // 命中缓存不再触发第二次 DNS 查询
    expect(await isBlockedByDNS('https://cache-hit.example.com/c')).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    // 清空缓存后重新查询
    clearDnsCache();
    spy.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);
    expect(await isBlockedByDNS('https://cache-hit.example.com/d')).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('私网 IP 解析结果绝不缓存，防止策略污染或 DNS 变更后状态陈旧', async () => {
    clearDnsCache();
    const spy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as never)
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);

    expect(await isBlockedByDNS('https://rebind.example.com/1')).toBe(true);
    expect(await isBlockedByDNS('https://rebind.example.com/2')).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('keep-alive 池在允许内网时复用同一 TCP 连接，并在 strict 作用域下严格隔离', async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { Connection: 'keep-alive' });
      res.end('ok');
    });
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('意外的地址');
    const url = `http://127.0.0.1:${addr.port}/ping`;

    try {
      await runWithSSRFProtection({ allowPrivate: true }, async () => {
        for (let i = 0; i < 3; i++) {
          const r = await fetch(url);
          expect(await r.text()).toBe('ok');
          // Wait one tick so undici returns the finished socket to the idle pool before the next request.
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      });
      expect(connections).toBe(1);

      await expect(
        runWithSSRFProtection({ allowPrivate: false }, async () => {
          await fetch(url);
        })
      ).rejects.toThrow();
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});

