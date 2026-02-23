import { NextRequest, NextResponse } from "next/server"

const MMT_BASE = "https://eu-central-1.mmt.gg/api/v1"
const MMT_KEY = process.env.MMT_API_KEY || "sk_31d1c1a1ef3e55eaed1a6de7bf11ef22"

export async function GET(req: NextRequest) {
  const exchange = req.nextUrl.searchParams.get("exchange") || "hyperliquid"
  const symbol = req.nextUrl.searchParams.get("symbol") || "btc/usd"
  const tf = req.nextUrl.searchParams.get("tf") || "1m"
  const hours = Number(req.nextUrl.searchParams.get("hours") || "24")

  const now = Math.floor(Date.now() / 1000)
  const from = now - hours * 3600

  try {
    const res = await fetch(
      `${MMT_BASE}/candles?exchange=${exchange}&symbol=${encodeURIComponent(symbol)}&tf=${tf}&from=${from}&to=${now}`,
      { headers: { "X-API-Key": MMT_KEY }, cache: "no-store" }
    )
    const json = await res.json()
    return NextResponse.json(json)
  } catch (e) {
    return NextResponse.json({ error: "Failed to fetch candles" }, { status: 500 })
  }
}
