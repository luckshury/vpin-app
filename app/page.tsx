"use client"

import { useEffect, useRef, useState } from "react"
import type { IChartApi, ISeriesApi, Time } from "lightweight-charts"

// ── Config ────────────────────────────────────────────────────────────────────
const WS_URL = "wss://mmt-ws-proxy-production.up.railway.app"
const EXCHANGES = [
  "hyperliquid", "binancef", "bybitf", "okxf", "deribitf", "bitmexf",
  "binance", "bybit", "okx", "coinbase", "kraken",
]
const SYMBOLS = [
  "btc/usd", "eth/usd", "sol/usd", "xrp/usd", "doge/usd",
  "avax/usd", "link/usd", "bnb/usd", "ada/usd", "sui/usd",
]
const BUCKET_SIZES = [50, 100, 250, 500, 1000, 2500, 5000]
const WINDOW_SIZES = [10, 20, 50, 100]
const LOOKBACK_OPTIONS = [
  { label: "1h", hours: 1 },
  { label: "4h", hours: 4 },
  { label: "8h", hours: 8 },
  { label: "12h", hours: 12 },
  { label: "24h", hours: 24 },
]

// ── VPIN Engine ───────────────────────────────────────────────────────────────
interface Bucket {
  endTime: number
  buyVol: number
  sellVol: number
  vpin: number
  avgPrice: number
}

class VPINCalc {
  bucketSize: number
  windowSize: number
  buckets: Bucket[] = []
  buyAcc = 0
  sellAcc = 0
  priceAcc = 0
  volAcc = 0

  constructor(bs: number, ws: number) {
    this.bucketSize = bs
    this.windowSize = ws
  }

  // Feed buy/sell volume (from candle or tick)
  feed(time: number, price: number, buyVol: number, sellVol: number): Bucket[] {
    this.buyAcc += buyVol
    this.sellAcc += sellVol
    this.priceAcc += price * (buyVol + sellVol)
    this.volAcc += buyVol + sellVol

    const completed: Bucket[] = []

    while (this.buyAcc + this.sellAcc >= this.bucketSize) {
      const total = this.buyAcc + this.sellAcc
      const ratio = this.bucketSize / total
      const bBuy = this.buyAcc * ratio
      const bSell = this.sellAcc * ratio
      const imb = Math.abs(bBuy - bSell)

      completed.push({
        endTime: time,
        buyVol: bBuy,
        sellVol: bSell,
        vpin: imb / this.bucketSize,
        avgPrice: this.volAcc > 0 ? this.priceAcc / this.volAcc : price,
      })

      this.buyAcc -= bBuy
      this.sellAcc -= bSell
      this.priceAcc = 0
      this.volAcc = 0
    }

    if (completed.length) {
      this.buckets.push(...completed)
      if (this.buckets.length > 2000) this.buckets = this.buckets.slice(-2000)
    }
    return completed
  }

  get rolling(): number {
    if (!this.buckets.length) return 0
    const w = this.buckets.slice(-this.windowSize)
    const sumImb = w.reduce((s, b) => s + Math.abs(b.buyVol - b.sellVol), 0)
    const sumVol = w.reduce((s, b) => s + b.buyVol + b.sellVol, 0)
    return sumVol > 0 ? sumImb / sumVol : 0
  }

  get fillPct(): number {
    return Math.min(100, ((this.buyAcc + this.sellAcc) / this.bucketSize) * 100)
  }

  // Get rolling VPIN at each bucket point (for chart line)
  rollingHistory(): { time: number; value: number }[] {
    const result: { time: number; value: number }[] = []
    for (let i = 0; i < this.buckets.length; i++) {
      const start = Math.max(0, i - this.windowSize + 1)
      const w = this.buckets.slice(start, i + 1)
      const sumImb = w.reduce((s, b) => s + Math.abs(b.buyVol - b.sellVol), 0)
      const sumVol = w.reduce((s, b) => s + b.buyVol + b.sellVol, 0)
      result.push({ time: this.buckets[i].endTime, value: sumVol > 0 ? sumImb / sumVol : 0 })
    }
    return result
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function toxColor(v: number) {
  if (v < 0.3) return "#32D695"
  if (v < 0.5) return "#F5A623"
  if (v < 0.7) return "#FF6B35"
  return "#FF4C61"
}
function toxLabel(v: number) {
  if (v < 0.3) return "LOW"
  if (v < 0.5) return "MODERATE"
  if (v < 0.7) return "HIGH"
  return "EXTREME"
}

// ── Component ─────────────────────────────────────────────────────────────────
export default function VPINPage() {
  const [exchange, setExchange] = useState("hyperliquid")
  const [symbol, setSymbol] = useState("btc/usd")
  const [bucketSize, setBucketSize] = useState(500)
  const [windowSize, setWindowSize] = useState(50)
  const [lookback, setLookback] = useState(24)
  const [vpin, setVpin] = useState(0)
  const [bucketCount, setBucketCount] = useState(0)
  const [fillPct, setFillPct] = useState(0)
  const [buyAcc, setBuyAcc] = useState(0)
  const [sellAcc, setSellAcc] = useState(0)
  const [price, setPrice] = useState(0)
  const [connected, setConnected] = useState(false)
  const [loading, setLoading] = useState(true)
  const [historicalTicks, setHistoricalTicks] = useState(0)

  const priceChartDiv = useRef<HTMLDivElement>(null)
  const vpinChartDiv = useRef<HTMLDivElement>(null)
  const priceChartApi = useRef<IChartApi | null>(null)
  const vpinChartApi = useRef<IChartApi | null>(null)
  const priceSeriesRef = useRef<ISeriesApi<"Line"> | null>(null)
  const vpinHistRef = useRef<ISeriesApi<"Histogram"> | null>(null)
  const vpinLineRef = useRef<ISeriesApi<"Line"> | null>(null)
  const calcRef = useRef<VPINCalc>(new VPINCalc(bucketSize, windowSize))
  const wsRef = useRef<WebSocket | null>(null)
  const ticksRef = useRef(0)

  // ── Init charts ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!priceChartDiv.current || !vpinChartDiv.current) return
    let dead = false

    import("lightweight-charts").then((lc) => {
      if (dead || !priceChartDiv.current || !vpinChartDiv.current) return

      const opts = {
        layout: { background: { color: "#0a0a0a" }, textColor: "#555", fontSize: 10 },
        grid: { vertLines: { color: "#151515" }, horzLines: { color: "#151515" } },
        rightPriceScale: { borderColor: "#1a1a1a" },
        timeScale: { borderColor: "#1a1a1a", timeVisible: true, secondsVisible: false },
        crosshair: { mode: 0 as const },
      }

      const pc = lc.createChart(priceChartDiv.current!, { ...opts, width: priceChartDiv.current!.clientWidth, height: 300 })
      const ps = pc.addSeries(lc.LineSeries, { color: "#4A90D9", lineWidth: 2, lastValueVisible: true, priceLineVisible: true })
      priceChartApi.current = pc
      priceSeriesRef.current = ps

      const vc = lc.createChart(vpinChartDiv.current!, { ...opts, width: vpinChartDiv.current!.clientWidth, height: 200 })
      const vh = vc.addSeries(lc.HistogramSeries, { priceFormat: { type: "price" as const, precision: 3, minMove: 0.001 } })
      const vl = vc.addSeries(lc.LineSeries, { color: "#FF4C61", lineWidth: 2, priceLineVisible: false, priceFormat: { type: "price" as const, precision: 3, minMove: 0.001 } })
      vpinChartApi.current = vc
      vpinHistRef.current = vh
      vpinLineRef.current = vl

      // Sync
      pc.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r) vc.timeScale().setVisibleLogicalRange(r) })
      vc.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r) pc.timeScale().setVisibleLogicalRange(r) })

      const ro = new ResizeObserver(() => {
        if (priceChartDiv.current) pc.applyOptions({ width: priceChartDiv.current.clientWidth })
        if (vpinChartDiv.current) vc.applyOptions({ width: vpinChartDiv.current.clientWidth })
      })
      ro.observe(priceChartDiv.current!)
    })

    return () => { dead = true }
  }, [])

  // ── Load historical + connect live ──────────────────────────────────────────
  useEffect(() => {
    // Reset
    const calc = new VPINCalc(bucketSize, windowSize)
    calcRef.current = calc
    ticksRef.current = 0
    setLoading(true)
    setVpin(0)
    setBucketCount(0)
    priceSeriesRef.current?.setData([])
    vpinHistRef.current?.setData([])
    vpinLineRef.current?.setData([])

    // Close old WS
    if (wsRef.current) { wsRef.current.close(); wsRef.current = null }

    // Fetch historical ticks from Railway proxy then connect WS
    fetch(`/api/ticks?exchange=${exchange}&symbol=${encodeURIComponent(symbol)}&hours=${lookback}`)
      .then(r => r.json())
      .then(json => {
        const ticks = json.ticks || [] // [[t_ms, price, qty, isBuy(0|1)], ...]
        setHistoricalTicks(ticks.length)

        // Process historical ticks into VPIN — true tick-by-tick!
        const priceData: { time: Time; value: number }[] = []
        const histData: { time: Time; value: number; color: string }[] = []
        let lastPriceTime = 0

        for (const [t, p, q, b] of ticks) {
          const timeSec = t / 1000
          const buyVol = b ? q : 0
          const sellVol = b ? 0 : q

          // Downsample price chart (every 100th tick or new second)
          if (timeSec > lastPriceTime) {
            priceData.push({ time: timeSec as Time, value: p })
            lastPriceTime = timeSec
          }

          const completed = calc.feed(timeSec, p, buyVol, sellVol)
          for (const bucket of completed) {
            histData.push({ time: bucket.endTime as Time, value: bucket.vpin, color: toxColor(bucket.vpin) })
          }
        }

        // Set historical chart data
        priceSeriesRef.current?.setData(priceData)
        vpinHistRef.current?.setData(histData)

        // Rolling VPIN line
        const rollingData = calc.rollingHistory().map(r => ({ time: r.time as Time, value: r.value }))
        vpinLineRef.current?.setData(rollingData)

        setVpin(calc.rolling)
        setBucketCount(calc.buckets.length)
        setPrice(ticks.length ? ticks[ticks.length - 1][1] : 0)
        setLoading(false)

        // Now connect WS for live continuation
        const ws = new WebSocket(WS_URL)
        wsRef.current = ws

        ws.onopen = () => {
          setConnected(true)
          ws.send(JSON.stringify({ type: "subscribe", channel: "trades", exchange, symbol }))
        }

        ws.onmessage = (e) => {
          try {
            const msg = JSON.parse(e.data)
            if (msg.type !== "data" || msg.channel !== "trades") return
            const d = msg.data
            if (!d?.p || !d?.q) return

            const time = d.t / 1000
            const px = d.p
            const qty = d.q
            const isBuy = !!d.b

            ticksRef.current++
            setPrice(px)

            // Price chart
            if (ticksRef.current % 5 === 0) {
              priceSeriesRef.current?.update({ time: time as Time, value: px })
            }

            // VPIN
            const buyVol = isBuy ? qty : 0
            const sellVol = isBuy ? 0 : qty
            const completed = calc.feed(time, px, buyVol, sellVol)

            for (const b of completed) {
              vpinHistRef.current?.update({ time: b.endTime as Time, value: b.vpin, color: toxColor(b.vpin) })
              vpinLineRef.current?.update({ time: b.endTime as Time, value: calc.rolling })
            }

            if (ticksRef.current % 20 === 0) {
              setVpin(calc.rolling)
              setBucketCount(calc.buckets.length)
              setFillPct(calc.fillPct)
              setBuyAcc(calc.buyAcc)
              setSellAcc(calc.sellAcc)
            }
          } catch {}
        }

        ws.onclose = () => setConnected(false)
        ws.onerror = () => setConnected(false)
      })
      .catch(() => setLoading(false))

    return () => {
      if (wsRef.current) { wsRef.current.close(); wsRef.current = null }
    }
  }, [exchange, symbol, bucketSize, windowSize, lookback])

  const vpinColor = toxColor(vpin)

  return (
    <div style={{ maxWidth: 960, margin: "0 auto", padding: 16 }}>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 900, letterSpacing: 2 }}>VPIN</h1>
          <p style={{ margin: 0, fontSize: 11, color: "#555" }}>Volume-Synchronized Probability of Informed Trading</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: connected ? "#32D695" : loading ? "#F5A623" : "#FF4C61" }} />
          <span style={{ fontSize: 11, color: connected ? "#32D695" : loading ? "#F5A623" : "#FF4C61", fontWeight: 700 }}>
            {loading ? "LOADING..." : connected ? "LIVE" : "OFFLINE"}
          </span>
        </div>
      </div>

      {/* Controls */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <select value={exchange} onChange={e => setExchange(e.target.value)} style={selectStyle}>
          {EXCHANGES.map(ex => <option key={ex} value={ex}>{ex.toUpperCase()}</option>)}
        </select>
        <select value={symbol} onChange={e => setSymbol(e.target.value)} style={selectStyle}>
          {SYMBOLS.map(s => <option key={s} value={s}>{s.toUpperCase()}</option>)}
        </select>
        <select value={bucketSize} onChange={e => setBucketSize(Number(e.target.value))} style={selectStyle}>
          {BUCKET_SIZES.map(s => <option key={s} value={s}>{s} contracts</option>)}
        </select>
        <select value={windowSize} onChange={e => setWindowSize(Number(e.target.value))} style={selectStyle}>
          {WINDOW_SIZES.map(s => <option key={s} value={s}>window: {s}</option>)}
        </select>
      </div>

      {/* Lookback tabs */}
      <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
        {LOOKBACK_OPTIONS.map(opt => (
          <button key={opt.hours} onClick={() => setLookback(opt.hours)}
            style={{
              padding: "4px 12px", borderRadius: 6, fontSize: 11, fontWeight: 700, cursor: "pointer",
              border: lookback === opt.hours ? "1px solid #32D695" : "1px solid #222",
              background: lookback === opt.hours ? "#32D69510" : "#111",
              color: lookback === opt.hours ? "#32D695" : "#666",
            }}>
            {opt.label}
          </button>
        ))}
        {historicalTicks > 0 && (
          <span style={{ fontSize: 10, color: "#444", alignSelf: "center", marginLeft: 6 }}>
            {historicalTicks.toLocaleString()} ticks → {bucketCount} buckets
          </span>
        )}
      </div>

      {/* Score Card */}
      <div style={{
        padding: 16, borderRadius: 12, marginBottom: 16,
        border: `1px solid ${vpinColor}30`, background: `${vpinColor}08`,
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
            <span style={{ fontSize: 36, fontWeight: 900, fontFamily: "monospace", color: vpinColor }}>
              {vpin.toFixed(3)}
            </span>
            <span style={{ fontSize: 13, fontWeight: 700, color: vpinColor, letterSpacing: 1 }}>
              {toxLabel(vpin)}
            </span>
          </div>
          <div style={{ textAlign: "right", fontSize: 11, color: "#666", fontFamily: "monospace" }}>
            <div>{price ? `$${price.toLocaleString()}` : "—"}</div>
            <div>{bucketCount} buckets</div>
          </div>
        </div>

        {/* Fill bar */}
        <div style={{ marginTop: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "#555", marginBottom: 3 }}>
            <span>Current bucket</span>
            <span>{fillPct.toFixed(0)}% ({Math.round(buyAcc + sellAcc).toFixed(1)} / {bucketSize})</span>
          </div>
          <div style={{ height: 6, borderRadius: 3, background: "#1a1a1a", overflow: "hidden" }}>
            <div style={{
              height: "100%", borderRadius: 3, transition: "width 0.3s",
              width: `${fillPct}%`, background: `linear-gradient(90deg, #32D695, ${vpinColor})`,
            }} />
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, marginTop: 3 }}>
            <span style={{ color: "#32D695" }}>Buy: {buyAcc.toFixed(2)}</span>
            <span style={{ color: "#FF4C61" }}>Sell: {sellAcc.toFixed(2)}</span>
          </div>
        </div>
      </div>

      {/* Price Chart */}
      <div style={{ marginBottom: 4 }}>
        <span style={{ fontSize: 10, color: "#4A90D9", fontWeight: 700, letterSpacing: 1 }}>PRICE</span>
        <span style={{ fontSize: 9, color: "#333", marginLeft: 8 }}>{symbol.toUpperCase()} · {exchange}</span>
      </div>
      <div ref={priceChartDiv} style={{ borderRadius: 8, overflow: "hidden", border: "1px solid #1a1a1a", marginBottom: 16 }} />

      {/* VPIN Chart */}
      <div style={{ marginBottom: 4, display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 10, color: "#FF4C61", fontWeight: 700, letterSpacing: 1 }}>VPIN</span>
        <span style={{ fontSize: 9, color: "#333" }}>bars = per bucket · red line = rolling avg ({windowSize})</span>
      </div>
      <div ref={vpinChartDiv} style={{ borderRadius: 8, overflow: "hidden", border: "1px solid #1a1a1a", marginBottom: 12 }} />

      {/* Legend */}
      <div style={{ display: "flex", gap: 16, fontSize: 10 }}>
        {[
          { c: "#32D695", l: "Low (<0.3)" },
          { c: "#F5A623", l: "Moderate" },
          { c: "#FF6B35", l: "High" },
          { c: "#FF4C61", l: "Extreme (>0.7)" },
        ].map(x => (
          <span key={x.l} style={{ display: "flex", alignItems: "center", gap: 4, color: "#555" }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: x.c, display: "inline-block" }} />
            {x.l}
          </span>
        ))}
      </div>

      <p style={{ fontSize: 10, color: "#333", marginTop: 16 }}>
        True tick-by-tick VPIN from stored trade data. Volume buckets fill purely by trade volume, not time.
        Live ticks continue seamlessly from historical. Based on Easley, López de Prado &amp; O&apos;Hara (2011).
      </p>

      <style>{`
        select { background: #111; color: #ccc; }
        option { background: #0a0a0a; }
      `}</style>
    </div>
  )
}

const selectStyle: React.CSSProperties = {
  background: "#111", border: "1px solid #222", borderRadius: 8,
  padding: "6px 10px", fontSize: 12, color: "#ccc", fontFamily: "monospace",
  outline: "none", cursor: "pointer",
}
