// 交易工作台 (2026-12-23): 我的标的池 + 收益全景矩阵 + 指数温度 +
// 周K RSI + 市场温度 + 阈值提醒， added at the owner's request from their
// reference screenshot, in this console's own style and data caliber.
//
// Data caliber:
// - Pool bars come from the same Yahoo chart channel as the rest of
//   the console, ~5y daily, with adjclose （前复权， dividend/split
//   adjusted) driving every return and the weekly RSI; the raw close
//   is kept only for the displayed 最新收盘.
// - Name/code resolution uses Eastmoney's suggest endpoint (the same
//   public channel family the console already uses for CN data) to
//   turn 沪深300 / 腾讯 / 510300 / VOO into a Yahoo symbol + Chinese
//   name; a small alias table covers 黄金 etc. where suggest's first
//   hit is a board/futures contract instead of the tradable ETF.
// - Market temperature: VIX / VXN / CNN reuse the stored series
//   (vix / vxn in series_points, CNN snapshot + fear_greed_cnn).
//   南方基金红利温度计 reads the official mini-program endpoints the
//   owner supplied 2026-12-23 (their scripts/refresh_macro.py):
//   NQ078 current print (temperature + 估值/拥挤/情绪 sub-indices) and
//   OC065 historyTemperature (~1688 trading days since 2020-01-02,
//   index SPCLLHCP.SPI 红利低波50). Both are fetched every refresh
//   and reconciled by median consensus (a source deviating >3% from
//   the median is dropped); OC065's full history lands in
//   dividend_temp_history. Dual failure keeps the last stored value
//   with its source labelled; a manual App reading (recordDividendTemp)
//   overrides the official value for its date. Verified live from
//   this egress 2026-12-23: NQ078 77° / 2026-12-22 （估值85 拥挤78
//   情绪69), OC065 last point 77° / 2026-12-22.
// - Threshold alerts dispatch over four owner-configured channels
//   (Bark iOS push / email SMTP / SMS webhook·Twilio·阿里云 / voice
//   webhook·Twilio):
//   non-secret config in workbench_settings, credentials only in
//   server_secrets (never returned), every attempt logged masked in
//   workbench_alert_log, per-(channel, metric, level) cooldown
//   (default 24h) so an hourly refresh cannot spam. Unconfigured
//   channels are labelled 未配置 — nothing pretends to have sent.
// - Refresh rides the console's staged refresh as the "workbench"
//   stage, so the existing hourly refreshData cron covers it; the
//   thermometer therefore updates at least daily (official print
//   lands after the close, ~16:35 Beijing).

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, count, desc, eq, gte, inArray, lt, max, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
  bjDateTimeText,
  dateInTz,
  fgRatingLabel,
  readFearGreedMeta,
  storeSeries,
  type StageMode,
  type StageResult,
} from "./actions";

// ---------------------------------------------------------------------------
// Pool defaults + settings
// ---------------------------------------------------------------------------

export type WbSymbol = { symbol: string; displayCode: string; name: string; market: string };

const WB_DEFAULTS: WbSymbol[] = [
  { symbol: "515450.SS", displayCode: "515450.SH", name: "红利低波50ETF南方", market: "A股" },
  { symbol: "VOO", displayCode: "VOO.US", name: "标普500 ETF-Vanguard", market: "美股" },
  { symbol: "QQQM", displayCode: "QQQM.US", name: "纳斯达克100指数ETF-Invesco", market: "美股" },
  { symbol: "518880.SS", displayCode: "518880.SH", name: "黄金ETF华安", market: "A股" },
];

const WB_MAX_POOL = 24;

/** Owner-only writes, same identified-viewer rule as the rest of the
 *  console's personal data: an identified non-owner is refused;
 *  owner/agent calls (no viewer) pass so Muse can maintain the pool
 *  on the owner's behalf. */
function wbRequireOwner(ctx: Ctx): void {
  if (ctx.viewer && !ctx.viewer.isOwner) throw new Error("只有所有者可以修改交易工作台。");
}

async function wbSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.workbenchSettings).where(eq(schema.workbenchSettings.key, key));
  return rows[0]?.value ?? null;
}

async function wbSetSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.workbenchSettings)
    .values({ key, value, updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: schema.workbenchSettings.key,
      set: { value, updatedAt: new Date().toISOString() },
    });
}

/** Seed the four default ETFs exactly once (flag in settings, so an
 *  owner who deletes everything is never reseeded). */
async function ensureWbPool(ctx: Ctx): Promise<void> {
  if ((await wbSetting(ctx, "pool_seeded")) === "1") return;
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.workbenchPool);
  if (existing.length === 0) {
    await db.insert(schema.workbenchPool).values(
      WB_DEFAULTS.map((d, i) => ({ ...d, sortOrder: i, createdAt: new Date().toISOString() })),
    );
  }
  await wbSetSetting(ctx, "pool_seeded", "1");
}

type WbThresholds = {
  dividendLow: number;
  dividendHigh: number;
  vixLow: number;
  vixHigh: number;
  vxnLow: number;
  vxnHigh: number;
  cnnLow: number;
  cnnHigh: number;
};

const WB_THRESHOLD_DEFAULTS: WbThresholds = {
  dividendLow: 20,
  dividendHigh: 80,
  vixLow: 15,
  vixHigh: 35,
  vxnLow: 20,
  vxnHigh: 40,
  cnnLow: 25,
  cnnHigh: 75,
};

export async function wbThresholds(ctx: Ctx): Promise<WbThresholds> {
  const raw = await wbSetting(ctx, "thresholds");
  if (!raw) return { ...WB_THRESHOLD_DEFAULTS };
  try {
    const parsed = JSON.parse(raw) as Partial<WbThresholds>;
    const out = { ...WB_THRESHOLD_DEFAULTS };
    for (const k of Object.keys(out) as (keyof WbThresholds)[]) {
      const v = parsed[k];
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return { ...WB_THRESHOLD_DEFAULTS };
  }
}

// ---------------------------------------------------------------------------
// Bars: Yahoo chart with adjclose （前复权）
// ---------------------------------------------------------------------------

type WbBar = { date: string; close: number; adjClose: number; high: number | null; low: number | null };

async function fetchWbBars(
  symbol: string,
  years = 5,
  fromDate?: string,
  fast = false,
): Promise<{ bars: WbBar[]; longName: string; currency: string; nullDates: string[] }> {
  const period2 = Math.floor(Date.now() / 1000) + 86400;
  const period1 = fromDate
    ? Math.floor(Date.parse(`${fromDate}T00:00:00Z`) / 1000)
    : period2 - Math.round((years + 0.2) * 365.25 * 86400);
  const host = [...symbol].reduce((a, c) => a + c.charCodeAt(0), 0) % 2 === 0 ? "query1" : "query2";
  const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplit`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(fromDate || fast ? 4000 : 12000) });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const json = (await res.json()) as {
    chart?: {
      result?: {
        meta?: { exchangeTimezoneName?: string; longName?: string; shortName?: string; currency?: string };
        timestamp?: number[];
        indicators?: {
          quote?: { close?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[] }[];
          adjclose?: { adjclose?: (number | null)[] }[];
        };
      }[];
    };
  };
  const r = json.chart?.result?.[0];
  if (!r?.timestamp || !r.indicators?.quote?.[0]) throw new Error(`Yahoo ${symbol} 无行情数据`);
  const tz = r.meta?.exchangeTimezoneName ?? "UTC";
  const closes = r.indicators.quote[0].close ?? [];
  const highs = r.indicators.quote[0].high ?? [];
  const lows = r.indicators.quote[0].low ?? [];
  const adjs = r.indicators.adjclose?.[0]?.adjclose ?? [];
  const byDate = new Map<string, WbBar>();
  const nullDates: string[] = [];
  r.timestamp.forEach((ts, i) => {
    const c = closes[i];
    if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) {
      // Yahoo hole (close=null for a real trading day — e.g. VOO/QQQM
      // 2026-12-22): remember the date so the Eastmoney fill below
      // can repair exactly that day, same discipline as stagePrices.
      nullDates.push(dateInTz(ts, tz));
      return;
    }
    const a = adjs[i];
    const adj = typeof a === "number" && Number.isFinite(a) && a > 0 ? a : c;
    const date = dateInTz(ts, tz);
    const hi = highs[i];
    const lo = lows[i];
    byDate.set(date, {
      date,
      close: c,
      adjClose: adj,
      high: typeof hi === "number" && Number.isFinite(hi) && hi > 0 ? hi : null,
      low: typeof lo === "number" && Number.isFinite(lo) && lo > 0 ? lo : null,
    });
  });
  const bars = [...byDate.values()].sort((x, y) => (x.date < y.date ? -1 : 1));
  // 收盘口径： Yahoo serves an intraday bar for today while the
  // exchange is still open (e.g. a Beijing-evening refresh catches
  // the US session mid-morning). Drop today's bar until the local
  // close has passed so the matrix/RSI never label a snapshot 收盘.
  const closeMinute: Record<string, number> = {
    "Asia/Shanghai": 15 * 60 + 5,
    "Asia/Hong_Kong": 16 * 60 + 10,
    "America/New_York": 16 * 60 + 5,
  };
  const threshold = closeMinute[tz];
  if (threshold != null && bars.length > 0) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
    const todayLocal = `${get("year")}-${get("month")}-${get("day")}`;
    const minutes = Number(get("hour")) * 60 + Number(get("minute"));
    const lastBar = bars[bars.length - 1] as WbBar;
    if (lastBar.date === todayLocal && minutes < threshold) bars.pop();
  }
  return {
    bars,
    longName: r.meta?.longName ?? r.meta?.shortName ?? "",
    currency: r.meta?.currency ?? "",
    nullDates,
  };
}

/** Fill Yahoo's null-close holes from Eastmoney push2his 前复权
 *  (fqt=1) klines — only the exact hole dates, never overwriting a
 *  Yahoo bar. Secid comes from Eastmoney suggest's QuoteID matched
 *  back to this symbol (covers SH/SZ/HK/US uniformly). Failures keep
 *  the hole; the matrix then spans it and the date labels say so. */
const wbSecidCache = new Map<string, string>();

async function fillWbHoles(symbol: string, bars: WbBar[], nullDates: string[], fast = false): Promise<WbBar[]> {
  const bjToday = bjDateTimeText(new Date()).slice(0, 10);
  const holes = nullDates.filter((d) => d < bjToday && !bars.some((b) => b.date === d));
  if (holes.length === 0) return bars;
  const holeSet = new Set(holes);
  // 前复权 ratio from the nearest bar before each hole (constant
  // between dividends) so an unadjusted second-source close lands
  // on the same adjClose caliber as the Yahoo bars around it.
  const ratioFor = (date: string): number => {
    let best: WbBar | null = null;
    for (const b of bars) if (b.date < date && (!best || b.date > best.date)) best = b;
    return best && best.close > 0 ? best.adjClose / best.close : 1;
  };
  const applyFill = (closes: Map<string, number>): WbBar[] => {
    const filled = [...bars];
    for (const [date, close] of closes) {
      if (holeSet.has(date) && Number.isFinite(close) && close > 0) {
        filled.push({ date, close, adjClose: close * ratioFor(date), high: null, low: null });
      }
    }
    return filled.sort((x, y) => (x.date < y.date ? -1 : 1));
  };
  try {
    const cn = /^(\d+)\.(SS|SZ)$/.exec(symbol);
    const hk = /^(\d+)\.HK$/.exec(symbol);
    if (cn) {
      // Sina unadjusted daily (push2his resets from this egress).
      const sinaSymbol = `${cn[2] === "SS" ? "sh" : "sz"}${cn[1]}`;
      const daysBack = Math.max(30, Math.ceil((Date.now() - Date.parse(`${holes[0]}T00:00:00Z`)) / 86400000) + 10);
      const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${sinaSymbol}&scale=240&ma=no&datalen=${Math.min(320, Math.ceil(daysBack * 1.6))}`;
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(fast ? 4000 : 5000) });
      if (!res.ok) return bars;
      const rows = (await res.json()) as { day?: string; close?: string }[] | null;
      if (!Array.isArray(rows)) return bars;
      return applyFill(new Map(rows.filter((r) => r.day && r.close).map((r) => [r.day as string, Number.parseFloat(r.close as string)])));
    }
    if (hk) {
      const tSymbol = `hk${(hk[1] ?? "").padStart(5, "0")}`;
      const beg = shiftDate(holes[0] as string, -7);
      const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tSymbol},day,${beg},${bjToday},320,`;
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(fast ? 4000 : 5000) });
      if (!res.ok) return bars;
      const json = (await res.json()) as { data?: Record<string, { day?: string[][] }> };
      const rows = json.data?.[tSymbol]?.day ?? [];
      return applyFill(new Map(rows.filter((r) => r[0] && r[2]).map((r) => [r[0] as string, Number.parseFloat(r[2] as string)])));
    }
    // US / index: Eastmoney push2his 前复权， mirrors raced (serial
    // host-walking burned ~5s per refresh on a persistent hole).
    // The suggest→QuoteID resolution is cached per symbol: it is a
    // fixed mapping, and re-resolving it serially before the kline
    // fetch was pure core-layer latency.
    let secid = wbSecidCache.get(symbol);
    if (!secid) {
      const codePart = symbol.replace(/\.(SS|SZ|HK)$/, "").replace(/^\^/, "");
      const rows = await emSuggest(codePart, fast ? 1500 : 2500);
      const hit = rows.find((r) => emRowToSymbol(r)?.symbol === symbol) as
        | (EmSuggestRow & { QuoteID?: string })
        | undefined;
      secid = hit?.QuoteID;
      if (secid) wbSecidCache.set(symbol, secid);
    }
    if (!secid) return bars;
    const beg = shiftDate(holes[0] as string, -7).replace(/-/g, "");
    const hosts = ["82.push2his.eastmoney.com", "48.push2his.eastmoney.com", "61.push2his.eastmoney.com"];
    const oneHost = async (host: string): Promise<Map<string, number>> => {
      const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}&fields1=f1&fields2=f51,f53&klt=101&fqt=1&beg=${beg}&end=20500101`;
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(fast ? 3000 : 4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data?: { klines?: string[] } };
      const klines = json.data?.klines ?? [];
      if (klines.length === 0) throw new Error("klines empty");
      const closes = new Map<string, number>();
      for (const line of klines) {
        const parts = line.split(",");
        const close = parts[1] ? Number.parseFloat(parts[1]) : NaN;
        if (parts[0] && Number.isFinite(close)) closes.set(parts[0], close);
      }
      // fqt=1 closes are already 前复权： undo applyFill's ratio by
      // dividing it back out per date.
      for (const [date, close] of closes) closes.set(date, close / ratioFor(date));
      return closes;
    };
    return applyFill(await Promise.any(hosts.map(oneHost)));
  } catch {
    // second source unreachable: keep Yahoo bars as-is
    return bars;
  }
}


/** Domestic futures 主连 daily bars from Eastmoney push2his
 *  (fqt=0: the continuous-contract splice price itself — there is
 *  no dividend adjustment for futures, so adjClose = close and the
 *  matrix/RSI read the 主力连续 caliber the card labels). The
 *  in-progress trading day is dropped until the 15:00 day close:
 *  during the night session EM already dates the bar with the next
 *  trading day, so any bar dated after Beijing today is intraday. */
/** Sina 主连 daily bars (AU0/RB0/IF0…): probed 2026-12-24 — the
 *  Eastmoney push2his kline channel resets from this egress, Sina's
 *  InnerFuturesNewService answers in ~2-3s with full history
 *  (filtered to the window here). Same 主力连续 splice caliber. */
async function fetchSinaFuturesBars(
  symbol: string,
  years = 5,
  fromDate?: string,
  fast = false,
): Promise<{ bars: WbBar[]; longName: string; currency: string }> {
  const secid = symbol.slice(4); // EMF:113.AUM -> 113.AUM
  const variety = (secid.split(".")[1] ?? "").replace(/M$/, "");
  if (!variety) throw new Error(`期货代码异常 ${symbol}`);
  const sinaSymbol = `${variety}0`;
  const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getDailyKLine?symbol=${sinaSymbol}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://finance.sina.com.cn" },
    signal: AbortSignal.timeout(fast ? 4000 : 6000),
  });
  if (!res.ok) throw new Error(`新浪期货 ${sinaSymbol} HTTP ${res.status}`);
  const text = await res.text();
  const start = text.indexOf("([");
  const end = text.lastIndexOf("])");
  if (start < 0 || end < 0) throw new Error(`新浪期货 ${sinaSymbol} 结构变化`);
  const rows = JSON.parse(text.slice(start + 1, end + 1)) as { d?: string; c?: string; h?: string; l?: string }[];
  const bj = bjDateTimeText(new Date());
  const bjToday = bj.slice(0, 10);
  const bjMinutes = Number(bj.slice(11, 13)) * 60 + Number(bj.slice(14, 16));
  const windowStart = fromDate ?? shiftDate(bjToday, -Math.round((years + 0.2) * 365.25));
  const bars: WbBar[] = [];
  for (const r of rows) {
    const date = r.d ?? "";
    const close = r.c ? Number.parseFloat(r.c) : NaN;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close <= 0) continue;
    if (date < windowStart) continue;
    if (date > bjToday) continue;
    if (date === bjToday && bjMinutes < 15 * 60 + 5) continue;
    const hi = r.h ? Number.parseFloat(r.h) : NaN;
    const lo = r.l ? Number.parseFloat(r.l) : NaN;
    bars.push({
      date,
      close,
      adjClose: close,
      high: Number.isFinite(hi) && hi > 0 ? hi : null,
      low: Number.isFinite(lo) && lo > 0 ? lo : null,
    });
  }
  bars.sort((x, y) => (x.date < y.date ? -1 : 1));
  if (bars.length === 0) throw new Error(`新浪期货 ${sinaSymbol} 无日线数据`);
  return { bars, longName: "", currency: "CNY" };
}

async function fetchEmFuturesBars(
  symbol: string,
  years = 5,
  fromDate?: string,
): Promise<{ bars: WbBar[]; longName: string; currency: string }> {
  const secid = symbol.slice(4); // EMF:113.AUM -> 113.AUM
  const beg = (fromDate ?? shiftDate(bjDateTimeText(new Date()).slice(0, 10), -Math.round((years + 0.2) * 365.25))).replace(/-/g, "");
  const hosts = ["82.push2his.eastmoney.com", "48.push2his.eastmoney.com", "61.push2his.eastmoney.com"];
  // Race the mirrors: serial host-walking stacked 3x4s timeouts.
  const oneHost = async (host: string): Promise<{ bars: WbBar[]; longName: string; currency: string }> => {
      const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f53,f54,f55&klt=101&fqt=0&beg=${beg}&end=20500101`;
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`东财期货日线 HTTP ${res.status}`);
      const json = (await res.json()) as { data?: { name?: string; klines?: string[] } };
      const klines = json.data?.klines ?? [];
      if (klines.length === 0) throw new Error(`东财期货 ${secid} 无日线数据`);
      const bj = bjDateTimeText(new Date());
      const bjToday = bj.slice(0, 10);
      const bjMinutes = Number(bj.slice(11, 13)) * 60 + Number(bj.slice(14, 16));
      const bars: WbBar[] = [];
      for (const line of klines) {
        const parts = line.split(",");
        const date = parts[0] ?? "";
        const close = parts[1] ? Number.parseFloat(parts[1]) : NaN;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close <= 0) continue;
        if (date > bjToday) continue; // night-session bar, still trading
        if (date === bjToday && bjMinutes < 15 * 60 + 5) continue; // day session not closed
        const hi = parts[2] ? Number.parseFloat(parts[2]) : NaN;
        const lo = parts[3] ? Number.parseFloat(parts[3]) : NaN;
        bars.push({
          date,
          close,
          adjClose: close,
          high: Number.isFinite(hi) && hi > 0 ? hi : null,
          low: Number.isFinite(lo) && lo > 0 ? lo : null,
        });
      }
      bars.sort((x, y) => (x.date < y.date ? -1 : 1));
      return { bars, longName: json.data?.name ?? "", currency: "CNY" };
  };
  try {
    return await Promise.any(hosts.map(oneHost));
  } catch {
    throw new Error(`东财期货 ${secid} 日线拉取失败（三镜像均未响应）`);
  }
}

async function fetchWbBarsFilled(
  symbol: string,
  years = 5,
  fromDate?: string,
  fast = false,
): Promise<{ bars: WbBar[]; longName: string; currency: string }> {
  if (symbol.startsWith("EMF:")) {
    if (fast) {
      // Core round races Sina + EM mirrors instead of stacking a
      // Sina timeout in front of the EM fallback.
      return Promise.any([
        fetchSinaFuturesBars(symbol, years, fromDate, true),
        fetchEmFuturesBars(symbol, years, fromDate),
      ]);
    }
    try {
      return await fetchSinaFuturesBars(symbol, years, fromDate);
    } catch {
      return fetchEmFuturesBars(symbol, years, fromDate);
    }
  }
  const { bars, longName, currency, nullDates } = await fetchWbBars(symbol, years, fromDate, fast);
  return { bars: await fillWbHoles(symbol, bars, nullDates, fast), longName, currency };
}

/** Tail-incremental pool refresh (2026-12-24 刷新再提速): a seeded
 *  symbol re-fetches only the last ~45 days and upserts changed rows,
 *  instead of a 5y download + delete/reinsert of ~1250 rows on every
 *  click. The one event that invalidates stored 前复权 history is a
 *  new dividend/split rescaling adjclose: detected by comparing the
 *  adj/close ratio on overlapping dates — any rescale falls back to
 *  the full 5y replace, so the caliber is unchanged. */
async function refreshWbSymbolBars(ctx: Ctx, symbol: string, fast = false): Promise<void> {
  const db = ctx.db<typeof schema>();
  const agg = await db
    .select({ n: count(), maxDate: max(schema.workbenchPoints.date) })
    .from(schema.workbenchPoints)
    .where(eq(schema.workbenchPoints.symbol, symbol));
  const storedCount = agg[0]?.n ?? 0;
  const maxDate = agg[0]?.maxDate ?? null;
  if (!maxDate || storedCount < 200) {
    const { bars } = await fetchWbBarsFilled(symbol, 5, undefined, fast);
    if (bars.length < 20) throw new Error(`仅 ${bars.length} 个数据点`);
    await storeWbBars(ctx, symbol, bars);
    return;
  }
  // 75d tail while recent bars still lack intraday extremes (pre-
  // 2026-12-24 rows), so the 30日高/低 window backfills in one round.
  const fromDate = shiftDate(maxDate, -75);
  const storedTail = await db
    .select()
    .from(schema.workbenchPoints)
    .where(and(eq(schema.workbenchPoints.symbol, symbol), gte(schema.workbenchPoints.date, fromDate)));
  const storedByDate = new Map(storedTail.map((r) => [r.date, r]));
  const { bars } = await fetchWbBarsFilled(symbol, 5, fromDate, fast);
  if (bars.length < 5) throw new Error(`尾部仅 ${bars.length} 个数据点`);
  let rescaled = false;
  for (const b of bars) {
    const old = storedByDate.get(b.date);
    if (!old || old.close <= 0 || b.close <= 0) continue;
    const oldRatio = old.adjClose / old.close;
    const newRatio = b.adjClose / b.close;
    if (Math.abs(newRatio - oldRatio) > 2e-6 * Math.max(1, Math.abs(oldRatio))) {
      rescaled = true;
      break;
    }
  }
  if (rescaled) {
    const full = await fetchWbBarsFilled(symbol, 5, undefined, fast);
    if (full.bars.length < 20) throw new Error(`仅 ${full.bars.length} 个数据点`);
    await storeWbBars(ctx, symbol, full.bars);
    return;
  }
  const toWrite = bars.filter((b) => {
    const old = storedByDate.get(b.date);
    return (
      !old ||
      Math.abs(old.close - b.close) > 1e-9 ||
      Math.abs(old.adjClose - b.adjClose) > 1e-9 ||
      (b.high != null && old.high == null) ||
      (b.low != null && old.low == null)
    );
  });
  for (let i = 0; i < toWrite.length; i += 400) {
    await db
      .insert(schema.workbenchPoints)
      .values(
        toWrite
          .slice(i, i + 400)
          .map((b) => ({ symbol, date: b.date, close: b.close, adjClose: b.adjClose, high: b.high, low: b.low })),
      )
      .onConflictDoUpdate({
        target: [schema.workbenchPoints.symbol, schema.workbenchPoints.date],
        set: {
          close: sql`excluded.close`,
          adjClose: sql`excluded.adj_close`,
          high: sql`coalesce(excluded.high, ${schema.workbenchPoints.high})`,
          low: sql`coalesce(excluded.low, ${schema.workbenchPoints.low})`,
        },
      });
  }
  // Keep the stored window bounded like the old full replace did.
  const pruneBefore = shiftDate(maxDate, -1930);
  await db
    .delete(schema.workbenchPoints)
    .where(and(eq(schema.workbenchPoints.symbol, symbol), lt(schema.workbenchPoints.date, pruneBefore)));
}

async function storeWbBars(ctx: Ctx, symbol: string, bars: WbBar[]): Promise<void> {
  if (bars.length === 0) return;
  const db = ctx.db<typeof schema>();
  await db.delete(schema.workbenchPoints).where(eq(schema.workbenchPoints.symbol, symbol));
  const CHUNK = 400;
  for (let i = 0; i < bars.length; i += CHUNK) {
    await db.insert(schema.workbenchPoints).values(
      bars
        .slice(i, i + CHUNK)
        .map((b) => ({ symbol, date: b.date, close: b.close, adjClose: b.adjClose, high: b.high, low: b.low })),
    );
  }
}

// ---------------------------------------------------------------------------
// Symbol resolution: alias → code pattern → Eastmoney suggest
// ---------------------------------------------------------------------------

export const WB_ALIASES: Record<string, WbSymbol> = {
  黄金: { symbol: "518880.SS", displayCode: "518880.SH", name: "黄金ETF华安", market: "A股" },
  沪深300: { symbol: "000300.SS", displayCode: "000300.SH", name: "沪深300", market: "指数" },
  标普500: { symbol: "VOO", displayCode: "VOO.US", name: "标普500 ETF-Vanguard", market: "美股" },
  纳斯达克100: { symbol: "QQQM", displayCode: "QQQM.US", name: "纳斯达克100指数ETF-Invesco", market: "美股" },
  纳指100: { symbol: "QQQM", displayCode: "QQQM.US", name: "纳斯达克100指数ETF-Invesco", market: "美股" },
  恒生科技: { symbol: "3033.HK", displayCode: "03033.HK", name: "恒生科技ETF南方", market: "港股" },
  恒生指数: { symbol: "^HSI", displayCode: "HSI", name: "恒生指数", market: "指数" },
  上证指数: { symbol: "000001.SS", displayCode: "000001.SH", name: "上证指数", market: "指数" },
  红利低波: { symbol: "515450.SS", displayCode: "515450.SH", name: "红利低波50ETF南方", market: "A股" },
};

// 常用标的本地名单 (2026-12-23 联想提速): ETFs / HK leaders the
// cloud-map constituents do not cover, so the add-bar suggest can
// answer instantly from the local index (pool + cloud constituents
// + this list) without waiting on a remote search. `alt` carries
// extra match keywords （中文名/英文名） for the matcher.
export type WbCommon = WbSymbol & { type: string; alt: string };
const wbUs = (code: string, name: string, type: string, alt = ""): WbCommon => ({
  symbol: code.replace(/\./g, "-"),
  displayCode: `${code}.US`,
  name,
  market: "美股",
  type,
  alt,
});
const wbCn = (code: string, name: string, alt = ""): WbCommon => {
  const sh = /^[569]/.test(code);
  return {
    symbol: `${code}.${sh ? "SS" : "SZ"}`,
    displayCode: `${code}.${sh ? "SH" : "SZ"}`,
    name,
    market: "A股",
    type: "ETF",
    alt,
  };
};
const wbHk = (code: string, name: string, alt = ""): WbCommon => ({
  symbol: `${code.replace(/^0+/, "").padStart(4, "0")}.HK`,
  displayCode: `${code.padStart(5, "0")}.HK`,
  name,
  market: "港股",
  type: "股票",
  alt,
});
export const WB_COMMON: WbCommon[] = [
  wbUs("VOO", "标普500 ETF-Vanguard", "ETF", "标普500 sp500"),
  wbUs("QQQ", "纳斯达克100 ETF-Invesco", "ETF", "纳指100 nasdaq"),
  wbUs("QQQM", "纳斯达克100指数ETF-Invesco", "ETF", "纳指100 nasdaq"),
  wbUs("SPY", "标普500 ETF-SPDR", "ETF", "标普500 sp500"),
  wbUs("IVV", "标普500 ETF-iShares", "ETF", "标普500"),
  wbUs("VTI", "全美股市 ETF-Vanguard", "ETF", "美国全市场"),
  wbUs("VT", "全球股市 ETF-Vanguard", "ETF", "全球股票"),
  wbUs("VXUS", "美国外全球 ETF-Vanguard", "ETF", "国际股票"),
  wbUs("DIA", "道琼斯 ETF-SPDR", "ETF", "道指 dow"),
  wbUs("IWM", "罗素2000 ETF-iShares", "ETF", "小盘股 russell"),
  wbUs("SCHD", "美国红利 ETF-Schwab", "ETF", "红利股息 dividend"),
  wbUs("JEPI", "股票收益 ETF-JPMorgan", "ETF", "备兑收益"),
  wbUs("GLD", "黄金 ETF-SPDR", "ETF", "黄金 gold"),
  wbUs("SLV", "白银 ETF-iShares", "ETF", "白银 silver"),
  wbUs("TLT", "20年+美债 ETF-iShares", "ETF", "长期美债 国债"),
  wbUs("IEF", "7-10年美债 ETF-iShares", "ETF", "中期美债 国债"),
  wbUs("SHY", "1-3年美债 ETF-iShares", "ETF", "短期美债 国债"),
  wbUs("BIL", "1-3月美债 ETF-SPDR", "ETF", "短债 现金"),
  wbUs("SGOV", "0-3月美债 ETF-iShares", "ETF", "短债 现金"),
  wbUs("SMH", "半导体 ETF-VanEck", "ETF", "半导体 芯片"),
  wbUs("SOXX", "半导体 ETF-iShares", "ETF", "半导体 芯片"),
  wbUs("ARKK", "创新 ETF-ARK", "ETF", "木头姐"),
  wbUs("XLK", "科技板块 ETF-SPDR", "ETF", "科技"),
  wbUs("XLF", "金融板块 ETF-SPDR", "ETF", "金融 银行"),
  wbUs("XLE", "能源板块 ETF-SPDR", "ETF", "能源 石油"),
  wbUs("XLV", "医疗板块 ETF-SPDR", "ETF", "医疗 医药"),
  wbUs("AAPL", "苹果", "股票", "apple iphone"),
  wbUs("MSFT", "微软", "股票", "microsoft"),
  wbUs("NVDA", "英伟达", "股票", "nvidia gpu"),
  wbUs("AMZN", "亚马逊", "股票", "amazon"),
  wbUs("GOOGL", "谷歌", "股票", "google alphabet"),
  wbUs("META", "Meta", "股票", "脸书 facebook"),
  wbUs("TSLA", "特斯拉", "股票", "tesla"),
  wbUs("AVGO", "博通", "股票", "broadcom"),
  wbUs("BRK.B", "伯克希尔哈撒韦", "股票", "巴菲特 berkshire"),
  wbUs("TSM", "台积电", "股票", "tsmc"),
  wbUs("BABA", "阿里巴巴", "股票", "alibaba"),
  wbUs("PDD", "拼多多", "股票", "pinduoduo temu"),
  wbCn("510300", "沪深300ETF华泰柏瑞", "沪深300"),
  wbCn("510500", "中证500ETF南方", "中证500"),
  wbCn("512100", "中证1000ETF南方", "中证1000"),
  wbCn("159915", "创业板ETF易方达", "创业板"),
  wbCn("588000", "科创50ETF华夏", "科创50"),
  wbCn("510050", "上证50ETF华夏", "上证50"),
  wbCn("515450", "红利低波50ETF南方", "红利低波 红利"),
  wbCn("512890", "红利低波ETF华泰柏瑞", "红利低波 红利"),
  wbCn("518880", "黄金ETF华安", "黄金"),
  wbCn("159934", "黄金ETF易方达", "黄金"),
  wbCn("512880", "证券ETF国泰", "券商 证券"),
  wbCn("512690", "酒ETF鹏华", "白酒"),
  wbCn("159941", "纳指ETF广发", "纳斯达克100 纳指"),
  wbCn("513500", "标普500ETF博时", "标普500"),
  wbCn("513100", "纳指ETF国泰", "纳斯达克100 纳指"),
  wbCn("513180", "恒生科技ETF华夏", "恒生科技"),
  wbCn("159920", "恒生ETF华夏", "恒生指数"),
  wbCn("511010", "国债ETF国泰", "国债 债券"),
  wbCn("511880", "银华日利ETF", "货币基金 现金"),
  wbCn("159001", "货币ETF易方达", "货币基金 现金"),
  wbHk("00700", "腾讯控股", "腾讯 tencent"),
  wbHk("09988", "阿里巴巴-W", "阿里 alibaba"),
  wbHk("03690", "美团-W", "美团 meituan"),
  wbHk("01810", "小米集团-W", "小米 xiaomi"),
  wbHk("00941", "中国移动", "移动"),
  wbHk("00883", "中国海洋石油", "中海油"),
  wbHk("02318", "中国平安", "平安保险"),
  wbHk("01299", "友邦保险", "友邦 aia"),
  wbHk("00388", "香港交易所", "港交所"),
  wbHk("09618", "京东集团-SW", "京东 jd"),
  wbHk("09888", "百度集团-SW", "百度 baidu"),
  wbHk("01024", "快手-W", "快手 kuaishou"),
  wbHk("02015", "理想汽车-W", "理想 li auto"),
  wbHk("09868", "小鹏汽车-W", "小鹏 xpeng"),
  wbHk("09866", "蔚来-SW", "蔚来 nio"),
  wbHk("03033", "恒生科技ETF南方", "恒生科技"),
  wbHk("02800", "盈富基金", "恒生指数"),
];


// 期货主力连续目录 (2026-12-24, owner: 标的池可加 A股期货和国际期货).
// Domestic: Eastmoney push2 主连 secids, probe-verified 2026-12-24
// (all 67 answered ulist with live prints at ~01:00 CST night
// session; push2his kline history verified for 113.AUM back to
// 2021). Symbol encodes the secid as EMF:<mkt>.<CODE>M so the live
// layer and bar fetcher can route it without a schema change.
// International: Yahoo continuous contracts (GC=F …), chart+quote
// probe-verified; DX=F / HSI=F do not exist on Yahoo, so 美元指数
// uses DX-Y.NYB and 恒生指数期货 is omitted rather than faked.
const wbFutCn = (mkt: string, code: string, variety: string, exchange: string, alt = ""): WbCommon => ({
  symbol: `EMF:${mkt}.${code}M`,
  displayCode: `${code}主连`,
  name: `${variety}主力连续`,
  market: exchange,
  type: "期货",
  alt: `${alt} ${code.toLowerCase()} ${code.toLowerCase()}m ${code.toLowerCase()}00 期货 主连 主力连续`.trim(),
});
const wbFutIntl = (yahoo: string, code: string, name: string, exchange: string, alt = ""): WbCommon => ({
  symbol: yahoo,
  displayCode: code,
  name: `${name}主力连续`,
  market: exchange,
  type: "期货",
  // 东财国际期货主连写法 GC00W / 常见误写 GC0W / TradingView GC1! /
  // Yahoo GC=F 都能联想到同一主力连续 (2026-12-24 owner 截图 Gc0w).
  alt: `${alt} ${code.toLowerCase()} ${code.toLowerCase()}00w ${code.toLowerCase()}0w ${code.toLowerCase()}1! ${code.toLowerCase()}=f 期货 主连 主力连续`.trim(),
});
export const WB_FUTURES: WbCommon[] = [
  // 中金所 (220)
  wbFutCn("220", "IF", "沪深300股指", "中金所", "沪深300期货 股指期货"),
  wbFutCn("220", "IH", "上证50股指", "中金所", "上证50期货 股指期货"),
  wbFutCn("220", "IC", "中证500股指", "中金所", "中证500期货 股指期货"),
  wbFutCn("220", "IM", "中证1000股指", "中金所", "中证1000期货 股指期货"),
  wbFutCn("220", "T", "10年期国债", "中金所", "十债 国债期货"),
  wbFutCn("220", "TF", "5年期国债", "中金所", "五债 国债期货"),
  wbFutCn("220", "TS", "2年期国债", "中金所", "二债 国债期货"),
  wbFutCn("220", "TL", "30年期国债", "中金所", "三十债 国债期货"),
  // 上期所 (113)
  wbFutCn("113", "AU", "沪金", "上期所", "黄金期货"),
  wbFutCn("113", "AG", "沪银", "上期所", "白银期货"),
  wbFutCn("113", "CU", "沪铜", "上期所", "铜期货"),
  wbFutCn("113", "AL", "沪铝", "上期所", "铝期货"),
  wbFutCn("113", "ZN", "沪锌", "上期所", "锌期货"),
  wbFutCn("113", "NI", "沪镍", "上期所", "镍期货"),
  wbFutCn("113", "SN", "沪锡", "上期所", "锡期货"),
  wbFutCn("113", "RB", "螺纹钢", "上期所", "螺纹"),
  wbFutCn("113", "HC", "热卷", "上期所", "热轧卷板"),
  wbFutCn("113", "FU", "燃油", "上期所", "燃料油"),
  wbFutCn("113", "BU", "沥青", "上期所", ""),
  wbFutCn("113", "RU", "橡胶", "上期所", "天然橡胶"),
  wbFutCn("113", "SP", "纸浆", "上期所", ""),
  wbFutCn("113", "SS", "不锈钢", "上期所", ""),
  wbFutCn("113", "AO", "氧化铝", "上期所", ""),
  wbFutCn("113", "BR", "丁二烯橡胶", "上期所", "合成橡胶"),
  // 上期能源 (142)
  wbFutCn("142", "SC", "原油", "上期能源", "上海原油 原油期货"),
  wbFutCn("142", "LU", "低硫燃油", "上期能源", ""),
  wbFutCn("142", "NR", "20号胶", "上期能源", ""),
  wbFutCn("142", "BC", "国际铜", "上期能源", ""),
  wbFutCn("142", "EC", "欧线集运", "上期能源", "集运指数"),
  // 大商所 (114)
  wbFutCn("114", "I", "铁矿石", "大商所", "铁矿"),
  wbFutCn("114", "JM", "焦煤", "大商所", ""),
  wbFutCn("114", "J", "焦炭", "大商所", ""),
  wbFutCn("114", "M", "豆粕", "大商所", ""),
  wbFutCn("114", "Y", "豆油", "大商所", ""),
  wbFutCn("114", "P", "棕榈油", "大商所", "棕榈"),
  wbFutCn("114", "C", "玉米", "大商所", ""),
  wbFutCn("114", "CS", "玉米淀粉", "大商所", "淀粉"),
  wbFutCn("114", "A", "豆一", "大商所", "大豆"),
  wbFutCn("114", "B", "豆二", "大商所", ""),
  wbFutCn("114", "L", "聚乙烯", "大商所", "塑料"),
  wbFutCn("114", "PP", "聚丙烯", "大商所", ""),
  wbFutCn("114", "V", "PVC", "大商所", "聚氯乙烯"),
  wbFutCn("114", "EG", "乙二醇", "大商所", ""),
  wbFutCn("114", "EB", "苯乙烯", "大商所", ""),
  wbFutCn("114", "PG", "液化石油气", "大商所", "LPG 液化气"),
  wbFutCn("114", "LH", "生猪", "大商所", ""),
  wbFutCn("114", "JD", "鸡蛋", "大商所", ""),
  // 郑商所 (115)
  wbFutCn("115", "TA", "PTA", "郑商所", "精对苯二甲酸"),
  wbFutCn("115", "MA", "甲醇", "郑商所", ""),
  wbFutCn("115", "CF", "棉花", "郑商所", ""),
  wbFutCn("115", "SR", "白糖", "郑商所", ""),
  wbFutCn("115", "SA", "纯碱", "郑商所", ""),
  wbFutCn("115", "FG", "玻璃", "郑商所", ""),
  wbFutCn("115", "OI", "菜籽油", "郑商所", "菜油"),
  wbFutCn("115", "RM", "菜籽粕", "郑商所", "菜粕"),
  wbFutCn("115", "AP", "苹果", "郑商所", ""),
  wbFutCn("115", "CJ", "红枣", "郑商所", ""),
  wbFutCn("115", "UR", "尿素", "郑商所", ""),
  wbFutCn("115", "PF", "短纤", "郑商所", ""),
  wbFutCn("115", "PX", "对二甲苯", "郑商所", ""),
  wbFutCn("115", "SH", "烧碱", "郑商所", ""),
  wbFutCn("115", "SM", "锰硅", "郑商所", ""),
  wbFutCn("115", "SF", "硅铁", "郑商所", ""),
  wbFutCn("115", "PK", "花生", "郑商所", ""),
  // 广期所 (225)
  wbFutCn("225", "LC", "碳酸锂", "广期所", ""),
  wbFutCn("225", "SI", "工业硅", "广期所", ""),
  wbFutCn("225", "PS", "多晶硅", "广期所", ""),
  // 国际期货 (Yahoo 连续合约)
  wbFutIntl("GC=F", "GC", "COMEX黄金", "COMEX", "黄金期货 gold"),
  wbFutIntl("SI=F", "SI", "COMEX白银", "COMEX", "白银期货 silver"),
  wbFutIntl("HG=F", "HG", "COMEX铜", "COMEX", "铜期货 copper"),
  wbFutIntl("PL=F", "PL", "COMEX铂金", "COMEX", "铂金期货 platinum"),
  wbFutIntl("PA=F", "PA", "COMEX钯金", "COMEX", "钯金期货 palladium"),
  wbFutIntl("CL=F", "CL", "WTI原油", "NYMEX", "原油期货 oil crude"),
  wbFutIntl("NG=F", "NG", "NYMEX天然气", "NYMEX", "天然气期货 natural gas"),
  wbFutIntl("HO=F", "HO", "NYMEX取暖油", "NYMEX", ""),
  wbFutIntl("ES=F", "ES", "标普500期货", "CME", "标普期货 sp500"),
  wbFutIntl("NQ=F", "NQ", "纳指100期货", "CME", "纳斯达克期货 nasdaq"),
  wbFutIntl("YM=F", "YM", "道指期货", "CME", "道琼斯期货 dow"),
  wbFutIntl("RTY=F", "RTY", "罗素2000期货", "CME", "russell"),
  wbFutIntl("ZB=F", "ZB", "30年美债期货", "CBOT", "美债期货"),
  wbFutIntl("ZN=F", "ZN", "10年美债期货", "CBOT", "美债期货"),
  wbFutIntl("ZF=F", "ZF", "5年美债期货", "CBOT", "美债期货"),
  wbFutIntl("ZT=F", "ZT", "2年美债期货", "CBOT", "美债期货"),
  wbFutIntl("ZS=F", "ZS", "CBOT大豆", "CBOT", "大豆期货 soybean"),
  wbFutIntl("ZC=F", "ZC", "CBOT玉米", "CBOT", "玉米期货 corn"),
  wbFutIntl("ZW=F", "ZW", "CBOT小麦", "CBOT", "小麦期货 wheat"),
  wbFutIntl("ZL=F", "ZL", "CBOT豆油", "CBOT", ""),
  wbFutIntl("ZM=F", "ZM", "CBOT豆粕", "CBOT", ""),
  wbFutIntl("KC=F", "KC", "ICE咖啡", "ICE", "咖啡期货 coffee"),
  wbFutIntl("SB=F", "SB", "ICE原糖", "ICE", "原糖期货 sugar"),
  wbFutIntl("CT=F", "CT", "ICE棉花", "ICE", "棉花期货 cotton"),
  wbFutIntl("CC=F", "CC", "ICE可可", "ICE", "可可期货 cocoa"),
  {
    symbol: "DX-Y.NYB",
    displayCode: "DXY",
    name: "美元指数",
    market: "ICE",
    type: "期货",
    alt: "美元指数期货 dxy dollar 期货",
  },
  wbFutIntl("6E=F", "6E", "欧元期货", "CME", "euro"),
  wbFutIntl("6J=F", "6J", "日元期货", "CME", "yen"),
  wbFutIntl("BTC=F", "BTC", "比特币期货", "CME", "bitcoin"),
  wbFutIntl("ETH=F", "ETH", "以太坊期货", "CME", "ethereum"),
];
WB_COMMON.push(...WB_FUTURES);

export type EmSuggestRow = {
  Code?: string;
  Name?: string;
  Classify?: string;
  MktNum?: string;
  SecurityTypeName?: string;
};

export async function emSuggest(input: string, timeoutMs = 15000): Promise<EmSuggestRow[]> {
  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(input)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`东方财富搜索 HTTP ${res.status}`);
  const json = (await res.json()) as { QuotationCodeTable?: { Data?: EmSuggestRow[] } };
  return json.QuotationCodeTable?.Data ?? [];
}

export function emRowToSymbol(row: EmSuggestRow): WbSymbol | null {
  const code = (row.Code ?? "").trim();
  const name = (row.Name ?? "").trim();
  if (!code || !name) return null;
  switch (row.MktNum) {
    case "1": // 上海
      return { symbol: `${code}.SS`, displayCode: `${code}.SH`, name, market: row.Classify === "Index" ? "指数" : "A股" };
    case "0": // 深圳
      return { symbol: `${code}.SZ`, displayCode: `${code}.SZ`, name, market: row.Classify === "Index" ? "指数" : "A股" };
    case "116": {
      // 港股： Yahoo wants the 4-digit form (0700.HK), display keeps 00700.HK
      const yahooCode = code.replace(/^0+/, "").padStart(4, "0");
      return { symbol: `${yahooCode}.HK`, displayCode: `${code.padStart(5, "0")}.HK`, name, market: "港股" };
    }
    case "105":
    case "106":
    case "107": // 美股 NASDAQ / NYSE / AMEX
      return { symbol: code.replace(/\./g, "-"), displayCode: `${code}.US`, name, market: "美股" };
    default:
      return null;
  }
}

export const EM_OK_CLASSIFY = new Set(["AStock", "Fund", "HK", "UsStock", "Index"]);

/** Resolve free text (code or name) to a tradable symbol. Throws with
 *  a user-readable reason when nothing matches. */
async function resolveWbQuery(rawQuery: string): Promise<WbSymbol> {
  const query = rawQuery.trim();
  if (!query) throw new Error("先输入代码或名称。");
  const alias = WB_ALIASES[query] ?? WB_ALIASES[query.toUpperCase()];
  if (alias) return alias;

  // Local common list, case-insensitive (Voo = VOO): exact code /
  // display code / name resolves instantly, no remote round-trip.
  const upperQ = query.toUpperCase();
  const common = WB_COMMON.find(
    (c) =>
      c.symbol.toUpperCase() === upperQ ||
      c.displayCode.toUpperCase() === upperQ ||
      c.name === query,
  );
  if (common) {
    return { symbol: common.symbol, displayCode: common.displayCode, name: common.name, market: common.market };
  }

  // Futures: bare code (AU/RB/IF domestic, GC/CL/ES/NQ international
  // — SI/ZN exist on both sides, the international contract wins the
  // bare code and the domestic one stays reachable as SI主连/沪锌),
  // variety name prefix （螺纹/碳酸锂/沪金）, or Yahoo form GC=F.
  // 主连写法容错: GC00W / Gc0w / CL1! / ES=F 归一到裸代码 GC/CL/ES.
  const futNorm = upperQ.replace(/0+W$/, "").replace(/1!$/, "").replace(/=F$/, "");
  const futByCode = WB_FUTURES.filter(
    (f) => f.displayCode.replace(/主连$/, "").toUpperCase() === futNorm,
  );
  if (futByCode.length > 0) {
    const pick = futByCode.find((f) => !f.symbol.startsWith("EMF:")) ?? (futByCode[0] as WbCommon);
    return { symbol: pick.symbol, displayCode: pick.displayCode, name: pick.name, market: pick.market };
  }
  if (/^[A-Z0-9]{1,4}=F$/.test(upperQ)) {
    const hit = WB_FUTURES.find((f) => f.symbol === upperQ);
    if (hit) return { symbol: hit.symbol, displayCode: hit.displayCode, name: hit.name, market: hit.market };
    return { symbol: upperQ, displayCode: upperQ.replace(/=F$/, ""), name: "", market: "期货" };
  }
  if (query.length >= 2 && /[\u4e00-\u9fff]/.test(query)) {
    const futByName = WB_FUTURES.find(
      (f) => f.name.startsWith(query) || f.alt.split(/\s+/).includes(query),
    );
    if (futByName) {
      return { symbol: futByName.symbol, displayCode: futByName.displayCode, name: futByName.name, market: futByName.market };
    }
  }

  // Explicit suffix forms: 515450.SH / 159915.SZ / 00700.HK / VOO.US
  const suffix = query.toUpperCase().match(/^([A-Z0-9.-]+)\.(SH|SS|SZ|HK|US)$/);
  if (suffix) {
    const code = suffix[1] as string;
    const mkt = suffix[2] as string;
    const base: WbSymbol =
      mkt === "SH" || mkt === "SS"
        ? { symbol: `${code}.SS`, displayCode: `${code}.SH`, name: "", market: "A股" }
        : mkt === "SZ"
          ? { symbol: `${code}.SZ`, displayCode: `${code}.SZ`, name: "", market: "A股" }
          : mkt === "HK"
            ? {
                symbol: `${code.replace(/^0+/, "").padStart(4, "0")}.HK`,
                displayCode: `${code.padStart(5, "0")}.HK`,
                name: "",
                market: "港股",
              }
            : { symbol: code.replace(/\./g, "-"), displayCode: `${code}.US`, name: "", market: "美股" };
    // Fill the Chinese name from Eastmoney when it knows the code.
    try {
      const rows = await emSuggest(code, 2500);
      const hit = rows.map(emRowToSymbol).find((s) => s && s.symbol === base.symbol);
      if (hit) return { ...base, name: hit.name, market: hit.market };
    } catch {
      // Name falls back to Yahoo's longName at fetch time.
    }
    return base;
  }

  // Bare 6-digit A-share code: exchange by prefix, name via Eastmoney.
  if (/^\d{6}$/.test(query)) {
    const sh = /^[569]/.test(query) || /^11/.test(query);
    const base: WbSymbol = {
      symbol: `${query}.${sh ? "SS" : "SZ"}`,
      displayCode: `${query}.${sh ? "SH" : "SZ"}`,
      name: "",
      market: "A股",
    };
    try {
      const rows = await emSuggest(query, 2500);
      const hit = rows.map(emRowToSymbol).find((s) => s && s.symbol === base.symbol);
      if (hit) return { ...base, name: hit.name, market: hit.market };
    } catch {
      // fall through with Yahoo name
    }
    return base;
  }

  // Name or US ticker: Eastmoney suggest, tradable rows only.
  const rows = await emSuggest(query, 6000);
  const candidates = rows
    .filter((r) => EM_OK_CLASSIFY.has(r.Classify ?? ""))
    .map(emRowToSymbol)
    .filter((s): s is WbSymbol => s !== null);
  if (candidates.length > 0) {
    const upper = query.toUpperCase();
    return (
      candidates.find((c) => c.displayCode.toUpperCase().startsWith(`${upper}.`)) ??
      candidates.find((c) => c.name === query) ??
      candidates.find((c) => c.name.startsWith(query)) ??
      (candidates[0] as WbSymbol)
    );
  }

  // Last resort: a bare US ticker Yahoo may know even if suggest didn't.
  if (/^[A-Za-z][A-Za-z.-]{0,9}$/.test(query)) {
    const code = query.toUpperCase();
    return { symbol: code.replace(/\./g, "-"), displayCode: `${code}.US`, name: "", market: "美股" };
  }
  throw new Error(`没有找到「${query}」对应的标的，换个代码或名称试试（如 510300 / 沪深300 / VOO / 黄金）。`);
}

// ---------------------------------------------------------------------------
// Computation: return matrix + weekly RSI(14)
// ---------------------------------------------------------------------------

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Return % from the last bar on/before `targetDate` to the last bar. */
function wbReturn(bars: WbBar[], targetDate: string): number | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  let base: WbBar | null = null;
  for (const b of bars) {
    if (b.date <= targetDate) base = b;
    else break;
  }
  if (!base || base.date === last.date || base.adjClose <= 0) return null;
  return Math.round(((last.adjClose / base.adjClose - 1) * 100 + Number.EPSILON) * 100) / 100;
}

function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0 Sun … 6 Sat
  const back = dow === 0 ? 6 : dow - 1;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

type WbRsi = {
  value: number;
  prev: number | null;
  percentile: number; // rank among trailing 52 weekly RSI values, 0-100
  streak: number; // consecutive complete weeks in the current zone (0 = neutral)
  streakKind: "overbought" | "oversold" | "none";
  weekDate: string; // last complete week's final trading day
  weeklyCloses: number[]; // trailing 52 complete-week adj closes (sparkline)
  // Wilder state after the last complete week + its adj close: the
  // client rolls one more Wilder step with the live price to show a
  // labelled 盘中预估 RSI (never passed off as the close reading).
  avgGain: number;
  avgLoss: number;
  lastWeeklyClose: number;
};

/** Weekly RSI(14), Wilder smoothing, on complete weeks only: the
 *  current (Beijing) week's bar is excluded until the week ends, so
 *  the reading never moves intraday on a half-finished week. */
function wbWeeklyRsi(bars: WbBar[]): WbRsi | null {
  const bjToday = bjDateTimeText(new Date()).slice(0, 10);
  const currentMonday = mondayOf(bjToday);
  const weeks = new Map<string, WbBar>();
  for (const b of bars) {
    const mon = mondayOf(b.date);
    if (mon >= currentMonday) continue; // incomplete week
    weeks.set(mon, b); // last trading day of the week wins
  }
  const weekly = [...weeks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, b]) => b);
  if (weekly.length < 20) return null;
  const closes = weekly.map((b) => b.adjClose);
  const period = 14;
  const rsiSeries: number[] = [];
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = (closes[i] as number) - (closes[i - 1] as number);
    const gain = Math.max(diff, 0);
    const loss = Math.max(-diff, 0);
    if (i <= period) {
      avgGain += gain / period;
      avgLoss += loss / period;
      if (i < period) continue;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    const rsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    rsiSeries.push(Math.round(rsi * 10) / 10);
  }
  if (rsiSeries.length === 0) return null;
  const value = rsiSeries[rsiSeries.length - 1] as number;
  const prev = rsiSeries.length > 1 ? (rsiSeries[rsiSeries.length - 2] as number) : null;
  const window52 = rsiSeries.slice(-52);
  const percentile = Math.round((window52.filter((v) => v <= value).length / window52.length) * 100);
  let streak = 0;
  let streakKind: WbRsi["streakKind"] = "none";
  if (value > 70 || value < 30) {
    streakKind = value > 70 ? "overbought" : "oversold";
    for (let i = rsiSeries.length - 1; i >= 0; i--) {
      const v = rsiSeries[i] as number;
      if (streakKind === "overbought" ? v > 70 : v < 30) streak++;
      else break;
    }
  }
  const lastWeek = weekly[weekly.length - 1] as WbBar;
  return {
    value,
    prev,
    percentile,
    streak,
    streakKind,
    weekDate: lastWeek.date,
    weeklyCloses: closes.slice(-52).map((v) => Math.round(v * 10000) / 10000),
    avgGain,
    avgLoss,
    lastWeeklyClose: lastWeek.adjClose,
  };
}

// ---------------------------------------------------------------------------
// Market temperature
// ---------------------------------------------------------------------------

export type WbTemp = {
  key: "dividend" | "vix" | "vxn" | "cnn";
  value: number | null;
  date: string;
  status: string;
  source: string;
  note: string;
  // Dividend thermometer only: NQ078 sub-indices + official history
  // tail for the sparkline. Other cards carry null / [].
  sub: { valuation: number | null; crowding: number | null; sentiment: number | null } | null;
  history: number[];
  historyFrom: string;
  // Update-frequency label shown on the card （实时层 2026-12-23):
  // dividend is an official daily print, VIX/VXN/CNN ride the live
  // layer intraday. `live` marks a value that came from live_quotes.
  freq: string;
  live: boolean;
  // Range extremes for the card's N日低/高 + 区间位. VIX/VXN use
  // daily intraday high/low over the trailing 90 trading days
  // (行情软件口径 — close extremes understated the Nov spike:
  // VIX close-high 35.89 vs intraday 40.03); CNN has no OHLC and
  // the dividend thermometer is an official daily print, so both
  // stay on close/official caliber and say so via rangeBasis.
  rangeHigh: number | null;
  rangeLow: number | null;
  rangeDays: number;
  rangeBasis: "intraday" | "close" | "official";
};

async function lastSeriesPoint(
  ctx: Ctx,
  key: string,
): Promise<{ date: string; value: number } | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.seriesPoints)
    .where(eq(schema.seriesPoints.seriesKey, key))
    .orderBy(desc(schema.seriesPoints.date))
    .limit(1);
  const r = rows[0];
  return r ? { date: r.date, value: r.value } : null;
}

/** Official 南方基金 section names/descriptions (NQ078 configInfoList,
 *  verified 2026-12-23): 0-20 超低温 / 20-40 低温 / 40-60 中温 /
 *  60-80 高温 / 80-100 超高温. */
function dividendStatus(v: number): string {
  if (v <= 20) return "超低温 · 宜分批布局";
  if (v <= 40) return "低温 · 宜逢低分批买入";
  if (v <= 60) return "中温 · 坚持定投更从容";
  if (v <= 80) return "高温 · 宜适度防御";
  return "超高温 · 谨慎追高";
}
function vixStatus(v: number): string {
  if (v < 15) return "平静 · 过度乐观区";
  if (v < 25) return "正常震荡区";
  if (v < 35) return "警觉区";
  return "极端恐慌 · 分批买点";
}
function vxnStatus(v: number): string {
  if (v < 20) return "平静区";
  if (v < 40) return "常态区间";
  return "高恐慌 · 买入参考区";
}

/** Recent daily closes for a temperature sparkline (ascending). */
async function seriesHistory(
  ctx: Ctx,
  key: string,
  limit = 90,
): Promise<{ values: number[]; from: string }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.seriesPoints)
    .where(eq(schema.seriesPoints.seriesKey, key))
    .orderBy(desc(schema.seriesPoints.date))
    .limit(limit);
  const asc = [...rows].reverse();
  return { values: asc.map((r) => r.value), from: asc[0]?.date ?? "" };
}

type TempExtremes = Record<
  string,
  { high: number; low: number; days: number; asOf: string }
>;

/** Trailing-90-trading-day intraday extremes for VIX/VXN, refreshed
 *  by the workbench stage from Yahoo daily OHLC (^VIX/^VXN) and kept
 *  in workbench_settings. The client overlays today's live day
 *  high/low on top, so the range rolls intraday too. */
async function refreshTempExtremes(ctx: Ctx, fast = false): Promise<void> {
  const out: TempExtremes = {};
  for (const [key, symbol] of [
    ["vix", "^VIX"],
    ["vxn", "^VXN"],
  ] as const) {
    const { bars } = await fetchWbBars(
      symbol,
      1,
      shiftDate(bjDateTimeText(new Date()).slice(0, 10), -220),
      fast,
    );
    const window = bars.slice(-90);
    const highs = window.map((b) => b.high ?? b.close);
    const lows = window.map((b) => b.low ?? b.close);
    if (window.length < 30) throw new Error(`${symbol} 极值窗口仅 ${window.length} 根日线`);
    out[key] = {
      high: Math.round(Math.max(...highs) * 100) / 100,
      low: Math.round(Math.min(...lows) * 100) / 100,
      days: window.length,
      asOf: (window[window.length - 1] as WbBar).date,
    };
  }
  await wbSetSetting(ctx, "temp_extremes_90d", JSON.stringify(out));
}

async function readTempExtremes(ctx: Ctx): Promise<TempExtremes> {
  const raw = await wbSetting(ctx, "temp_extremes_90d");
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as TempExtremes;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function wbTemps(ctx: Ctx): Promise<WbTemp[]> {
  const db = ctx.db<typeof schema>();
  const [divRows, divHistory, vix, vxn, cnnMeta, cnnSeries, liveRows, vixHist, vxnHist, cnnHist, extremes] = await Promise.all([
    db.select().from(schema.workbenchTemp).where(eq(schema.workbenchTemp.key, "dividend")),
    db
      .select()
      .from(schema.dividendTempHistory)
      .orderBy(desc(schema.dividendTempHistory.date))
      .limit(250),
    lastSeriesPoint(ctx, "vix"),
    lastSeriesPoint(ctx, "vxn"),
    readFearGreedMeta(ctx),
    lastSeriesPoint(ctx, "fear_greed_cnn"),
    db
      .select()
      .from(schema.liveQuotes)
      .where(inArray(schema.liveQuotes.key, ["vix", "vxn", "cnn"])),
    seriesHistory(ctx, "vix"),
    seriesHistory(ctx, "vxn"),
    seriesHistory(ctx, "fear_greed_cnn"),
    readTempExtremes(ctx),
  ]);
  const liveByKey = new Map(liveRows.map((r) => [r.key, r]));
  // Live overlay: an intraday print from live_quotes wins over the
  // stored daily close; its quote time (Beijing) becomes the card's
  // timestamp so freshness is never overstated.
  const liveTemp = (
    key: "vix" | "vxn" | "cnn",
    fallback: { value: number | null; date: string; source: string },
  ): { value: number | null; date: string; source: string; live: boolean } => {
    const q = liveByKey.get(key);
    if (!q) return { ...fallback, live: false };
    return {
      value: q.price,
      date: q.quoteTime ? bjDateTimeText(new Date(q.quoteTime)) : fallback.date,
      // VXN has no real-time leg (Yahoo ^VXN lags ~15min; Sina
      // carries VIX only) — never call its print 盘中实时.
      source: key === "vxn" ? `${q.source} · 延时约15分钟` : `${q.source} · 盘中实时`,
      live: true,
    };
  };
  const div = divRows[0];
  const historyAsc = [...divHistory].reverse();
  const latestHist = historyAsc[historyAsc.length - 1];
  // Sub-indices belong to the official print of the same date; a
  // manual override for a different date shows no sub-indices rather
  // than borrowing another day's.
  const sub =
    latestHist && div?.date === latestHist.date &&
    (latestHist.valuation != null || latestHist.crowding != null || latestHist.sentiment != null)
      ? {
          valuation: latestHist.valuation,
          crowding: latestHist.crowding,
          sentiment: latestHist.sentiment,
        }
      : null;
  const cnnValue = cnnMeta?.score ?? cnnSeries?.value ?? null;
  const cnnDate = cnnMeta
    ? bjDateTimeText(new Date(cnnMeta.timestamp)).slice(0, 10)
    : (cnnSeries?.date ?? "");
  return [
    {
      key: "dividend",
      value: div?.value ?? null,
      date: div?.date ?? "",
      status: div?.value != null ? dividendStatus(div.value) : "暂无数据",
      source: div?.source || "南方基金官方接口 NQ078 / OC065（尚未成功抓取）",
      note:
        div?.note ||
        "南方基金红利低波50温度计官方值，三因子合成：股息率−十债利差、沪深300隐含波动率、成交额占比与换手率。官方每日收盘后更新，随每小时刷新自动抓取；双源都失败时保留上次成功值并标注来源。",
      sub,
      history: historyAsc.map((r) => r.value),
      historyFrom: historyAsc[0]?.date ?? "",
      freq: "每日收盘后更新（官方日频）",
      live: false,
      rangeHigh: historyAsc.length > 0 ? Math.max(...historyAsc.map((r) => r.value)) : null,
      rangeLow: historyAsc.length > 0 ? Math.min(...historyAsc.map((r) => r.value)) : null,
      rangeDays: historyAsc.length,
      rangeBasis: "official" as const,
    },
    (() => {
      const o = liveTemp("vix", {
        value: vix?.value ?? null,
        date: vix?.date ?? "",
        source: "CBOE VIX · Yahoo ^VIX 日线",
      });
      return {
        key: "vix" as const,
        value: o.value,
        date: o.date,
        status: o.value != null ? vixStatus(o.value) : "暂无数据",
        source: o.source,
        note: "买入参考 35：≥35 视为极端恐慌分批买点，<15 属过度乐观；VIX 冲高回落为情绪修复信号。",
        sub: null,
        history: vixHist.values,
        historyFrom: vixHist.from,
        freq: "盘中实时（页面15秒轮询 · 后台2分钟）",
        live: o.live,
        rangeHigh: extremes.vix?.high ?? null,
        rangeLow: extremes.vix?.low ?? null,
        rangeDays: extremes.vix?.days ?? vixHist.values.length,
        rangeBasis: "intraday" as const,
      };
    })(),
    (() => {
      const o = liveTemp("vxn", {
        value: vxn?.value ?? null,
        date: vxn?.date ?? "",
        source: "CBOE Nasdaq-100 Volatility · Yahoo ^VXN 日线",
      });
      return {
        key: "vxn" as const,
        value: o.value,
        date: o.date,
        status: o.value != null ? vxnStatus(o.value) : "暂无数据",
        source: o.source,
        note: "纳指100期权隐含波动率，常态高于 VIX 约 5–8 点，买入参考 40；与 VIX 同处高位 = 恐慌共振买点。无实时源，Yahoo 报价延时约 15 分钟，卡面标报价时刻。",
        sub: null,
        history: vxnHist.values,
        historyFrom: vxnHist.from,
        freq: "延时约15分钟（Yahoo · 页面15秒轮询）",
        live: o.live,
        rangeHigh: extremes.vxn?.high ?? null,
        rangeLow: extremes.vxn?.low ?? null,
        rangeDays: extremes.vxn?.days ?? vxnHist.values.length,
        rangeBasis: "intraday" as const,
      };
    })(),
    (() => {
      const o = liveTemp("cnn", {
        value: cnnValue,
        date: cnnDate,
        source: "CNN Business Fear & Greed Index",
      });
      return {
        key: "cnn" as const,
        value: o.value,
        date: o.date,
        status: o.value != null ? fgRatingLabel(o.value) : "暂无数据",
        source: o.source,
        note: "七因子合成：股价动能、市场强度、市场宽度、期权比率、避险需求等。≤25 极度恐惧（分批买入），≥75 极度贪婪（防御）。",
        sub: null,
        history: cnnHist.values,
        historyFrom: cnnHist.from,
        freq: "盘中更新（CNN 源站节奏 · 页面15秒轮询）",
        live: o.live,
        rangeHigh: cnnHist.values.length > 0 ? Math.max(...cnnHist.values) : null,
        rangeLow: cnnHist.values.length > 0 ? Math.min(...cnnHist.values) : null,
        rangeDays: cnnHist.values.length,
        rangeBasis: "close" as const,
      };
    })(),
  ];
}

type WbAlert = {
  key: string;
  label: string;
  level: "low" | "high";
  value: number;
  threshold: number;
  unit: string;
  date: string; // data date/time label of the temperature reading
  message: string;
};

export function wbAlerts(temps: WbTemp[], t: WbThresholds): WbAlert[] {
  const bands: Record<WbTemp["key"], { label: string; low: number; high: number; unit: string }> = {
    dividend: { label: "红利温度计", low: t.dividendLow, high: t.dividendHigh, unit: "°" },
    vix: { label: "VIX", low: t.vixLow, high: t.vixHigh, unit: "" },
    vxn: { label: "VXN", low: t.vxnLow, high: t.vxnHigh, unit: "" },
    cnn: { label: "CNN 恐惧贪婪", low: t.cnnLow, high: t.cnnHigh, unit: "" },
  };
  const out: WbAlert[] = [];
  for (const temp of temps) {
    if (temp.value == null) continue;
    const band = bands[temp.key];
    const v = Math.round(temp.value * 100) / 100;
    if (temp.value <= band.low) {
      out.push({
        key: temp.key,
        label: band.label,
        level: "low",
        value: v,
        threshold: band.low,
        unit: band.unit,
        date: temp.date,
        message: `${band.label} ${v}${band.unit} ≤ ${band.low}${band.unit}，已触及下限阈值（${temp.status}）`,
      });
    } else if (temp.value >= band.high) {
      out.push({
        key: temp.key,
        label: band.label,
        level: "high",
        value: v,
        threshold: band.high,
        unit: band.unit,
        date: temp.date,
        message: `${band.label} ${v}${band.unit} ≥ ${band.high}${band.unit}，已触及上限阈值（${temp.status}）`,
      });
    }
  }
  return out;
}

/** Banner dismissal (2026-12-24, owner: 左滑删除提醒）: the owner can
 *  swipe the 阈值提醒已触发 banner away; the dismissal is stored per
 *  trigger signature (metric + direction + threshold) so the same
 *  ongoing trigger never resurrects on refresh/poll/reopen, while a
 *  different metric (or the same metric after it returned to the
 *  normal zone and triggers again) shows afresh. This only silences
 *  the in-page banner — channel dispatch (Bark/邮件/短信/电话） and
 *  its cooldown read wbAlerts directly and are untouched. */
export function wbAlertSig(a: { key: string; level: string; threshold: number }): string {
  return `${a.key}:${a.level}:${a.threshold}`;
}

const WB_ALERT_SIG_RE = /^(dividend|vix|vxn|cnn):(low|high):-?\d+(\.\d+)?$/;

async function wbDismissedAlertSigs(ctx: Ctx): Promise<string[]> {
  const raw = await wbSetting(ctx, "alert_dismissed");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is string => typeof s === "string" && WB_ALERT_SIG_RE.test(s));
  } catch {
    return [];
  }
}

/** Read the dismissed signatures and re-arm the ones whose metric is
 *  known to be back inside its normal zone (or whose threshold was
 *  changed): dropping those rows is what lets a later re-trigger of
 *  the same metric show the banner again. A metric with no current
 *  reading keeps its dismissal, so a data gap never revives it. */
async function wbActiveDismissedSigs(
  ctx: Ctx,
  temps: WbTemp[],
  alerts: WbAlert[],
): Promise<string[]> {
  const dismissed = await wbDismissedAlertSigs(ctx);
  if (dismissed.length === 0) return dismissed;
  const active = new Set(alerts.map(wbAlertSig));
  const reading = new Map(temps.map((t) => [t.key as string, t.value]));
  const kept = dismissed.filter((sig) => {
    if (active.has(sig)) return true;
    const key = sig.split(":")[0] ?? "";
    return reading.get(key) == null;
  });
  if (kept.length !== dismissed.length) {
    try {
      await wbSetSetting(ctx, "alert_dismissed", JSON.stringify(kept));
    } catch {
      // Read-only viewer: re-arming is a write; the owner/agent read
      // path persists it. The filtered list is still correct here.
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// 指数温度 (2026-12-25, owner: 把邮件里新加的指数温度模块同步到网页):
// four cards under the 收益全景矩阵 — 标普500 / 纳斯达克100 / 红利低波 /
// 伯克希尔B — same layout and caliber as the daily-market email cards.
//
// Caliber (owner-confirmed 2026-12-25, identical to the email):
// - 标普/纳指： the owner's 2026-12-24 chart print is the基准 (point /
//   PE / forward PE / forward-PE 10y percentile / PE-TTM percentiles /
//   current + reference drawdown). Each refresh takes the index's
//   latest close (Yahoo ^GSPC / ^NDX), coefficient = latest /基准
//   point; PE and forward PE scale by it, current drawdown =
//   (1 +基准回撤) × coefficient − 1. Reference drawdown (+ its
//   26.10-26.11盘中 window) and all percentiles stay at the基准 print
//   until the owner supplies a new chart.
// - 红利低波： 蛋卷 CSIH30269 auto-fetch (index_eva/dj current PE /
//   股息率 + pe_history weekly PE series; 1/5/10y percentiles = share
//   of weekly prints strictly below the current PE inside the window,
//   which reproduces the email's 88/98/79). Drawdowns from 515450
//   closes: current = latest close vs the trailing-5y highest close,
//   reference = peak-to-trough inside 2026.03–2026.06.
// - 伯克希尔B: PE = BRK.B close / 35.82 (TTM EPS at the基准 print,
//   PE 16.41 @ 587.84 on 2026-12-24), forward PE 25.93 scaled by
//   price, percentiles stay at the基准 (98/91/75, daily-close
//   self-computed). Drawdowns from BRK.B closes, reference =
//   peak-to-trough inside 2025.05–2025.08.
//
// The computed cards are cached as one snapshot in workbench_settings
// ("index_temps_v1") by the workbench refresh stage (3h TTL — this is
// a daily-cadence module; the page only ever reads the cache, no
// manual fetch button). A failed leg keeps that card's previous
// values with their date; before the first successful refresh the
//基准 print itself renders, labelled with its date. Nothing is
// estimated beyond the stated折算 rules.
// ---------------------------------------------------------------------------

export type WbIndexTemp = {
  key: "spx" | "ndx" | "hongli" | "brkb";
  name: string;
  date: string; // YYYY-MM-DD the card's numbers belong to ("" = none)
  pe: number | null;
  secondaryLabel: string; // 远期市盈率 | 股息率
  secondaryValue: number | null;
  secondaryUnit: string; // "" (forward PE multiple) | "%" （股息率）
  tenYearLabel: string; // 远期PE处过去10年 | PE处过去10年
  tenYearPercentile: number | null;
  currentDrawdown: number | null; // % (≤ 0), 收盘距离前高
  referenceDrawdown: number | null; // % (≤ 0)
  referencePeriod: string; // e.g. 26.10-26.11盘中
  percentiles: { y1: number | null; y5: number | null; y10: number | null };
  note: string; // 口径小字
};

const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

/** The owner's 2026-12-24基准 print (chart for 标普/纳指， 蛋卷 +
 *  515450 closes for 红利低波， BRK.B close / TTM EPS for 伯克希尔B).
 *  Rendered as-is until the first refresh lands, and the anchor every
 *  later折算 starts from. */
function baselineIndexTemps(): WbIndexTemp[] {
  return [
    {
      key: "spx",
      name: "标普500",
      date: "2026-12-24",
      pe: 22.94,
      secondaryLabel: "远期市盈率",
      secondaryValue: 17.32,
      secondaryUnit: "",
      tenYearLabel: "远期PE处过去10年",
      tenYearPercentile: 7.5,
      currentDrawdown: -5.63,
      referenceDrawdown: -11.91,
      referencePeriod: "26.10-26.11盘中",
      percentiles: { y1: 7, y5: 30, y10: 48 },
      note: "以12月24日图数据为基准，按指数最新收盘折算PE/远期PE/当前回撤；分位与参考本轮为基准值",
    },
    {
      key: "ndx",
      name: "纳斯达克100",
      date: "2026-12-24",
      pe: 30.48,
      secondaryLabel: "远期市盈率",
      secondaryValue: 24.97,
      secondaryUnit: "",
      tenYearLabel: "远期PE处过去10年",
      tenYearPercentile: 66.7,
      currentDrawdown: -10.76,
      referenceDrawdown: -20.19,
      referencePeriod: "26.10-26.11盘中",
      percentiles: { y1: 15, y5: 24, y10: 46 },
      note: "以12月24日图数据为基准，按指数最新收盘折算PE/远期PE/当前回撤；分位与参考本轮为基准值",
    },
    {
      key: "hongli",
      name: "红利低波",
      date: "2026-12-24",
      pe: 9.09,
      secondaryLabel: "股息率",
      secondaryValue: 4.58,
      secondaryUnit: "%",
      tenYearLabel: "PE处过去10年",
      tenYearPercentile: 79,
      currentDrawdown: -0.13,
      referenceDrawdown: -10.64,
      referencePeriod: "26.03-26.06",
      percentiles: { y1: 88, y5: 98, y10: 79 },
      note: "蛋卷红利低波口径（CSIH30269）每日自动取数 · 回撤按515450收盘价",
    },
    {
      key: "brkb",
      name: "伯克希尔B",
      date: "2026-12-24",
      pe: 16.41,
      secondaryLabel: "远期市盈率",
      secondaryValue: 25.93,
      secondaryUnit: "",
      tenYearLabel: "PE处过去10年",
      tenYearPercentile: 75,
      currentDrawdown: -0.86,
      referenceDrawdown: -14.95,
      referencePeriod: "25.05-25.08",
      percentiles: { y1: 98, y5: 91, y10: 75 },
      note: "PE=BRK.B收盘价÷TTM EPS 35.82，远期PE按价格折算 · 回撤按BRK.B收盘价 · 分位为基准值",
    },
  ];
}

const INDEX_TEMP_BASE = {
  spx: { symbol: "^GSPC", point: 7378.44, pe: 22.94, forwardPe: 17.32, drawdown: -5.63 },
  ndx: { symbol: "^NDX", point: 27865.04, pe: 30.48, forwardPe: 24.97, drawdown: -10.76 },
  brkb: { price: 587.84, epsTtm: 35.82, forwardPe: 25.93 },
} as const;

type IndexTempSnapshot = { fetchedAt: string; cards: WbIndexTemp[] };

async function readIndexTempSnapshot(ctx: Ctx): Promise<IndexTempSnapshot | null> {
  const raw = await wbSetting(ctx, "index_temps_v1");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<IndexTempSnapshot>;
    if (typeof parsed.fetchedAt !== "string" || !Array.isArray(parsed.cards)) return null;
    const base = baselineIndexTemps();
    const cards: WbIndexTemp[] = [];
    for (const b of base) {
      const c = parsed.cards.find((x) => x && x.key === b.key);
      if (!c || typeof c.date !== "string" || !c.percentiles) return null;
      cards.push({ ...b, ...c, percentiles: { ...b.percentiles, ...c.percentiles } });
    }
    return { fetchedAt: parsed.fetchedAt, cards };
  } catch {
    return null;
  }
}

async function readIndexTemps(ctx: Ctx): Promise<WbIndexTemp[]> {
  const snap = await readIndexTempSnapshot(ctx);
  return snap?.cards ?? baselineIndexTemps();
}

/** Latest close vs the highest close in the fetched window （收盘距离
 *  前高）; bars are ascending, raw-close caliber. */
function closeDrawdown(bars: WbBar[]): { date: string; price: number; drawdown: number } | null {
  const last = bars[bars.length - 1];
  if (!last || bars.length < 30) return null;
  const peak = Math.max(...bars.map((b) => b.close));
  if (!(peak > 0)) return null;
  return { date: last.date, price: last.close, drawdown: round2((last.close / peak - 1) * 100) };
}

/** Peak-to-trough drawdown % inside a fixed reference window. */
function periodMaxDrawdown(bars: WbBar[], from: string, to: string): number | null {
  const window = bars.filter((b) => b.date >= from && b.date <= to);
  if (window.length < 20) return null;
  let peak = -Infinity;
  let mdd = 0;
  for (const b of window) {
    if (b.close > peak) peak = b.close;
    if (peak > 0) mdd = Math.min(mdd, b.close / peak - 1);
  }
  return round2(mdd * 100);
}

async function fetchIndexTempUsIndex(
  key: "spx" | "ndx",
  prev: WbIndexTemp,
  fast: boolean,
): Promise<WbIndexTemp> {
  const base = INDEX_TEMP_BASE[key];
  const from = shiftDate(bjDateTimeText(new Date()).slice(0, 10), -45);
  const { bars } = await fetchWbBars(base.symbol, 1, from, fast);
  const last = bars[bars.length - 1];
  if (!last || !(last.close > 0)) throw new Error(`${base.symbol} 无最新收盘`);
  const coef = last.close / base.point;
  return {
    ...prev,
    date: last.date,
    pe: round2(base.pe * coef),
    secondaryValue: round2(base.forwardPe * coef),
    currentDrawdown: round2(((1 + base.drawdown / 100) * coef - 1) * 100),
  };
}

async function fetchIndexTempBrkb(prev: WbIndexTemp, fast: boolean): Promise<WbIndexTemp> {
  const { bars, nullDates } = await fetchWbBars("BRK-B", 5, undefined, fast);
  const filled = await fillWbHoles("BRK-B", bars, nullDates, fast);
  const dd = closeDrawdown(filled);
  if (!dd) throw new Error("BRK-B 日线不足，无法算回撤");
  const base = INDEX_TEMP_BASE.brkb;
  return {
    ...prev,
    date: dd.date,
    pe: round2(dd.price / base.epsTtm),
    secondaryValue: round2(base.forwardPe * (dd.price / base.price)),
    currentDrawdown: dd.drawdown,
    referenceDrawdown:
      periodMaxDrawdown(filled, "2025-05-01", "2025-08-31") ?? prev.referenceDrawdown,
  };
}

const DANJUAN_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  Referer: "https://danjuanfunds.com/dj-valuation-table-detail/CSIH30269",
};

async function fetchIndexTempHongli(prev: WbIndexTemp, fast: boolean): Promise<WbIndexTemp> {
  const timeout = fast ? 4000 : 10000;
  const [curRes, histRes, barsRes] = await Promise.all([
    fetch("https://danjuanfunds.com/djapi/index_eva/dj", {
      headers: DANJUAN_HEADERS,
      signal: AbortSignal.timeout(timeout),
    }),
    fetch("https://danjuanfunds.com/djapi/index_eva/pe_history/CSIH30269?day=all", {
      headers: DANJUAN_HEADERS,
      signal: AbortSignal.timeout(timeout),
    }),
    fetchWbBars("515450.SS", 5, undefined, fast),
  ]);
  if (!curRes.ok) throw new Error(`蛋卷估值 HTTP ${curRes.status}`);
  if (!histRes.ok) throw new Error(`蛋卷PE历史 HTTP ${histRes.status}`);
  const curJson = (await curRes.json()) as {
    data?: { items?: { index_code?: string; pe?: number; yeild?: number; ts?: number }[] };
  };
  const item = (curJson.data?.items ?? []).find((i) => i.index_code === "CSIH30269");
  if (!item || typeof item.pe !== "number" || !(item.pe > 0) || typeof item.ts !== "number") {
    throw new Error("蛋卷估值缺少 CSIH30269 的 PE");
  }
  const histJson = (await histRes.json()) as {
    data?: { index_eva_pe_growths?: { pe?: number; ts?: number }[] };
  };
  const points = (histJson.data?.index_eva_pe_growths ?? [])
    .filter(
      (p): p is { pe: number; ts: number } =>
        typeof p.pe === "number" && p.pe > 0 && typeof p.ts === "number",
    )
    .map((p) => ({ date: bjDateTimeText(new Date(p.ts)).slice(0, 10), pe: p.pe }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const lastPoint = points[points.length - 1];
  if (!lastPoint || points.length < 200) {
    throw new Error(`蛋卷PE历史序列异常（${points.length} 点）`);
  }
  // Percentile = share of weekly prints strictly below the current
  // PE inside the trailing window (denominator includes the current
  // print) — reproduces the email card's 88/98/79 at the基准 print.
  const currentPe = item.pe;
  const percentile = (years: number): number => {
    const from = shiftDate(lastPoint.date, -years * 365);
    const window = points.filter((p) => p.date > from);
    if (window.length === 0) return prev.percentiles.y10 ?? 0;
    return Math.round((window.filter((p) => p.pe < currentPe).length / window.length) * 100);
  };
  const filled = await fillWbHoles("515450.SS", barsRes.bars, barsRes.nullDates, fast);
  const dd = closeDrawdown(filled);
  if (!dd) throw new Error("515450 日线不足，无法算回撤");
  const y10 = percentile(10);
  return {
    ...prev,
    date: bjDateTimeText(new Date(item.ts)).slice(0, 10),
    pe: round2(item.pe),
    secondaryValue:
      typeof item.yeild === "number" && item.yeild > 0 ? round2(item.yeild * 100) : null,
    tenYearPercentile: y10,
    currentDrawdown: dd.drawdown,
    referenceDrawdown:
      periodMaxDrawdown(filled, "2026-03-01", "2026-06-30") ?? prev.referenceDrawdown,
    percentiles: { y1: percentile(1), y5: percentile(5), y10 },
  };
}

/** One 指数温度 refresh: four independent legs in parallel, each
 *  card atomic (a failed leg keeps the previous card with its date).
 *  3h TTL — daily-cadence data; the hourly stage and manual refresh
 *  both respect it, so the fast core layer almost never pays for
 *  these fetches. Source failures are reported in the note, never
 *  as stage errors (same discipline as the dividend thermometer). */
async function refreshIndexTemps(
  ctx: Ctx,
  fast = false,
): Promise<{ note: string; fetched: boolean }> {
  const snap = await readIndexTempSnapshot(ctx);
  const ageMs = snap ? Date.now() - Date.parse(snap.fetchedAt) : Infinity;
  if (snap && ageMs < 3 * 3600_000) {
    return {
      note: `指数温度：${Math.max(1, Math.round(ageMs / 60_000))} 分钟前已更新，本次跳过`,
      fetched: false,
    };
  }
  const prev = snap?.cards ?? baselineIndexTemps();
  const byKey = new Map(prev.map((c) => [c.key, c]));
  const legs = await Promise.allSettled([
    fetchIndexTempUsIndex("spx", byKey.get("spx") as WbIndexTemp, fast),
    fetchIndexTempUsIndex("ndx", byKey.get("ndx") as WbIndexTemp, fast),
    fetchIndexTempHongli(byKey.get("hongli") as WbIndexTemp, fast),
    fetchIndexTempBrkb(byKey.get("brkb") as WbIndexTemp, fast),
  ]);
  const cards: WbIndexTemp[] = [];
  const failures: string[] = [];
  let updated = 0;
  legs.forEach((leg, i) => {
    const prevCard = prev[i] as WbIndexTemp;
    if (leg.status === "fulfilled") {
      cards.push(leg.value);
      updated++;
    } else {
      cards.push(prevCard);
      failures.push(
        `${prevCard.name} ${leg.reason instanceof Error ? leg.reason.message : String(leg.reason)}`,
      );
    }
  });
  if (updated === 0) {
    return {
      note: `指数温度：四卡抓取均失败（${failures.join("；")}），保留${snap ? "上次成功值" : "12月24日基准值"}`,
      fetched: false,
    };
  }
  await wbSetSetting(
    ctx,
    "index_temps_v1",
    JSON.stringify({ fetchedAt: new Date().toISOString(), cards } satisfies IndexTempSnapshot),
  );
  return {
    note:
      `指数温度：更新 ${updated}/4 卡（${cards.map((c) => `${c.name} PE ${c.pe ?? "—"} · ${c.date.slice(5)}`).join("，")}）` +
      (failures.length > 0 ? `；失败保留旧值：${failures.join("；")}` : ""),
    fetched: true,
  };
}

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------

const wbTempZ = z.object({
  key: z.string(),
  value: z.number().nullable(),
  date: z.string(),
  status: z.string(),
  source: z.string(),
  note: z.string(),
  sub: z
    .object({
      valuation: z.number().nullable(),
      crowding: z.number().nullable(),
      sentiment: z.number().nullable(),
    })
    .nullable(),
  history: z.array(z.number()),
  historyFrom: z.string(),
  freq: z.string(),
  live: z.boolean(),
  rangeHigh: z.number().nullable(),
  rangeLow: z.number().nullable(),
  rangeDays: z.number(),
  rangeBasis: z.string(),
});

const wbChannelStatusZ = z.object({
  channel: z.string(), // bark | email | sms | voice
  label: z.string(),
  enabled: z.boolean(),
  configured: z.boolean(),
});

const wbThresholdsZ = z.object({
  dividendLow: z.number(),
  dividendHigh: z.number(),
  vixLow: z.number(),
  vixHigh: z.number(),
  vxnLow: z.number(),
  vxnHigh: z.number(),
  cnnLow: z.number(),
  cnnHigh: z.number(),
});

const workbenchResponse = z.object({
  items: z.array(
    z.object({
      symbol: z.string(),
      displayCode: z.string(),
      name: z.string(),
      market: z.string(),
      date: z.string(), // latest close date ("" = no bars yet)
      close: z.number().nullable(),
      points: z.number(),
      returns: z.object({
        d1: z.number().nullable(),
        w1: z.number().nullable(),
        m1: z.number().nullable(),
        m3: z.number().nullable(),
        m6: z.number().nullable(),
        y1: z.number().nullable(),
        ytd: z.number().nullable(), // 今年：上年末收盘至今
      }),
      rsi: z
        .object({
          value: z.number(),
          prev: z.number().nullable(),
          percentile: z.number(),
          streak: z.number(),
          streakKind: z.string(),
          weekDate: z.string(),
          weeklyCloses: z.array(z.number()),
          avgGain: z.number(),
          avgLoss: z.number(),
          lastWeeklyClose: z.number(),
        })
        .nullable(),
      spark: z.array(z.number()),
      // Intraday rolling inputs (2026-12-24): adjRatio converts the
      // raw live price onto the 前复权 caliber (liveAdj = price ×
      // adjRatio); bases are the adj-close denominators for every
      // matrix column anchored to the current session date, so ALL
      // columns roll with the live price, not just 昨日. range30 is
      // the trailing-30-bar intraday high/low (raw caliber).
      adjRatio: z.number().nullable(),
      bases: z.object({
        d1: z.number().nullable(),
        w1: z.number().nullable(),
        m1: z.number().nullable(),
        m3: z.number().nullable(),
        m6: z.number().nullable(),
        y1: z.number().nullable(),
        ytd: z.number().nullable(),
      }),
      range30: z.object({ high: z.number().nullable(), low: z.number().nullable() }),
    }),
  ),
  temps: z.array(wbTempZ),
  indexTemps: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      date: z.string(),
      pe: z.number().nullable(),
      secondaryLabel: z.string(),
      secondaryValue: z.number().nullable(),
      secondaryUnit: z.string(),
      tenYearLabel: z.string(),
      tenYearPercentile: z.number().nullable(),
      currentDrawdown: z.number().nullable(),
      referenceDrawdown: z.number().nullable(),
      referencePeriod: z.string(),
      percentiles: z.object({
        y1: z.number().nullable(),
        y5: z.number().nullable(),
        y10: z.number().nullable(),
      }),
      note: z.string(),
    }),
  ),
  thresholds: wbThresholdsZ,
  alerts: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      level: z.string(),
      threshold: z.number(),
      message: z.string(),
    }),
  ),
  // Signatures (key:level:threshold) the owner swiped away; the page
  // hides those from the banner only. Re-armed server-side once the
  // metric returns to its normal zone.
  dismissedAlerts: z.array(z.string()),
  channels: z.array(wbChannelStatusZ), // Bark/邮件/短信/电话配置状态（不含地址与密钥）
  dataDate: z.string(), // latest close date across the pool
  updatedAt: z.string(), // last workbench stage landing (Beijing text, "" = never)
});

type WorkbenchPayload = z.infer<typeof workbenchResponse>;

async function buildWorkbench(ctx: Ctx): Promise<WorkbenchPayload> {
  try {
    await ensureWbPool(ctx);
  } catch {
    // Read-only viewer: seeding is a write; the stage/post-submit
    // path seeds for real. Fall through and render what exists.
  }
  const db = ctx.db<typeof schema>();
  const pool = await db
    .select()
    .from(schema.workbenchPool)
    .orderBy(asc(schema.workbenchPool.sortOrder), asc(schema.workbenchPool.id));
  const symbols = pool.map((p) => p.symbol);
  // 首屏性能 (2026-12-23): read only the window the read model uses
  // — 近一年收益 needs 365d, weekly RSI(14) + 52w percentile needs
  // ~80 weeks, Wilder smoothing converges well inside 4 years. The
  // full 5y bars stay stored; this read is ~20% smaller and the
  // per-symbol compute loops shrink with it.
  const windowFrom = new Date(Date.now() - 4 * 365 * 24 * 3600_000).toISOString().slice(0, 10);
  const pointRows =
    symbols.length > 0
      ? await db
          .select()
          .from(schema.workbenchPoints)
          .where(
            and(
              inArray(schema.workbenchPoints.symbol, symbols),
              gte(schema.workbenchPoints.date, windowFrom),
            ),
          )
          .orderBy(asc(schema.workbenchPoints.symbol), asc(schema.workbenchPoints.date))
      : [];
  const barsBySymbol = new Map<string, WbBar[]>();
  for (const r of pointRows) {
    const arr = barsBySymbol.get(r.symbol) ?? [];
    arr.push({ date: r.date, close: r.close, adjClose: r.adjClose, high: r.high, low: r.low });
    barsBySymbol.set(r.symbol, arr);
  }
  let dataDate = "";
  // Session anchor for intraday matrix bases: today's date in the
  // symbol's market timezone. When the anchor is past the last stored
  // bar (a new session is trading), bases target anchor−7/30/… days
  // and d1's base is the last close, so every column computed from
  // the live price matches its 口径说明 definition. After the close
  // bar lands, anchor == last.date and bases mirror the close caliber.
  const anchorFor = (market: string): string => {
    const tz =
      market === "美股"
        ? "America/New_York"
        : market === "港股"
          ? "Asia/Hong_Kong"
          : "Asia/Shanghai";
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  };
  const baseAdj = (bars: WbBar[], targetDate: string): number | null => {
    let base: WbBar | null = null;
    for (const b of bars) {
      if (b.date <= targetDate) base = b;
      else break;
    }
    return base && base.adjClose > 0 ? base.adjClose : null;
  };
  const items = pool.map((p) => {
    const bars = barsBySymbol.get(p.symbol) ?? [];
    const last = bars[bars.length - 1];
    if (last && last.date > dataDate) dataDate = last.date;
    const prevBar = bars[bars.length - 2];
    const anchor = anchorFor(p.market);
    const rolling = last != null && anchor > last.date;
    const baseAnchor = last ? (rolling ? anchor : last.date) : anchor;
    const tail30 = bars.slice(-30);
    return {
      symbol: p.symbol,
      displayCode: p.displayCode,
      name: p.name,
      market: p.market,
      date: last?.date ?? "",
      close: last?.adjClose ?? null, // 前复权收盘 (same caliber as returns/RSI)
      points: bars.length,
      returns: {
        d1:
          last && prevBar && prevBar.adjClose > 0
            ? Math.round(((last.adjClose / prevBar.adjClose - 1) * 100 + Number.EPSILON) * 100) / 100
            : null,
        w1: last ? wbReturn(bars, shiftDate(last.date, -7)) : null,
        m1: last ? wbReturn(bars, shiftDate(last.date, -30)) : null,
        m3: last ? wbReturn(bars, shiftDate(last.date, -91)) : null,
        m6: last ? wbReturn(bars, shiftDate(last.date, -182)) : null,
        y1: last ? wbReturn(bars, shiftDate(last.date, -365)) : null,
        // 今年 (YTD): base is the last bar on/before Dec 31 of the
        // year before the latest bar — same 前复权 caliber.
        ytd: last ? wbReturn(bars, `${Number(last.date.slice(0, 4)) - 1}-12-31`) : null,
      },
      rsi: wbWeeklyRsi(bars),
      // Mini trend for the pool card: last 30 前复权 closes.
      spark: bars.slice(-30).map((b) => Math.round(b.adjClose * 10000) / 10000),
      adjRatio: last && last.close > 0 ? last.adjClose / last.close : null,
      bases: {
        d1: rolling ? (last?.adjClose ?? null) : (prevBar?.adjClose ?? null),
        w1: baseAdj(bars, shiftDate(baseAnchor, -7)),
        m1: baseAdj(bars, shiftDate(baseAnchor, -30)),
        m3: baseAdj(bars, shiftDate(baseAnchor, -91)),
        m6: baseAdj(bars, shiftDate(baseAnchor, -182)),
        y1: baseAdj(bars, shiftDate(baseAnchor, -365)),
        ytd: baseAdj(bars, `${Number(baseAnchor.slice(0, 4)) - 1}-12-31`),
      },
      range30: {
        high:
          tail30.length > 0
            ? Math.max(...tail30.map((b) => b.high ?? b.close))
            : null,
        low:
          tail30.length > 0
            ? Math.min(...tail30.map((b) => b.low ?? b.close))
            : null,
      },
    };
  });
  const [temps, indexTemps, thresholds, stageRows] = await Promise.all([
    wbTemps(ctx),
    readIndexTemps(ctx),
    wbThresholds(ctx),
    db
      .select()
      .from(schema.refreshLog)
      .where(eq(schema.refreshLog.stage, "workbench"))
      .orderBy(desc(schema.refreshLog.id))
      .limit(1),
  ]);
  const stageRow = stageRows[0];
  const alerts = wbAlerts(temps, thresholds);
  return {
    items,
    temps,
    indexTemps,
    thresholds,
    alerts,
    dismissedAlerts: await wbActiveDismissedSigs(ctx, temps, alerts),
    channels: await wbChannelStatuses(ctx),
    dataDate,
    updatedAt: stageRow ? bjDateTimeText(stageRow.finishedAt) : "",
  };
}

// ---------------------------------------------------------------------------
// Refresh stage
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 南方基金红利温度计 · 官方小程序接口（owner-supplied 2026-12-23,
// their scripts/refresh_macro.py): NQ078 current print + OC065 full
// history, mobile UA + mini-program Referer, form POST. Both verified
// live from this egress 2026-12-23 (77° / 2026-12-22 on both).
// ---------------------------------------------------------------------------

const NF_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49",
  Referer: "https://m.nffund.com/cache/minipro/bonusthermometer/index.html",
  "Content-Type": "application/x-www-form-urlencoded",
};

type DivReading = {
  source: "NQ078" | "OC065";
  value: number;
  date: string; // YYYY-MM-DD
  valuation: number | null;
  crowding: number | null;
  sentiment: number | null;
};

function nfTempValue(raw: unknown): number | null {
  const v = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

function nfDate(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{8}$/.test(s)) return null;
  const date = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  // Reject impossible / future-dated prints (official print is the
  // last completed trade date; allow one day of clock slack).
  const t = new Date(`${date}T00:00:00Z`).getTime();
  if (!Number.isFinite(t) || t > Date.now() + 86400000) return null;
  return date;
}

async function fetchDividendNq078(fast = false): Promise<DivReading> {
  const res = await fetch("https://m.nffund.com/nffund/nfEStationNewTrade/NQ078", {
    method: "POST",
    headers: NF_HEADERS,
    body: "function=NQ078",
    signal: AbortSignal.timeout(fast ? 4000 : 10000),
  });
  if (!res.ok) throw new Error(`NQ078 HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: {
      temperature_num?: string;
      trade_date?: string;
      valuation_num?: string;
      crowding_num?: string;
      sentiment_num?: string;
    };
  };
  const value = nfTempValue(json.data?.temperature_num);
  const date = nfDate(json.data?.trade_date);
  if (value == null || !date) throw new Error("NQ078 返回缺少有效的 temperature_num/trade_date");
  return {
    source: "NQ078",
    value,
    date,
    valuation: nfTempValue(json.data?.valuation_num),
    crowding: nfTempValue(json.data?.crowding_num),
    sentiment: nfTempValue(json.data?.sentiment_num),
  };
}

type DivHistoryPoint = { date: string; value: number; indexNum: number | null };

async function fetchDividendOc065(fast = false): Promise<{ reading: DivReading; history: DivHistoryPoint[] }> {
  const res = await fetch("https://m.nffund.com/nffund/nfEStationNewTrade/OC065", {
    method: "POST",
    headers: NF_HEADERS,
    body: "function=OC065&index_code=SPCLLHCP.SPI",
    signal: AbortSignal.timeout(fast ? 4000 : 15000),
  });
  if (!res.ok) throw new Error(`OC065 HTTP ${res.status}`);
  const json = (await res.json()) as {
    historyTemperature?: { temperature_num?: string; trade_date?: string; index_num?: string }[];
  };
  const rows = json.historyTemperature ?? [];
  const history: DivHistoryPoint[] = [];
  for (const r of rows) {
    const value = nfTempValue(r.temperature_num);
    const date = nfDate(r.trade_date);
    if (value == null || !date) continue;
    const idx = r.index_num != null ? Number(r.index_num) : NaN;
    history.push({ date, value, indexNum: Number.isFinite(idx) && idx > 0 ? idx : null });
  }
  history.sort((a, b) => (a.date < b.date ? -1 : 1));
  const last = history[history.length - 1];
  if (!last || history.length < 100) {
    throw new Error(`OC065 历史序列异常（${history.length} 点）`);
  }
  return {
    reading: {
      source: "OC065",
      value: last.value,
      date: last.date,
      valuation: null,
      crowding: null,
      sentiment: null,
    },
    history,
  };
}

/** Owner's consensus(): median of the readings is the基准； a source
 *  deviating >3% from it is dropped; the kept sources' median is the
 *  value. The 1° floor keeps near-zero temperatures (1° vs 2°) from
 *  being dropped by a purely relative rule. Returns null when every
 *  source is dropped (genuine divergence — keep the cached value). */
function dividendConsensus(
  readings: DivReading[],
): { value: number; date: string; kept: DivReading[] } | null {
  if (readings.length === 0) return null;
  // Same-date only (2026-12-31 deep test): when one endpoint
  // publishes today's print before the other, median-ing across
  // dates fabricates a value that is neither day's print and
  // stamps it with the newer date. The newest date wins; older
  // readings are simply yesterday's value, not a cross-check.
  const newest = readings.reduce((m, r) => (r.date > m ? r.date : m), "");
  readings = readings.filter((r) => r.date === newest);
  const sorted = [...readings].sort((a, b) => a.value - b.value);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as DivReading).value
      : ((sorted[mid - 1] as DivReading).value + (sorted[mid] as DivReading).value) / 2;
  const tolerance = Math.max(0.03 * median, 1);
  const kept = readings.filter((r) => Math.abs(r.value - median) <= tolerance);
  if (kept.length === 0) return null;
  const keptSorted = [...kept].sort((a, b) => a.value - b.value);
  const kmid = Math.floor(keptSorted.length / 2);
  const value =
    keptSorted.length % 2 === 1
      ? (keptSorted[kmid] as DivReading).value
      : ((keptSorted[kmid - 1] as DivReading).value + (keptSorted[kmid] as DivReading).value) / 2;
  const date = kept.reduce((m, r) => (r.date > m ? r.date : m), "");
  return { value: Math.round(value * 10) / 10, date, kept };
}

const DIVIDEND_NOTE =
  "南方基金红利低波50温度计官方值，三因子合成：股息率−十债利差、沪深300隐含波动率、成交额占比与换手率。分区：0–20 超低温宜分批布局，20–40 低温，40–60 中温，60–80 高温宜适度防御，80–100 超高温谨慎追高。官方每日收盘后更新（约 16:35 后出当日值），随每小时刷新双源抓取校验。";

/** One dividend-thermometer refresh: fetch both official endpoints,
 *  store OC065's full history, reconcile by consensus, and update the
 *  displayed row (unless a manual reading covers the same/newer
 *  date). Returns a summary fragment; throws only on DB failure —
 *  source failures are reported in the fragment and keep the cache. */
async function refreshDividendTemp(ctx: Ctx, fast = false): Promise<{ note: string; fetched: boolean }> {
  const db = ctx.db<typeof schema>();
  let [nq, oc] = await Promise.allSettled([fetchDividendNq078(fast), fetchDividendOc065(fast)]);
  // One retry for whichever leg failed (official endpoints time out
  // in bursts; a single retry usually lands the daily print). The
  // fast core round skips the serial retry — the daily print keeps
  // its cached value and the background round refills it.
  if (!fast && (nq.status === "rejected" || oc.status === "rejected")) {
    const [nq2, oc2] = await Promise.allSettled([
      nq.status === "rejected" ? fetchDividendNq078() : Promise.reject(new Error("skip")),
      oc.status === "rejected" ? fetchDividendOc065() : Promise.reject(new Error("skip")),
    ]);
    if (nq.status === "rejected" && nq2.status === "fulfilled") nq = nq2;
    if (oc.status === "rejected" && oc2.status === "fulfilled") oc = oc2;
  }
  const readings: DivReading[] = [];
  const failures: string[] = [];
  if (nq.status === "fulfilled") readings.push(nq.value);
  else failures.push(`NQ078 ${nq.reason instanceof Error ? nq.reason.message : String(nq.reason)}`);
  let historyPoints = 0;
  if (oc.status === "fulfilled") {
    readings.push(oc.value.reading);
    // Official history into dividend_temp_history (upsert; sub-indices
    // already stored for a date are preserved because the conflict
    // update only touches value/index/source). Seeded stores only
    // re-write the last ~2 weeks — 1689 upserts per round was pure
    // latency for values that never change.
    const now = new Date().toISOString();
    const histAgg = await db
      .select({ n: count(), maxDate: max(schema.dividendTempHistory.date) })
      .from(schema.dividendTempHistory);
    const histMax = histAgg[0]?.maxDate ?? null;
    const histToWrite =
      histMax && (histAgg[0]?.n ?? 0) >= 100
        ? oc.value.history.filter((p) => p.date >= shiftDate(histMax, -14))
        : oc.value.history;
    const CHUNK = 400;
    for (let i = 0; i < histToWrite.length; i += CHUNK) {
      await db
        .insert(schema.dividendTempHistory)
        .values(
          histToWrite.slice(i, i + CHUNK).map((p) => ({
            date: p.date,
            value: p.value,
            indexNum: p.indexNum,
            source: "南方基金 OC065",
            updatedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: schema.dividendTempHistory.date,
          set: { value: schema.dividendTempHistory.value, updatedAt: now },
        });
    }
    historyPoints = oc.value.history.length;
  } else {
    failures.push(`OC065 ${oc.reason instanceof Error ? oc.reason.message : String(oc.reason)}`);
  }
  const consensus = dividendConsensus(readings);
  if (!consensus) {
    const existing = await db
      .select()
      .from(schema.workbenchTemp)
      .where(eq(schema.workbenchTemp.key, "dividend"));
    const cached = existing[0];
    const reason =
      readings.length > 0
        ? `双源数值分歧过大（${readings.map((r) => `${r.source} ${r.value}°`).join(" / ")}），按一致性校验丢弃`
        : `官方双源抓取失败（${failures.join("；")}）`;
    return {
      note: `红利温度计：${reason}，${cached?.value != null ? `保留上次成功值 ${cached.value}°（${cached.date}，${cached.source}）` : "暂无缓存值"}`,
      fetched: false,
    };
  }
  const keptSources = consensus.kept.map((r) => r.source);
  const sourceLabel =
    keptSources.length > 1
      ? "南方基金官方接口 NQ078+OC065（双源一致）"
      : `南方基金官方接口 ${keptSources[0]}${failures.length > 0 ? `（${failures.join("；")}，单源兜底）` : ""}`;
  const nqKept = consensus.kept.find((r) => r.source === "NQ078");
  // Consensus point into history with NQ078 sub-indices when present.
  await db
    .insert(schema.dividendTempHistory)
    .values({
      date: consensus.date,
      value: consensus.value,
      valuation: nqKept?.valuation ?? null,
      crowding: nqKept?.crowding ?? null,
      sentiment: nqKept?.sentiment ?? null,
      source: sourceLabel,
      updatedAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: schema.dividendTempHistory.date,
      set: {
        value: consensus.value,
        valuation: nqKept?.valuation ?? null,
        crowding: nqKept?.crowding ?? null,
        sentiment: nqKept?.sentiment ?? null,
        source: sourceLabel,
        updatedAt: new Date().toISOString(),
      },
    });
  // Displayed row: a manual reading for the same or a newer date
  // overrides the official print (owner's App reading wins its day).
  const existing = await db
    .select()
    .from(schema.workbenchTemp)
    .where(eq(schema.workbenchTemp.key, "dividend"));
  const current = existing[0];
  const manualWins =
    current?.value != null &&
    current.source.includes("手工录入") &&
    current.date >= consensus.date;
  if (!manualWins) {
    const row = {
      key: "dividend",
      value: consensus.value,
      date: consensus.date,
      source: sourceLabel,
      note: DIVIDEND_NOTE,
      updatedAt: new Date().toISOString(),
    };
    await db
      .insert(schema.workbenchTemp)
      .values(row)
      .onConflictDoUpdate({ target: schema.workbenchTemp.key, set: row });
  }
  return {
    note:
      `红利温度计：官方 ${consensus.value}°（${consensus.date}，${sourceLabel}` +
      `${nqKept ? `，估值 ${nqKept.valuation ?? "—"} / 拥挤 ${nqKept.crowding ?? "—"} / 情绪 ${nqKept.sentiment ?? "—"}` : ""}` +
      `${historyPoints > 0 ? `，历史 ${historyPoints} 点入库` : ""}）` +
      `${manualWins ? `；手工录入 ${current?.value}°（${current?.date}）覆盖显示` : ""}`,
    fetched: true,
  };
}

let lastDividendAttemptAt = 0;

/** Post-close dividend catch-up (2026-12-24): the official print is
 *  daily (~16:35 Beijing), so it can never be intraday — but it
 *  should land as soon as it publishes, not at the next hourly
 *  stage. The live layer calls this on its 2-minute cadence; inside
 *  the Beijing weekday 15:05–19:30 window, while the stored print
 *  is still dated before today, it re-checks the official endpoints
 *  at most every 5 minutes. Outside the window / once today's print
 *  is stored it is a no-op. Returns a note when it attempted. */
export async function maybeRefreshDividendAfterClose(ctx: Ctx): Promise<string> {
  const bj = bjDateTimeText(new Date());
  const today = bj.slice(0, 10);
  const minutes = Number(bj.slice(11, 13)) * 60 + Number(bj.slice(14, 16));
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return "";
  // Window to 21:30 (was 19:30): on 2026-12-30 the official
  // print still had not landed by 22:45, so the encrypted
  // post-close checks must keep running into the evening
  // instead of giving up and leaving yesterday's value up
  // until the next hourly stage.
  if (minutes < 15 * 60 + 5 || minutes > 21 * 60 + 30) return "";
  if (Date.now() - lastDividendAttemptAt < 5 * 60_000) return "";
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.workbenchTemp)
    .where(eq(schema.workbenchTemp.key, "dividend"));
  const cur = rows[0];
  if (cur?.value != null && cur.date >= today) return "";
  lastDividendAttemptAt = Date.now();
  const r = await refreshDividendTemp(ctx, true);
  return r.note;
}

export async function stageWorkbench(ctx: Ctx, _rebuild: boolean, mode: StageMode = "full"): Promise<StageResult> {
  void _rebuild;
  const fast = mode === "fast";
  const errors: string[] = [];
  let fetched = 0;
  await ensureWbPool(ctx);
  const db = ctx.db<typeof schema>();
  const pool = await db
    .select()
    .from(schema.workbenchPool)
    .orderBy(asc(schema.workbenchPool.sortOrder), asc(schema.workbenchPool.id));
  // Dividend leg starts now, in parallel with the pool bars (it used
  // to run after them — pure serial latency on the core layer).
  const dividendPromise = (async (): Promise<{ note: string; fetched: boolean }> => {
    try {
      // 红利温度计每日一印：45 分钟内成功过就不再抓官方双源
      // （OC065 全历史 1689 点 upsert 也不便宜）。
      const rows = await db.select().from(schema.workbenchTemp).where(eq(schema.workbenchTemp.key, "dividend"));
      const cur = rows[0];
      const ageMs = cur?.updatedAt ? Date.now() - Date.parse(cur.updatedAt) : Infinity;
      // After the CN close, a stale-dated print is never "fresh
      // enough" to skip: the official value lands ~16:35 and the
      // post-close window must keep checking until today's print
      // is stored (see maybeRefreshDividendAfterClose).
      const bj = bjDateTimeText(new Date());
      const bjMinutes = Number(bj.slice(11, 13)) * 60 + Number(bj.slice(14, 16));
      const awaitingToday =
        cur != null && cur.date < bj.slice(0, 10) && bjMinutes >= 15 * 60 + 5;
      if (cur?.value != null && ageMs < 45 * 60_000 && !awaitingToday) {
        return { note: `红利温度计：官方 ${cur.value}°（${cur.date}，${Math.max(1, Math.round(ageMs / 60_000))} 分钟前已更新，本次跳过）`, fetched: false };
      }
      return await refreshDividendTemp(ctx, fast);
    } catch (e) {
      return { note: `红利温度计：刷新异常（${e instanceof Error ? e.message : String(e)}），保留现状`, fetched: false };
    }
  })();
  // 指数温度四卡 (2026-12-25): daily-cadence snapshot, 3h TTL inside
  // refreshIndexTemps, runs in parallel with the pool bars so the
  // core layer does not pay for it serially.
  const indexTempPromise = (async (): Promise<{ note: string; fetched: boolean }> => {
    try {
      return await refreshIndexTemps(ctx, fast);
    } catch (e) {
      return {
        note: `指数温度：刷新异常（${e instanceof Error ? e.message : String(e)}），保留现状`,
        fetched: false,
      };
    }
  })();
  // Pool bars: tail-incremental per symbol (full 5y only on seed or
  // an adjclose rescale — see refreshWbSymbolBars).
  await Promise.all(
    pool.map(async (p) => {
      try {
        await refreshWbSymbolBars(ctx, p.symbol, fast);
        fetched++;
      } catch (e) {
        errors.push(`${p.name}（${p.displayCode}）: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  // VXN / VIX series seeds: the prices stage maintains both now, but
  // a workbench-only refresh (first run after this module lands)
  // must still light the temperature cards.
  for (const [key, symbol] of [
    ["vxn", "^VXN"],
    ["vix", "^VIX"],
  ] as const) {
    try {
      const existing = await lastSeriesPoint(ctx, key);
      if (!existing) {
        const { bars } = await fetchWbBars(symbol, 10, undefined, fast);
        if (bars.length >= 60) {
          await storeSeries(
            ctx,
            key,
            bars.map((b) => ({ date: b.date, value: b.close, volume: null })),
          );
          fetched++;
        }
      }
    } catch (e) {
      errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Dividend thermometer: official dual-source fetch (NQ078 + OC065
  // consensus, full history stored). Source failure keeps the cached
  // value and is reported in the summary, not as a stage error — the
  // official print only moves once a day, so an hourly partial flag
  // for a transient endpoint hiccup would cry wolf.
  const div = await dividendPromise;
  const dividendNote = div.note;
  if (div.fetched) fetched++;
  const idxTemp = await indexTempPromise;
  if (idxTemp.fetched) fetched++;
  // VIX/VXN 90日盘中极值 (OHLC caliber): two Yahoo chart tails.
  try {
    await refreshTempExtremes(ctx, fast);
    fetched++;
  } catch (e) {
    errors.push(`VIX/VXN 90日极值: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Threshold-alert dispatch over the owner's configured channels
  // (Bark / email / SMS / voice), cooldown-guarded. A configured channel
  // that fails to send is a real error worth surfacing in the log.
  let alertNote = "";
  try {
    const [temps, thresholds] = await Promise.all([wbTemps(ctx), wbThresholds(ctx)]);
    const alerts = wbAlerts(temps, thresholds);
    // Fast core round: a slow SMTP/webhook channel must not hold the
    // core layer hostage — dispatch continues in the background
    // (cooldown log still written by the dispatch itself).
    // 0 项触发绝不发送（dispatchWbAlerts 内也有同款守卫；这里与
    // live / 立即检查两个调用方保持一致，不进发送通道）。
    const dispatchPromise =
      alerts.length > 0
        ? dispatchWbAlerts(ctx, alerts, "alert")
        : Promise.resolve<WbDispatch[]>([]);
    const dispatches = fast
      ? await Promise.race([
          dispatchPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
        ])
      : await dispatchPromise;
    if (dispatches === null) {
      void dispatchPromise.catch(() => {});
      alertNote = `阈值提醒：${alerts.length} 项触发，发送转后台（不占核心刷新）`;
    } else {
      const sent = dispatches.filter((d) => d.status === "sent");
      const failed = dispatches.filter((d) => d.status === "error");
      for (const f of failed) errors.push(`阈值提醒${f.label}发送失败：${f.detail}`);
      alertNote =
        alerts.length === 0
          ? "阈值提醒：未触发"
          : `阈值提醒：${alerts.length} 项触发` +
            (sent.length > 0 ? `，已发送 ${sent.map((d) => d.label).join("/")}` : "") +
            (failed.length > 0 ? `，发送失败 ${failed.map((d) => d.label).join("/")}` : "") +
            (sent.length === 0 && failed.length === 0 ? "，无已启用且配置完整的通道（或在冷却期内）" : "");
    }
  } catch (e) {
    alertNote = `阈值提醒：检查异常（${e instanceof Error ? e.message : String(e)}）`;
  }
  const summary = `交易工作台：标的池 ${pool.length} 只，更新 ${fetched} 项；${dividendNote}；${idxTemp.note}；${alertNote}`;
  return { fetched, errors, summary };
}

// ---------------------------------------------------------------------------
// Threshold-alert channels: Bark (iOS push, official POST /push API)
// / email (SMTP) / SMS (webhook · Twilio · 阿里云） / voice (webhook ·
// Twilio). The platform has no sending
// account of its own, so each channel is an owner-filled provider
// config: non-secret fields in workbench_settings ("alert_channels"
// JSON), credentials only in server_secrets, never returned to the
// client, never logged. Every attempt lands masked in
// workbench_alert_log; dispatch is cooldown-guarded per
// (channel, metric, level).
// ---------------------------------------------------------------------------

type WbChannel = "bark" | "email" | "sms" | "voice";
const WB_CHANNEL_LABELS: Record<WbChannel, string> = {
  bark: "Bark",
  email: "邮件",
  sms: "短信",
  voice: "电话",
};
const WB_CHANNEL_SECRETS: Record<WbChannel, string> = {
  bark: "alert_bark_device_key",
  email: "alert_email_password",
  sms: "alert_sms_secret",
  voice: "alert_voice_secret",
};

type WbBarkLevel = "active" | "timeSensitive" | "critical";
type WbAlertConfig = {
  bark: {
    enabled: boolean;
    server: string; // Bark server base URL (official https://api.day.app or self-hosted)
    group: string;
    level: WbBarkLevel;
    sound: string; // Bark sound name, "" = app default (alarm when critical)
    call: boolean; // repeat ringtone ~30s (Bark call="1")
    strongDefaultApplied?: boolean; // one-time upgrade marker (v16/v17)
  };
  email: {
    enabled: boolean;
    host: string;
    port: number;
    secure: boolean;
    user: string;
    from: string;
    to: string;
  };
  sms: {
    enabled: boolean;
    provider: "webhook" | "twilio" | "aliyun";
    to: string;
    webhookUrl: string;
    accountSid: string;
    from: string;
    accessKeyId: string;
    signName: string;
    templateCode: string;
  };
  voice: {
    enabled: boolean;
    provider: "webhook" | "twilio";
    to: string;
    webhookUrl: string;
    accountSid: string;
    from: string;
  };
  cooldownHours: number;
};

const WB_ALERT_DEFAULTS: WbAlertConfig = {
  bark: {
    enabled: false,
    server: "https://api.day.app",
    group: "数据分析管控台",
    level: "critical",
    sound: "alarm",
    call: true,
    strongDefaultApplied: true,
  },
  email: { enabled: false, host: "", port: 465, secure: true, user: "", from: "", to: "" },
  sms: {
    enabled: false,
    provider: "webhook",
    to: "",
    webhookUrl: "",
    accountSid: "",
    from: "",
    accessKeyId: "",
    signName: "",
    templateCode: "",
  },
  voice: { enabled: false, provider: "webhook", to: "", webhookUrl: "", accountSid: "", from: "" },
  cooldownHours: 24,
};

async function wbAlertConfig(ctx: Ctx): Promise<WbAlertConfig> {
  const raw = await wbSetting(ctx, "alert_channels");
  const out: WbAlertConfig = JSON.parse(JSON.stringify(WB_ALERT_DEFAULTS)) as WbAlertConfig;
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Partial<WbAlertConfig>;
    if (parsed.bark) Object.assign(out.bark, parsed.bark);
    if (!["active", "timeSensitive", "critical"].includes(out.bark.level)) {
      out.bark.level = "critical";
    }
    // One-time strong-alert upgrade (2026-12-24): configs saved before
    // 强提醒 existed carry level=timeSensitive / sound="" and no marker.
    // Upgrade them in place on read (key/server/group/enabled untouched);
    // the marker persists on the next save of any channel, after which
    // the owner's own level/sound/call choices are never overridden.
    if (parsed.bark && !parsed.bark.strongDefaultApplied) {
      if (out.bark.level === "timeSensitive") out.bark.level = "critical";
      if (!out.bark.sound) out.bark.sound = "alarm";
      if (typeof parsed.bark.call !== "boolean") out.bark.call = true;
    }
    if (typeof out.bark.call !== "boolean") out.bark.call = true;
    if (parsed.email) Object.assign(out.email, parsed.email);
    if (parsed.sms) Object.assign(out.sms, parsed.sms);
    if (parsed.voice) Object.assign(out.voice, parsed.voice);
    if (typeof parsed.cooldownHours === "number" && parsed.cooldownHours >= 0) {
      out.cooldownHours = parsed.cooldownHours;
    }
  } catch {
    // corrupted settings fall back to defaults (unconfigured)
  }
  return out;
}

async function wbChannelSecret(ctx: Ctx, channel: WbChannel): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.serverSecrets)
    .where(eq(schema.serverSecrets.name, WB_CHANNEL_SECRETS[channel]));
  return rows[0]?.value ?? null;
}

function wbChannelConfigured(
  cfg: WbAlertConfig,
  channel: WbChannel,
  hasSecret: boolean,
): boolean {
  if (channel === "bark") {
    return Boolean(cfg.bark.server && hasSecret);
  }
  if (channel === "email") {
    const c = cfg.email;
    return Boolean(c.host && c.user && c.to && hasSecret);
  }
  if (channel === "sms") {
    const c = cfg.sms;
    if (!c.to) return false;
    if (c.provider === "webhook") return Boolean(c.webhookUrl);
    if (c.provider === "twilio") return Boolean(c.accountSid && c.from && hasSecret);
    return Boolean(c.accessKeyId && c.signName && c.templateCode && hasSecret);
  }
  const c = cfg.voice;
  if (!c.to) return false;
  if (c.provider === "webhook") return Boolean(c.webhookUrl);
  return Boolean(c.accountSid && c.from && hasSecret);
}

async function wbChannelStatuses(
  ctx: Ctx,
): Promise<{ channel: string; label: string; enabled: boolean; configured: boolean }[]> {
  const cfg = await wbAlertConfig(ctx);
  const out = [];
  for (const channel of ["bark", "email", "sms", "voice"] as WbChannel[]) {
    const secret = await wbChannelSecret(ctx, channel);
    out.push({
      channel,
      label:
        channel === "bark" && cfg.bark.level === "critical"
          ? "Bark · 强提醒"
          : WB_CHANNEL_LABELS[channel],
      enabled: cfg[channel].enabled,
      configured: wbChannelConfigured(cfg, channel, Boolean(secret)),
    });
  }
  return out;
}

/** SSRF guard for owner-supplied webhook URLs / SMTP hosts: https
 *  only for webhooks, no loopback/private/link-local literals, no
 *  .local/.internal names. (DNS-rebinding to a public name is out of
 *  scope for a basic check; the URL is owner-supplied.) */
function wbHostBlocked(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a = 0, b = 0] = v4.slice(1).map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.includes(":")) return true; // IPv6 literal
  return false;
}

function wbValidateWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Webhook URL 格式不正确，需以 https:// 开头。");
  }
  if (url.protocol !== "https:") throw new Error("Webhook URL 必须使用 https。");
  if (wbHostBlocked(url.hostname)) throw new Error("Webhook URL 不能指向内网/本机地址。");
  return url.toString();
}

/** Bark server base URL: https only, no private/loopback literals
 *  (same SSRF guard as webhooks). Accepts a pasted full push URL and
 *  strips the trailing /push; empty means the official server. */
function wbValidateBarkServer(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "").replace(/\/push$/, "");
  if (!trimmed) return "https://api.day.app";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Bark 服务器地址格式不正确，需以 https:// 开头（如 https://api.day.app）。");
  }
  if (url.protocol !== "https:") throw new Error("Bark 服务器地址必须使用 https（自建服务器也需 https 公网地址）。");
  if (wbHostBlocked(url.hostname)) throw new Error("Bark 服务器地址不能指向内网/本机地址。");
  return url.toString().replace(/\/+$/, "");
}

function wbNormalizePhone(raw: string): string {
  const p = raw.replace(/[\s-]/g, "");
  if (!/^\+?\d{6,15}$/.test(p)) {
    throw new Error("手机号格式不正确：国内号码填 11 位（如 13800138000），Twilio 需带国家码（如 +8613800138000）。");
  }
  return p;
}

function wbMaskTarget(channel: WbChannel, cfg: WbAlertConfig, secret?: string | null): string {
  if (channel === "bark") {
    return secret && secret.length >= 8
      ? `Bark ${secret.slice(0, 3)}***${secret.slice(-3)}`
      : "Bark 设备";
  }
  if (channel === "email") {
    const to = cfg.email.to;
    const at = to.indexOf("@");
    return at > 0 ? `${to.slice(0, 1)}***${to.slice(at)}` : "***";
  }
  const to = channel === "sms" ? cfg.sms.to : cfg.voice.to;
  return to.length >= 7 ? `${to.slice(0, 3)}****${to.slice(-4)}` : "***";
}

async function wbLogAlert(
  ctx: Ctx,
  row: {
    channel: WbChannel;
    kind: "alert" | "test";
    metric: string;
    level: string;
    targetMasked: string;
    status: "ok" | "error";
    detail: string;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.workbenchAlertLog).values({
    createdAt: new Date().toISOString(),
    ...row,
    detail: row.detail.slice(0, 500),
  });
}

type WbSendResult = { ok: boolean; detail: string };

async function wbSendWebhook(
  url: string,
  secret: string | null,
  payload: Record<string, unknown>,
): Promise<WbSendResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
      redirect: "manual",
    });
    const text = (await res.text()).slice(0, 200);
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, detail: `Webhook 已投递（HTTP ${res.status}${text ? `，响应：${text}` : ""}）` };
    }
    return { ok: false, detail: `Webhook 返回 HTTP ${res.status}${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, detail: `Webhook 请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

async function wbSendTwilio(
  cfg: WbAlertConfig,
  channel: "sms" | "voice",
  secret: string,
  text: string,
): Promise<WbSendResult> {
  const c = channel === "sms" ? cfg.sms : cfg.voice;
  const sid = c.accountSid;
  const endpoint =
    channel === "sms"
      ? `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`
      : `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`;
  const form = new URLSearchParams({ From: c.from, To: c.to });
  if (channel === "sms") {
    form.set("Body", text);
  } else {
    const xml = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    form.set("Twiml", `<Response><Say language="zh-CN">${xml}</Say></Response>`);
  }
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${sid}:${secret}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(20000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      sid?: string;
      status?: string;
      message?: string;
      code?: number;
    };
    if (res.ok && json.sid) {
      return {
        ok: true,
        detail: `Twilio 已受理（${channel === "sms" ? "短信" : "通话"} SID ${json.sid}，状态 ${json.status ?? "queued"}）`,
      };
    }
    return {
      ok: false,
      detail: `Twilio 拒绝（HTTP ${res.status}${json.code ? `，错误码 ${json.code}` : ""}${json.message ? `：${json.message}` : ""}）`,
    };
  } catch (e) {
    return { ok: false, detail: `Twilio 请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 阿里云短信 SendSms (RPC signature v1, HMAC-SHA1). The owner's
 *  template must carry a ${content} variable receiving the alert
 *  text — stated in the config guide. */
async function wbSendAliyunSms(
  cfg: WbAlertConfig,
  secret: string,
  text: string,
): Promise<WbSendResult> {
  const c = cfg.sms;
  const phone = c.to.replace(/^\+86/, "");
  const params: Record<string, string> = {
    AccessKeyId: c.accessKeyId,
    Action: "SendSms",
    Format: "JSON",
    PhoneNumbers: phone,
    RegionId: "cn-hangzhou",
    SignName: c.signName,
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: `${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    SignatureVersion: "1.0",
    TemplateCode: c.templateCode,
    TemplateParam: JSON.stringify({ content: text }),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: "2017-05-25",
  };
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~");
  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k] as string)}`)
    .join("&");
  const stringToSign = `POST&${enc("/")}&${enc(canonical)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${secret}&`),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(stringToSign));
  const signature = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
  try {
    const res = await fetch("https://dysmsapi.aliyuncs.com/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `${canonical}&Signature=${enc(signature)}`,
      signal: AbortSignal.timeout(20000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      Code?: string;
      Message?: string;
      BizId?: string;
    };
    if (json.Code === "OK") {
      return { ok: true, detail: `阿里云短信已受理（BizId ${json.BizId ?? "—"}）` };
    }
    return {
      ok: false,
      detail: `阿里云短信拒绝（${json.Code ?? `HTTP ${res.status}`}${json.Message ? `：${json.Message}` : ""}）`,
    };
  } catch (e) {
    return { ok: false, detail: `阿里云短信请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Bark official push API: POST {server}/push with a JSON body
 *  {device_key, title, body, group, level, sound}. Success is only
 *  the server's own code=200; anything else (HTTP error, non-200
 *  code, network failure) is reported verbatim, never as sent. The
 *  device key travels in the request body only — it is never logged
 *  or echoed in the detail string. */
async function wbSendBark(
  cfg: WbAlertConfig,
  deviceKey: string,
  title: string,
  body: string,
): Promise<WbSendResult> {
  const c = cfg.bark;
  // Bark API v2 types: call / volume / isArchive are STRINGS
  // (call="1", volume="10", isArchive="1") per the official docs —
  // numbers/booleans are silently ignored by the server, which would
  // quietly drop the strong-alert behaviour. Keep every value a string.
  const sound = c.sound || (c.level === "critical" ? "alarm" : "");
  const payload: Record<string, string> = {
    device_key: deviceKey,
    title,
    body,
    group: c.group || "数据分析管控台",
    level: c.level,
    isArchive: "1",
  };
  if (sound) payload.sound = sound;
  if (c.call) payload.call = "1";
  if (c.level === "critical") payload.volume = "10";
  const paramsText =
    c.level === "critical"
      ? `强提醒参数 level=critical、call=${c.call ? '"1" 重复响铃约30秒' : "关"}、volume="10" 最高音量、sound=${sound || "默认"}、isArchive="1"`
      : `参数 level=${c.level}、call=${c.call ? '"1" 重复响铃约30秒' : "关"}、sound=${sound || "默认"}、isArchive="1"`;
  try {
    const res = await fetch(`${c.server.replace(/\/+$/, "")}/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
      redirect: "manual",
    });
    const json = (await res.json().catch(() => ({}))) as {
      code?: number;
      message?: string;
    };
    if (res.ok && json.code === 200) {
      return {
        ok: true,
        detail: `Bark 已推送（${c.server} 返回 code 200，分组「${payload.group}」，${paramsText}）`,
      };
    }
    // Bark echoes the device key back in its error message
    // ("failed to get [<key>] device token…") — scrub it before the
    // detail reaches the log or the page.
    const message = (json.message ?? "").split(deviceKey).join("***");
    return {
      ok: false,
      detail: `Bark 拒绝（HTTP ${res.status}${json.code != null ? `，code ${json.code}` : ""}${message ? `：${message}` : ""}；本次${paramsText}）。请核对 Device Key 与服务器地址。`,
    };
  } catch (e) {
    return {
      ok: false,
      detail: `Bark 请求失败：${e instanceof Error ? e.message : String(e)}（本次${paramsText}）`,
    };
  }
}

async function wbSendChannel(
  ctx: Ctx,
  cfg: WbAlertConfig,
  channel: WbChannel,
  subject: string,
  text: string,
): Promise<WbSendResult> {
  const secret = await wbChannelSecret(ctx, channel);
  if (channel === "bark") {
    if (!secret) return { ok: false, detail: "Bark 通道未保存 Device Key" };
    return wbSendBark(cfg, secret, subject, text);
  }
  if (channel === "email") {
    if (!secret) return { ok: false, detail: "邮件通道未保存 SMTP 密码/授权码" };
    return ctx.executePrivileged(privileged.sendSmtpEmail, {
      host: cfg.email.host,
      port: cfg.email.port,
      secure: cfg.email.secure,
      user: cfg.email.user,
      password: secret,
      from: cfg.email.from || cfg.email.user,
      to: cfg.email.to,
      subject,
      text,
    });
  }
  if (channel === "sms") {
    if (cfg.sms.provider === "webhook") {
      return wbSendWebhook(cfg.sms.webhookUrl, secret, {
        channel: "sms",
        to: cfg.sms.to,
        text,
        subject,
        source: "数据分析管控台·交易工作台阈值提醒",
      });
    }
    if (!secret) return { ok: false, detail: "短信通道未保存服务商密钥" };
    if (cfg.sms.provider === "twilio") return wbSendTwilio(cfg, "sms", secret, text);
    return wbSendAliyunSms(cfg, secret, text);
  }
  if (cfg.voice.provider === "webhook") {
    return wbSendWebhook(cfg.voice.webhookUrl, secret, {
      channel: "voice",
      to: cfg.voice.to,
      text,
      subject,
      source: "数据分析管控台·交易工作台阈值提醒",
    });
  }
  if (!secret) return { ok: false, detail: "电话通道未保存服务商密钥" };
  return wbSendTwilio(cfg, "voice", secret, text);
}

type WbDispatch = {
  channel: string;
  label: string;
  status: "sent" | "error" | "skipped";
  detail: string;
};

/** Dispatch triggered alerts over enabled+configured channels.
 *  Zero triggered alerts never send (2026-12-31 owner report: a
 *  00:45 Bark push titled 「阈值提醒 · 0 项触发（）」— the old code
 *  only ran the cooldown filter when alerts.length > 0 and then
 *  fell through to the send with an empty fresh list; the hourly
 *  workbench stage was the one caller that did not guard).
 *  Cooldown: same (channel, metric, level) with an ok log inside
 *  cooldownHours is not resent, with a 30-minute floor even when
 *  cooldownHours is 0; a failed attempt also backs off for
 *  30 minutes (2026-12-31 deep test: Bark timeouts retried
 *  every 2-minute live round indefinitely — log spam, and a
 *  timed-out request may still have delivered the critical
 *  alarm, so blind retries can ring the phone repeatedly).
 *  The cooldown is claimed BEFORE sending: one atomic
 *  INSERT…WHERE NOT EXISTS per metric writes the log row first
 *  (status ok, detail 发送中）, and the send result updates that
 *  row afterwards. The old read-cooldown → send → log order let
 *  two overlapping rounds (2-minute live cron vs hourly
 *  workbench stage / manual check) both pass the cooldown read
 *  before either logged, so VIX ≤15.45 pushed twice a minute
 *  apart on 2026-12-30 23:19/23:20 while 红利/VXN, logged at
 *  23:16, were correctly cooled. A claim row left at 发送中 by a
 *  crashed send still cools the metric — anti-spam wins.
 *  One combined message per channel; one log row per included
 *  metric so cooldowns stay per-metric. */
export async function dispatchWbAlerts(
  ctx: Ctx,
  alerts: WbAlert[],
  kind: "alert" | "test",
  testChannel?: WbChannel,
): Promise<WbDispatch[]> {
  if (kind === "alert" && alerts.length === 0) return [];
  const cfg = await wbAlertConfig(ctx);
  const channels: WbChannel[] = testChannel ? [testChannel] : ["bark", "email", "sms", "voice"];
  const out: WbDispatch[] = [];
  const db = ctx.db<typeof schema>();
  for (const channel of channels) {
    const label = WB_CHANNEL_LABELS[channel];
    const secret = await wbChannelSecret(ctx, channel);
    const configured = wbChannelConfigured(cfg, channel, Boolean(secret));
    if (kind === "alert" && !cfg[channel].enabled) {
      out.push({ channel, label, status: "skipped", detail: "通道未启用" });
      continue;
    }
    if (!configured) {
      out.push({ channel, label, status: "skipped", detail: "通道配置不完整，未发送" });
      continue;
    }
    const targetMasked = wbMaskTarget(channel, cfg, secret);
    let fresh = alerts;
    const claimIds: number[] = [];
    if (kind === "alert") {
      // Atomic claim-before-send (see the function doc): the
      // INSERT only lands when no ok row inside the cooldown
      // window (30-minute floor) and no error row inside the
      // 30-minute backoff exists for this metric+direction, so
      // a concurrent round that starts while this send is still
      // in flight sees the claim row and skips instead of
      // pushing a duplicate a minute later.
      const nowMs = Date.now();
      const okSince = new Date(
        nowMs - Math.max(cfg.cooldownHours * 3600000, 30 * 60_000),
      ).toISOString();
      const errSince = new Date(nowMs - 30 * 60_000).toISOString();
      const claimedAt = new Date(nowMs).toISOString();
      fresh = [];
      for (const a of alerts) {
        const rows = await db.all<{ id: number }>(sql`
          INSERT INTO workbench_alert_log
            (created_at, channel, kind, metric, level, target_masked, status, detail)
          SELECT ${claimedAt}, ${channel}, 'alert', ${a.key}, ${a.level},
                 ${targetMasked}, 'ok', '发送中（已占位防重复）'
          WHERE NOT EXISTS (
            SELECT 1 FROM workbench_alert_log
            WHERE channel = ${channel} AND kind = 'alert'
              AND metric = ${a.key} AND level = ${a.level}
              AND ((status = 'ok' AND created_at >= ${okSince})
                OR (status = 'error' AND created_at >= ${errSince}))
          )
          RETURNING id
        `);
        const claimId = rows[0]?.id;
        if (typeof claimId === "number") {
          fresh.push(a);
          claimIds.push(claimId);
        }
      }
      if (fresh.length === 0) {
        out.push({
          channel,
          label,
          status: "skipped",
          detail: `同指标同方向在冷却/失败退避期内，未重复发送`,
        });
        continue;
      }
    }
    const nowBj = bjDateTimeText(new Date());
    // Bark is a phone push: one combined notification even when
    // several metrics trigger together, titled by the trigger itself
    // (阈值提醒 · VIX ≥35) with value/threshold/data-time in the body.
    const barkTitle =
      kind === "test"
        ? cfg.bark.level === "critical"
          ? "阈值提醒测试 · Bark 强提醒"
          : "阈值提醒测试 · Bark"
        : fresh.length === 1 && fresh[0]
          ? `阈值提醒 · ${fresh[0].label} ${fresh[0].level === "high" ? "≥" : "≤"}${fresh[0].threshold}${fresh[0].unit}`
          : `阈值提醒 · ${fresh.length} 项触发（${fresh.map((a) => a.label).join("、")}）`;
    const barkBody =
      kind === "test"
        ? `这是一条来自数据分析管控台交易工作台的 Bark 通道测试推送${cfg.bark.level === "critical" ? "（强提醒：重要警告 + 重复响铃约30秒 + 最高音量）" : ""}，收到即说明配置可用。发送时间：${nowBj}（北京时间）。`
        : `${fresh
            .map(
              (a) =>
                `${a.label} 当前 ${a.value}${a.unit} ${a.level === "high" ? "≥" : "≤"} 阈值 ${a.threshold}${a.unit}${a.date ? `（数据 ${a.date}）` : ""}`,
            )
            .join("\n")}\n检查时间：${nowBj}（北京时间）。请打开管控台交易工作台查看详情。本提醒为数据提示，不构成投资建议。`;
    const subject =
      channel === "bark"
        ? barkTitle
        : kind === "test"
          ? "【数据分析管控台】阈值提醒测试消息"
          : `【数据分析管控台】阈值提醒触发（${fresh.map((a) => a.label).join("、")}）`;
    const text =
      channel === "bark"
        ? barkBody
        : kind === "test"
          ? `这是一条来自数据分析管控台交易工作台的${label}通道测试消息，收到即说明配置可用。发送时间：${nowBj}（北京时间）。`
          : `交易工作台市场温度阈值提醒（${nowBj} 北京时间）：\n${fresh.map((a) => `· ${a.message}`).join("\n")}\n请打开管控台交易工作台查看详情。本提醒为数据提示，不构成投资建议。`;
    let result: WbSendResult;
    try {
      result = await wbSendChannel(ctx, cfg, channel, subject, text);
    } catch (e) {
      result = {
        ok: false,
        detail: `${label}发送异常：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (kind === "test") {
      await wbLogAlert(ctx, {
        channel,
        kind,
        metric: "",
        level: "",
        targetMasked,
        status: result.ok ? "ok" : "error",
        detail: result.detail,
      });
    } else {
      // Settle the claim rows written before the send; their
      // created_at stays the claim time the cooldown reads.
      for (const claimId of claimIds) {
        await db
          .update(schema.workbenchAlertLog)
          .set({
            status: result.ok ? "ok" : "error",
            detail: result.detail.slice(0, 500),
          })
          .where(eq(schema.workbenchAlertLog.id, claimId));
      }
    }
    out.push({
      channel,
      label,
      status: result.ok ? "sent" : "error",
      detail: result.detail,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 创业板/中证红利比值总览 (2026-12-29): 16 年日线历史 for the
// StyleRatioCard detail page. 创业板指 399006 ÷ 中证红利 000922,
// 2010-06 起 (创业板指发布日）与用户图片周期一致。主源东财
// push2his 日K (klt=101, fqt=0 指数点位不复权）; 备用实测
// (2026-12-29 本机出口）: 创业板指新浪 getKLineData sz399006
// datalen=6000 全量 4027 条、极值与东财一致 (2010/12 高 1239.60、
// 2015/06 高 4037.96、2026/06 高 4380.41); 中证红利新浪数据停在
// 2019-01-30 不可用，备用走中证指数官网 index-perf (000922,
// 4027 条，锚点日收盘与东财口径一致）。两条序列按日期对齐后
// 缓存进 workbench_settings (style_ratio_history_v1)，每日收盘后
// 后台更新；当前点由前端叠加 15 秒实时层，不写历史。
// 高低点锚点 = 创业板指周期转折的盘中极值 (与用户图片逐个
// 对上：1240/585/4038/1185/3576/1483/4380); 比值锚点 = 该极值日
// 的收盘比值 (创业板收盘 ÷ 红利收盘：0.39/0.28/0.65/0.33/0.69/
// 0.31/0.84)，红利点位 = 该日红利收盘。
// ---------------------------------------------------------------------------

type RatioBar = { date: string; close: number; high: number; low: number };

const RATIO_ANCHOR_WINDOWS: { from: string; to: string; kind: "high" | "low" }[] = [
  { from: "2010-06-01", to: "2011-03-31", kind: "high" },
  { from: "2012-01-01", to: "2013-03-31", kind: "low" },
  { from: "2015-01-01", to: "2015-12-31", kind: "high" },
  { from: "2018-01-01", to: "2019-03-31", kind: "low" },
  { from: "2021-01-01", to: "2021-12-31", kind: "high" },
  { from: "2023-06-01", to: "2024-12-31", kind: "low" },
  { from: "2026-01-01", to: "9999-12-31", kind: "high" },
];

async function fetchEmIndexKline(secid: string): Promise<RatioBar[]> {
  const hosts = [
    "push2his.eastmoney.com",
    "82.push2his.eastmoney.com",
    "48.push2his.eastmoney.com",
    "61.push2his.eastmoney.com",
    "91.push2his.eastmoney.com",
    "7.push2his.eastmoney.com",
  ];
  const startAt = [...secid].reduce((a, c) => a + c.charCodeAt(0), 0) % hosts.length;
  const rotated = [...hosts.slice(startAt), ...hosts.slice(0, startAt)].slice(0, 3);
  const oneHost = async (host: string): Promise<RatioBar[]> => {
    const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}&ut=fa5fd1943c7b386f172d6893dbfba10b&fields1=f1&fields2=f51,f52,f53,f54,f55&klt=101&fqt=0&beg=20100601&end=20500101`;
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        Referer: "https://quote.eastmoney.com/",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`push2his ${secid} HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { klines?: string[] } };
    const klines = json.data?.klines;
    if (!klines || klines.length < 1000) throw new Error(`push2his ${secid} 数据不足`);
    const bars: RatioBar[] = [];
    for (const line of klines) {
      const p = line.split(",");
      const close = Number(p[2]);
      const high = Number(p[3]);
      const low = Number(p[4]);
      if (p[0] && Number.isFinite(close) && close > 0) {
        bars.push({ date: p[0], close, high: Number.isFinite(high) ? high : close, low: Number.isFinite(low) ? low : close });
      }
    }
    bars.sort((a, b) => (a.date < b.date ? -1 : 1));
    return bars;
  };
  return Promise.any(rotated.map(oneHost));
}

async function fetchSinaChinextKline(): Promise<RatioBar[]> {
  const url =
    "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=sz399006&scale=240&ma=no&datalen=6000";
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://finance.sina.com.cn/" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`新浪创业板指日K HTTP ${res.status}`);
  const rows = (await res.json()) as { day?: string; close?: string; high?: string; low?: string }[];
  const bars: RatioBar[] = [];
  for (const r of rows) {
    const close = Number(r.close);
    if (r.day && Number.isFinite(close) && close > 0) {
      const high = Number(r.high);
      const low = Number(r.low);
      bars.push({ date: r.day, close, high: Number.isFinite(high) ? high : close, low: Number.isFinite(low) ? low : close });
    }
  }
  if (bars.length < 1000) throw new Error("新浪创业板指日K数据不足");
  bars.sort((a, b) => (a.date < b.date ? -1 : 1));
  return bars;
}

async function fetchCsiDividendKline(): Promise<RatioBar[]> {
  const end = new Date(Date.now() + 370 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
  const url = `https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=000922&startDate=20100601&endDate=${end}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.csindex.com.cn/" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`中证指数官网 HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: { tradeDate?: string; close?: number; high?: number; low?: number }[];
  };
  const bars: RatioBar[] = [];
  for (const r of json.data ?? []) {
    if (r.tradeDate && typeof r.close === "number" && r.close > 0) {
      const d = r.tradeDate;
      bars.push({
        date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
        close: r.close,
        high: typeof r.high === "number" ? r.high : r.close,
        low: typeof r.low === "number" ? r.low : r.close,
      });
    }
  }
  if (bars.length < 1000) throw new Error("中证指数官网数据不足");
  bars.sort((a, b) => (a.date < b.date ? -1 : 1));
  return bars;
}

type StyleRatioHistory = {
  fetchedAt: string;
  source: string;
  points: { d: string; c: number; v: number }[];
  anchors: { date: string; kind: "high" | "low"; extreme: number; chinextClose: number; dividendClose: number }[];
};

async function fetchStyleRatioHistory(): Promise<StyleRatioHistory> {
  const [cx, dv] = await Promise.all([
    fetchEmIndexKline("0.399006")
      .then((bars) => ({ bars, source: "东方财富" }))
      .catch(async () => ({ bars: await fetchSinaChinextKline(), source: "新浪财经" })),
    fetchEmIndexKline("1.000922")
      .then((bars) => ({ bars, source: "东方财富" }))
      .catch(async () => ({ bars: await fetchCsiDividendKline(), source: "中证指数官网" })),
  ]);
  const dvByDate = new Map(dv.bars.map((b) => [b.date, b.close]));
  const points: StyleRatioHistory["points"] = [];
  for (const b of cx.bars) {
    const v = dvByDate.get(b.date);
    if (v != null && v > 0) {
      points.push({ d: b.date, c: Math.round(b.close * 100) / 100, v: Math.round(v * 100) / 100 });
    }
  }
  if (points.length < 1000) throw new Error("创业板/红利对齐后数据不足");
  const anchors: StyleRatioHistory["anchors"] = [];
  for (const w of RATIO_ANCHOR_WINDOWS) {
    const seg = cx.bars.filter((b) => b.date >= w.from && b.date <= w.to && dvByDate.has(b.date));
    if (seg.length === 0) continue;
    const pick =
      w.kind === "high"
        ? seg.reduce((a, b) => (b.high > a.high ? b : a))
        : seg.reduce((a, b) => (b.low < a.low ? b : a));
    anchors.push({
      date: pick.date,
      kind: w.kind,
      extreme: Math.round((w.kind === "high" ? pick.high : pick.low) * 100) / 100,
      chinextClose: Math.round(pick.close * 100) / 100,
      dividendClose: Math.round((dvByDate.get(pick.date) ?? 0) * 100) / 100,
    });
  }
  const source =
    cx.source === dv.source ? cx.source : `创业板指${cx.source} · 中证红利${dv.source}`;
  return { fetchedAt: new Date().toISOString(), source, points, anchors };
}

let styleRatioRefreshInFlight: Promise<StyleRatioHistory> | null = null;

async function loadStyleRatioHistory(
  ctx: Ctx,
): Promise<{ history: StyleRatioHistory | null; error: string }> {
  const raw = await wbSetting(ctx, "style_ratio_history_v1");
  let cached: StyleRatioHistory | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as StyleRatioHistory;
      if (Array.isArray(parsed.points) && parsed.points.length > 1000 && parsed.fetchedAt) {
        cached = parsed;
      }
    } catch {
      cached = null;
    }
  }
  // 每日追加新交易日 (2026-12-30, owner: 数据要更新、包括图表；
  // 跨日打开不能停在旧日期）. Stale is judged by Beijing date,
  // not just age: (a) cache older than 12h; (b) a new Beijing day
  // has started trading (≥09:30) since the cache was fetched, so
  // yesterday's bar finalises and today's appends; (c) today's
  // close should exist (≥15:05) but the tail bar predates today
  // and the cache was fetched before today's close. Pre-open with
  // yesterday's final bar cached is fresh — the live overlay
  // carries the current point and the label says 盘前 · 昨收.
  const bjNow = bjDateTimeText(new Date());
  const bjToday = bjNow.slice(0, 10);
  const bjMinutes = Number(bjNow.slice(11, 13)) * 60 + Number(bjNow.slice(14, 16));
  const fetchedBj = cached ? bjDateTimeText(new Date(cached.fetchedAt)) : "";
  const lastPointDate = cached?.points[cached.points.length - 1]?.d ?? "";
  const stale =
    !cached ||
    Date.now() - Date.parse(cached.fetchedAt) > 12 * 3600_000 ||
    (fetchedBj.slice(0, 10) < bjToday && bjMinutes >= 570) ||
    (bjMinutes >= 905 && lastPointDate < bjToday && fetchedBj < `${bjToday} 15:05`);
  if (cached && !stale) return { history: cached, error: "" };
  if (!styleRatioRefreshInFlight) {
    styleRatioRefreshInFlight = (async () => {
      const fresh = await fetchStyleRatioHistory();
      await wbSetSetting(ctx, "style_ratio_history_v1", JSON.stringify(fresh));
      return fresh;
    })().finally(() => {
      styleRatioRefreshInFlight = null;
    });
  }
  if (!cached) {
    try {
      return { history: await styleRatioRefreshInFlight, error: "" };
    } catch (e) {
      return { history: null, error: e instanceof Error ? e.message : "历史数据拉取失败" };
    }
  }
  // Stale cache: wait briefly for the fresh history so a cross-day
  // open lands on the new trading day in the same response (the
  // client already painted its local seed, so this never blocks
  // first frame); on timeout/failure serve the cache and let the
  // refresh finish in the background for the next silent refetch.
  try {
    const fresh = await Promise.race([
      styleRatioRefreshInFlight,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);
    return { history: fresh ?? cached, error: "" };
  } catch {
    return { history: cached, error: "" };
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export const workbenchActions = {
  getWorkbench: defineAction({
    description:
      "读取交易工作台：我的标的池（默认红利低波50ETF南方 515450.SH、标普500 ETF-Vanguard VOO.US、纳斯达克100指数ETF-Invesco QQQM.US、黄金ETF华安 518880.SH）、收益全景矩阵（昨日/近一周/近一月/近三月/近半年/近一年/今年，前复权基准收盘，含盘中全列滚动的基准与折算系数）、周K RSI(14)（完整周收盘、近52周分位、连续超买/超卖周数，含盘中预估的 Wilder 状态）、市场温度四卡（南方基金红利温度计官方接口值含估值/拥挤/情绪分项与历史走势、VIX、VXN、CNN恐惧贪婪，含90日高低极值口径）、阈值提醒触发状态与 Bark/邮件/短信/电话四通道配置状态。",
    request: z.object({}),
    response: workbenchResponse,
    handler: async (ctx): Promise<WorkbenchPayload> => buildWorkbench(ctx),
  }),

  addWorkbenchSymbol: defineAction({
    description:
      "往交易工作台标的池添加一只标的：输入 A股/港股/美股/期货代码或名称（如 510300、00700.HK、VOO、沪金、螺纹钢、GC、CL、ES），期货为主力连续合约（国内东财主连、国际 Yahoo 连续），服务端解析后立即抓取近5年前复权日线入库，下方矩阵与周K RSI 随即更新。仅所有者可改。",
    request: z.object({ query: z.string().trim().min(1).max(40) }),
    response: z.object({
      ok: z.boolean(),
      symbol: z.string(),
      displayCode: z.string(),
      name: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      await ensureWbPool(ctx);
      const resolved = await resolveWbQuery(args.query);
      const db = ctx.db<typeof schema>();
      const pool = await db.select().from(schema.workbenchPool);
      if (pool.some((p) => p.symbol === resolved.symbol)) {
        return {
          ok: true,
          symbol: resolved.symbol,
          displayCode: resolved.displayCode,
          name: resolved.name,
          message: `${resolved.name || resolved.displayCode} 已在标的池中。`,
        };
      }
      if (pool.length >= WB_MAX_POOL) {
        throw new Error(`标的池最多 ${WB_MAX_POOL} 只，先删掉一只再添加。`);
      }
      const { bars, longName } = await fetchWbBarsFilled(resolved.symbol, 5);
      if (bars.length < 20) {
        throw new Error(`「${args.query}」解析为 ${resolved.displayCode}，但行情数据不足（${bars.length} 个点），未添加。`);
      }
      const name = resolved.name || longName || resolved.displayCode;
      const sortOrder = pool.reduce((m, p) => Math.max(m, p.sortOrder), -1) + 1;
      await db.insert(schema.workbenchPool).values({
        symbol: resolved.symbol,
        displayCode: resolved.displayCode,
        name,
        market: resolved.market,
        sortOrder,
        createdAt: new Date().toISOString(),
      });
      await storeWbBars(ctx, resolved.symbol, bars);
      ctx.invalidateQueries();
      return {
        ok: true,
        symbol: resolved.symbol,
        displayCode: resolved.displayCode,
        name,
        message: `已添加 ${name}（${resolved.displayCode}），矩阵与周K RSI 已更新。`,
      };
    },
  }),

  removeWorkbenchSymbol: defineAction({
    description: "从交易工作台标的池删除一只标的（按 Yahoo symbol，如 515450.SS / VOO）。仅所有者可改。",
    request: z.object({ symbol: z.string().trim().min(1).max(24) }),
    response: z.object({ ok: z.boolean(), removed: z.number() }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const before = await db
        .select()
        .from(schema.workbenchPool)
        .where(eq(schema.workbenchPool.symbol, args.symbol));
      await db.delete(schema.workbenchPool).where(eq(schema.workbenchPool.symbol, args.symbol));
      // Drop its live quote too — an orphaned wb: row kept being
      // served on every poll and would resurface as a stale
      // price if the symbol were re-added (2026-12-30 self-test).
      await db
        .delete(schema.liveQuotes)
        .where(eq(schema.liveQuotes.key, `wb:${args.symbol}`));
      ctx.invalidateQueries();
      return { ok: true, removed: before.length };
    },
  }),

  reorderWorkbenchPool: defineAction({
    description:
      "保存交易工作台标的池的新顺序（长按拖动卡片后调用）：传入按新顺序排列的全部 Yahoo symbol 数组，写入 sort_order 持久化，刷新/换设备保持；收益矩阵与周K RSI 默认跟随此顺序。仅所有者可改。",
    request: z.object({
      symbols: z.array(z.string().trim().min(1).max(24)).min(1).max(24),
    }),
    response: z.object({ ok: z.boolean(), order: z.array(z.string()) }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const pool = await db
        .select()
        .from(schema.workbenchPool)
        .orderBy(asc(schema.workbenchPool.sortOrder), asc(schema.workbenchPool.id));
      const known = new Set(pool.map((r) => r.symbol));
      const wanted = [...new Set(args.symbols)].filter((s) => known.has(s));
      // Any pool symbol the caller omitted keeps its relative order
      // after the named ones — a partial list never drops a card.
      const order = [...wanted, ...pool.map((r) => r.symbol).filter((s) => !wanted.includes(s))];
      for (let i = 0; i < order.length; i++) {
        await db
          .update(schema.workbenchPool)
          .set({ sortOrder: i })
          .where(eq(schema.workbenchPool.symbol, order[i] as string));
      }
      ctx.invalidateQueries();
      return { ok: true, order };
    },
  }),

  setWorkbenchThresholds: defineAction({
    description:
      "设置交易工作台市场温度的阈值提醒区间（红利温度计/VIX/VXN/CNN 各一对下限/上限），持久化存储；触发时页面内醒目标示，并按已配置启用的 Bark/邮件/短信/电话通道自动发送（冷却期内不重复）。仅所有者可改。",
    request: wbThresholdsZ,
    response: z.object({ ok: z.boolean(), thresholds: wbThresholdsZ }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const pairs: [string, number, number][] = [
        ["红利温度计", args.dividendLow, args.dividendHigh],
        ["VIX", args.vixLow, args.vixHigh],
        ["VXN", args.vxnLow, args.vxnHigh],
        ["CNN", args.cnnLow, args.cnnHigh],
      ];
      for (const [label, low, high] of pairs) {
        if (!(low < high)) throw new Error(`${label} 的下限必须小于上限。`);
      }
      await wbSetSetting(ctx, "thresholds", JSON.stringify(args));
      ctx.invalidateQueries();
      return { ok: true, thresholds: args };
    },
  }),

  dismissWorkbenchAlerts: defineAction({
    description:
      "忽略当前阈值提醒横幅（页面左滑删除时调用）：按触发签名（指标:方向:阈值，如 dividend:high:71）持久化已忽略状态，刷新/轮询/重开页面不再出现；指标回到正常区后再次触发、或新增其他指标触发时横幅重新出现。只影响页面横幅，不影响 Bark/邮件/短信/电话的发送与冷却。仅所有者可改。",
    request: z.object({
      signatures: z
        .array(z.string().regex(WB_ALERT_SIG_RE))
        .min(1)
        .max(8),
    }),
    response: z.object({ ok: z.boolean(), dismissedAlerts: z.array(z.string()) }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const merged = [...new Set([...(await wbDismissedAlertSigs(ctx)), ...args.signatures])].slice(-16);
      await wbSetSetting(ctx, "alert_dismissed", JSON.stringify(merged));
      ctx.invalidateQueries();
      return { ok: true, dismissedAlerts: merged };
    },
  }),

  recordDividendTemp: defineAction({
    description:
      "手工录入南方基金红利温度计读数并覆盖官方接口值（填 App 里看到的温度与日期，页面如实标注手工录入；官方接口每日自动抓取，手工值覆盖同日或更新日期的显示）；value 传 null 清除手工值并恢复官方接口最新值。仅所有者可改。",
    request: z.object({
      value: z.number().min(0).max(100).nullable(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({ ok: z.boolean(), value: z.number().nullable(), date: z.string() }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const db = ctx.db<typeof schema>();
      if (args.value == null) {
        // Clear the manual override and restore the newest official
        // print from history immediately (no wait for next refresh).
        const hist = await db
          .select()
          .from(schema.dividendTempHistory)
          .orderBy(desc(schema.dividendTempHistory.date))
          .limit(1);
        const latest = hist[0];
        const row = {
          key: "dividend",
          value: latest?.value ?? null,
          date: latest?.date ?? "",
          source: latest?.source ?? "",
          note: latest ? DIVIDEND_NOTE : "",
          updatedAt: new Date().toISOString(),
        };
        await db
          .insert(schema.workbenchTemp)
          .values(row)
          .onConflictDoUpdate({ target: schema.workbenchTemp.key, set: row });
        ctx.invalidateQueries();
        return { ok: true, value: row.value, date: row.date };
      }
      const row = {
        key: "dividend",
        value: args.value,
        date: args.date,
        source: "手工录入（南方基金 App 读数，覆盖官方接口值）",
        note: `${DIVIDEND_NOTE}当前显示为所有者手工录入的 App 读数；清除录入后恢复官方接口值。`,
        updatedAt: new Date().toISOString(),
      };
      await db
        .insert(schema.workbenchTemp)
        .values(row)
        .onConflictDoUpdate({ target: schema.workbenchTemp.key, set: row });
      ctx.invalidateQueries();
      return { ok: true, value: args.value, date: row.date };
    },
  }),

  checkWorkbenchAlerts: defineAction({
    description:
      "立即检查交易工作台四张市场温度卡是否触及阈值提醒区间；触发时按已配置启用的 Bark/邮件/短信/电话通道发送（同指标同方向冷却期内不重复），返回触发清单、检查时间与各通道发送结果。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({}),
    response: z.object({
      checkedAt: z.string(),
      alerts: z.array(
        z.object({ key: z.string(), label: z.string(), level: z.string(), message: z.string() }),
      ),
      dispatches: z.array(
        z.object({
          channel: z.string(),
          label: z.string(),
          status: z.string(),
          detail: z.string(),
        }),
      ),
      temps: z.array(wbTempZ),
      thresholds: wbThresholdsZ,
    }),
    async handler(ctx) {
      const [temps, thresholds] = await Promise.all([wbTemps(ctx), wbThresholds(ctx)]);
      const alerts = wbAlerts(temps, thresholds);
      const dispatches =
        alerts.length > 0 ? await dispatchWbAlerts(ctx, alerts, "alert") : [];
      if (dispatches.some((d) => d.status !== "skipped")) ctx.invalidateQueries();
      return {
        checkedAt: bjDateTimeText(new Date()),
        alerts,
        dispatches,
        temps,
        thresholds,
      };
    },
  }),

  getAlertConfig: defineAction({
    description:
      "读取交易工作台阈值提醒四通道（Bark iOS 推送 / 邮件 SMTP / 短信 / 电话）的配置与最近发送日志。密钥（Bark Device Key 等）只回 hasSecret 标记、永不回显；仅所有者可读。",
    request: z.object({}),
    response: z.object({
      bark: z.object({
        enabled: z.boolean(),
        server: z.string(),
        group: z.string(),
        level: z.string(),
        sound: z.string(),
        call: z.boolean(),
        hasSecret: z.boolean(),
        configured: z.boolean(),
      }),
      email: z.object({
        enabled: z.boolean(),
        host: z.string(),
        port: z.number(),
        secure: z.boolean(),
        user: z.string(),
        from: z.string(),
        to: z.string(),
        hasSecret: z.boolean(),
        configured: z.boolean(),
      }),
      sms: z.object({
        enabled: z.boolean(),
        provider: z.string(),
        to: z.string(),
        webhookUrl: z.string(),
        accountSid: z.string(),
        from: z.string(),
        accessKeyId: z.string(),
        signName: z.string(),
        templateCode: z.string(),
        hasSecret: z.boolean(),
        configured: z.boolean(),
      }),
      voice: z.object({
        enabled: z.boolean(),
        provider: z.string(),
        to: z.string(),
        webhookUrl: z.string(),
        accountSid: z.string(),
        from: z.string(),
        hasSecret: z.boolean(),
        configured: z.boolean(),
      }),
      cooldownHours: z.number(),
      logs: z.array(
        z.object({
          timeBj: z.string(),
          channel: z.string(),
          label: z.string(),
          kind: z.string(),
          metric: z.string(),
          level: z.string(),
          targetMasked: z.string(),
          status: z.string(),
          detail: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      wbRequireOwner(ctx);
      const cfg = await wbAlertConfig(ctx);
      const db = ctx.db<typeof schema>();
      const [barkSecret, emailSecret, smsSecret, voiceSecret, logs] = await Promise.all([
        wbChannelSecret(ctx, "bark"),
        wbChannelSecret(ctx, "email"),
        wbChannelSecret(ctx, "sms"),
        wbChannelSecret(ctx, "voice"),
        db
          .select()
          .from(schema.workbenchAlertLog)
          .orderBy(desc(schema.workbenchAlertLog.id))
          .limit(20),
      ]);
      return {
        bark: {
          enabled: cfg.bark.enabled,
          server: cfg.bark.server,
          group: cfg.bark.group,
          level: cfg.bark.level,
          sound: cfg.bark.sound,
          call: cfg.bark.call,
          hasSecret: Boolean(barkSecret),
          configured: wbChannelConfigured(cfg, "bark", Boolean(barkSecret)),
        },
        email: {
          ...cfg.email,
          hasSecret: Boolean(emailSecret),
          configured: wbChannelConfigured(cfg, "email", Boolean(emailSecret)),
        },
        sms: {
          ...cfg.sms,
          hasSecret: Boolean(smsSecret),
          configured: wbChannelConfigured(cfg, "sms", Boolean(smsSecret)),
        },
        voice: {
          ...cfg.voice,
          hasSecret: Boolean(voiceSecret),
          configured: wbChannelConfigured(cfg, "voice", Boolean(voiceSecret)),
        },
        cooldownHours: cfg.cooldownHours,
        logs: logs.map((r) => ({
          timeBj: bjDateTimeText(new Date(r.createdAt)),
          channel: r.channel,
          label: WB_CHANNEL_LABELS[r.channel as WbChannel] ?? r.channel,
          kind: r.kind,
          metric: r.metric,
          level: r.level,
          targetMasked: r.targetMasked,
          status: r.status,
          detail: r.detail,
        })),
      };
    },
  }),

  saveAlertChannel: defineAction({
    description:
      "保存交易工作台阈值提醒某个通道（bark iOS 推送 / email 邮件 SMTP / sms 短信 / voice 电话）的配置：启用开关、服务商字段与可选密钥（Bark 的 secret 即 Device Key，只存服务端密钥表、不回显；secret 留空表示保留已存密钥，clearSecret=true 清除）。同时可设置防重复冷却小时数。仅所有者可改。",
    request: z.object({
      channel: z.enum(["bark", "email", "sms", "voice"]),
      enabled: z.boolean(),
      cooldownHours: z.number().min(0).max(720).optional(),
      // bark (secret carries the Device Key)
      barkServer: z.string().trim().max(500).optional(),
      barkGroup: z.string().trim().max(64).optional(),
      barkLevel: z.enum(["active", "timeSensitive", "critical"]).optional(),
      barkSound: z.string().trim().max(64).optional(),
      barkCall: z.boolean().optional(),
      // email
      host: z.string().trim().max(255).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      secure: z.boolean().optional(),
      user: z.string().trim().max(255).optional(),
      from: z.string().trim().max(255).optional(),
      // shared
      to: z.string().trim().max(255).optional(),
      provider: z.enum(["webhook", "twilio", "aliyun"]).optional(),
      webhookUrl: z.string().trim().max(500).optional(),
      accountSid: z.string().trim().max(128).optional(),
      accessKeyId: z.string().trim().max(128).optional(),
      signName: z.string().trim().max(64).optional(),
      templateCode: z.string().trim().max(64).optional(),
      secret: z.string().max(512).optional(),
      clearSecret: z.boolean().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      channel: z.string(),
      configured: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const cfg = await wbAlertConfig(ctx);
      const channel = args.channel;
      if (args.cooldownHours != null) cfg.cooldownHours = args.cooldownHours;
      const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (channel === "bark") {
        const c = cfg.bark;
        c.enabled = args.enabled;
        if (args.barkServer != null) c.server = wbValidateBarkServer(args.barkServer);
        if (args.barkGroup != null) c.group = args.barkGroup || "数据分析管控台";
        if (args.barkLevel != null) c.level = args.barkLevel;
        if (args.barkSound != null) c.sound = args.barkSound;
        if (args.barkCall != null) c.call = args.barkCall;
        if (args.secret != null && args.secret.trim() !== "" && !/^[A-Za-z0-9_-]{8,128}$/.test(args.secret.trim())) {
          throw new Error("Bark Device Key 格式不正确：请在 iPhone 的 Bark App 首页复制 Device Key 后完整粘贴（不要带空格或网址）。");
        }
      } else if (channel === "email") {
        const c = cfg.email;
        c.enabled = args.enabled;
        if (args.host != null) {
          if (args.host && wbHostBlocked(args.host)) {
            throw new Error("SMTP 服务器不能指向内网/本机地址。");
          }
          c.host = args.host;
        }
        if (args.port != null) c.port = args.port;
        if (args.secure != null) c.secure = args.secure;
        if (args.user != null) c.user = args.user;
        if (args.from != null) {
          if (args.from && !emailRe.test(args.from)) throw new Error("发件邮箱格式不正确。");
          c.from = args.from;
        }
        if (args.to != null) {
          if (args.to && !emailRe.test(args.to)) throw new Error("收件邮箱格式不正确。");
          c.to = args.to;
        }
      } else if (channel === "sms") {
        const c = cfg.sms;
        c.enabled = args.enabled;
        if (args.provider != null) c.provider = args.provider;
        if (args.to != null) c.to = args.to ? wbNormalizePhone(args.to) : "";
        if (args.webhookUrl != null) {
          c.webhookUrl = args.webhookUrl ? wbValidateWebhookUrl(args.webhookUrl) : "";
        }
        if (args.accountSid != null) c.accountSid = args.accountSid;
        if (args.from != null) c.from = args.from ? wbNormalizePhone(args.from) : "";
        if (args.accessKeyId != null) c.accessKeyId = args.accessKeyId;
        if (args.signName != null) c.signName = args.signName;
        if (args.templateCode != null) c.templateCode = args.templateCode;
      } else {
        const c = cfg.voice;
        c.enabled = args.enabled;
        if (args.provider != null) {
          if (args.provider === "aliyun") throw new Error("电话通道不支持阿里云，请选 Webhook 或 Twilio。");
          c.provider = args.provider;
        }
        if (args.to != null) c.to = args.to ? wbNormalizePhone(args.to) : "";
        if (args.webhookUrl != null) {
          c.webhookUrl = args.webhookUrl ? wbValidateWebhookUrl(args.webhookUrl) : "";
        }
        if (args.accountSid != null) c.accountSid = args.accountSid;
        if (args.from != null) c.from = args.from ? wbNormalizePhone(args.from) : "";
      }
      const db = ctx.db<typeof schema>();
      const existingSecret = await wbChannelSecret(ctx, channel);
      const prospectiveSecret = args.clearSecret
        ? false
        : Boolean((args.secret != null && args.secret.trim() !== "") || existingSecret);
      const configured = wbChannelConfigured(cfg, channel, prospectiveSecret);
      if (args.enabled && !configured) {
        throw new Error(
          `${WB_CHANNEL_LABELS[channel]}通道配置不完整，无法启用：请补齐必填字段与密钥后再保存（本次未保存任何修改）。`,
        );
      }
      if (args.clearSecret) {
        await db
          .delete(schema.serverSecrets)
          .where(eq(schema.serverSecrets.name, WB_CHANNEL_SECRETS[channel]));
      } else if (args.secret != null && args.secret.trim() !== "") {
        await db
          .insert(schema.serverSecrets)
          .values({
            name: WB_CHANNEL_SECRETS[channel],
            value: args.secret.trim(),
            updatedAt: new Date().toISOString(),
          })
          .onConflictDoUpdate({
            target: schema.serverSecrets.name,
            set: { value: args.secret.trim(), updatedAt: new Date().toISOString() },
          });
      }
      // Persist the one-time strong-alert upgrade marker with any save.
      cfg.bark.strongDefaultApplied = true;
      await wbSetSetting(ctx, "alert_channels", JSON.stringify(cfg));
      ctx.invalidateQueries();
      return {
        ok: true,
        channel,
        configured,
        message: configured
          ? `${WB_CHANNEL_LABELS[channel]}通道配置已保存${args.enabled ? "并启用" : "（未启用）"}，可用「发送测试」验证。`
          : `${WB_CHANNEL_LABELS[channel]}通道配置已保存，但尚不完整（缺必填字段或密钥），补齐后才能启用发送。`,
      };
    },
  }),

  testAlertChannel: defineAction({
    description:
      "向交易工作台阈值提醒某个已配置通道（bark/email/sms/voice）真实发送一条测试消息并记录日志，返回服务商的真实结果（成功受理或失败原因）。仅所有者可操作。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({ channel: z.enum(["bark", "email", "sms", "voice"]) }),
    response: z.object({
      ok: z.boolean(),
      channel: z.string(),
      label: z.string(),
      detail: z.string(),
    }),
    async handler(ctx, args) {
      wbRequireOwner(ctx);
      const cfg = await wbAlertConfig(ctx);
      const secret = await wbChannelSecret(ctx, args.channel);
      if (!wbChannelConfigured(cfg, args.channel, Boolean(secret))) {
        return {
          ok: false,
          channel: args.channel,
          label: WB_CHANNEL_LABELS[args.channel],
          detail: `${WB_CHANNEL_LABELS[args.channel]}通道配置不完整，先补齐必填字段与密钥并保存，再发送测试。`,
        };
      }
      const [dispatch] = await dispatchWbAlerts(ctx, [], "test", args.channel);
      ctx.invalidateQueries();
      return {
        ok: dispatch?.status === "sent",
        channel: args.channel,
        label: WB_CHANNEL_LABELS[args.channel],
        detail: dispatch?.detail ?? "测试发送无结果",
      };
    },
  }),

  getStyleRatioOverview: defineAction({
    description:
      "读取创业板/中证红利比值总览的日线历史（2010-06 起创业板指 399006 与中证红利 000922 对齐收盘、周期高低点盘中极值锚点及锚点日红利收盘）：主源东方财富 push2his 日K，备用新浪财经（创业板指）与中证指数官网（中证红利）；服务端缓存按北京时间日期判过期（跨日开盘后/收盘后自动拉取追加新交易日，过期时等最多 8 秒拿新数据、超时先给缓存后台继续）；当前比值与图表当前点由页面叠加 15 秒实时层。历史拉取失败且无缓存时返回空 points 与 error，不编造。",
    request: z.object({}),
    response: z.object({
      points: z.array(z.object({ d: z.string(), c: z.number(), v: z.number() })),
      anchors: z.array(
        z.object({
          date: z.string(),
          kind: z.enum(["high", "low"]),
          extreme: z.number(),
          chinextClose: z.number(),
          dividendClose: z.number(),
        }),
      ),
      source: z.string(),
      fetchedAt: z.string(),
      error: z.string(),
    }),
    async handler(ctx) {
      const { history, error } = await loadStyleRatioHistory(ctx);
      if (!history) {
        return { points: [], anchors: [], source: "", fetchedAt: "", error };
      }
      return {
        points: history.points,
        anchors: history.anchors,
        source: history.source,
        fetchedAt: history.fetchedAt,
        error: "",
      };
    },
  }),
};

