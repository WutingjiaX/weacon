import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Retired: personal Codex inference now connects directly to LiteLLM. */
export async function POST() {
  return NextResponse.json({ ok: false, error: '平台推理代理已停用，请升级 weacon-agent 使用 LiteLLM 直连配置' },
    { status: 410, headers: { 'cache-control': 'no-store' } });
}
