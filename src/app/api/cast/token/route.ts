import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { signCastToken } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 签发投屏专用短时流代理令牌（4 小时有效，域隔离于会话 cookie）。
 * POST /api/cast/token
 * Chromecast / 外部播放器无法携带浏览器 httpOnly cookie，仅凭 ?ct=<token> 访问 /api/proxy 与 /api/live/stream。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json(signCastToken(), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
