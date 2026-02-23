import { NextRequest, NextResponse } from "next/server"

const PROXY_BASE = "https://mmt-ws-proxy-production.up.railway.app"

export async function GET(req: NextRequest) {
  const exchange = req.nextUrl.searchParams.get("exchange") || "hyperliquid"
  const symbol = req.nextUrl.searchParams.get("symbol") || "btc/usd"
  const hours = Number(req.nextUrl.searchParams.get("hours") || "1")

  const from = Date.now() - hours * 3600_000

  try {
    const res = await fetch(
      `${PROXY_BASE}/ticks?exchange=${exchange}&symbol=${encodeURIComponent(symbol)}&from=${from}`,
      { cache: "no-store", signal: AbortSignal.timeout(30000) }
    )
    const data = await res.json()
    return NextResponse.json(data)
  } catch (e) {
    return NextResponse.json({ error: "Failed to fetch ticks", ticks: [], count: 0 }, { status: 503 })
  }
}
