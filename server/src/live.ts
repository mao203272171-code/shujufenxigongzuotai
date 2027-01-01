// 盘中实时层 (2026-12-23, owner: 数据能实时更新的最好都实时更新）.
//
// Tiered refresh on top of the hourly full refresh:
// - Live layer (this file): intraday quotes for every PRICE_SERIES
//   instrument, the 交易工作台 pool, core indices, CN/US bond yields,
//   gold/FX (via their series symbols) and CNN Fear & Greed. Sources
//   probe-verified from this egress 2026-12-23:
//   · 东方财富 push2 ulist (82/48/61/91/7.push2 hosts; bare
//     push2.eastmoney.com 502s from here) — true real-time for
//     A股/港股/US ETFs, SPX/NDX/HSI indices and 171.* bond yields
//     (CN2Y/CN10Y/CN30Y/US2Y/US10Y/US30Y), one batched call.
//   · Yahoo v7 quote batch (crumb handshake, 100 symbols/call) —
//     real-time US, ~15min-delayed CN/HK/VIX prints; fills every
//     series EM does not carry (VIX/VXN, futures, FX, sectors…).
//   · 新浪财经 hq.sinajs.cn hf_ 国际期货 (2026-12-24): Yahoo's
//     CME prints (GC=F/SI=F/CL=F) lag ~10min by exchange delay —
//     measured 15:56 CST fetch carrying a 15:46 print while Sina
//     hf_GC printed 15:57:30 real-time. Sina wins those three
//     series + matching pool rows when its print is fresher.
//   · CNN dataviz graphdata — intraday Fear & Greed score+timestamp.
//   EM wins where both answer (its CN/HK prints are not delayed).
// - Cadence: the open page polls getLive every 15s; the server
//   coalesces (one in-flight fetch, 12s TTL while any market is
//   open, 10min when all are closed) so polling can never hammer a
//   source. CNN is additionally throttled to one fetch per minute
//   (its own publishing rhythm). A 2-minute cron calls refreshLive
//   for the same fetch
//   plus threshold-alert dispatch (and the post-close dividend
//   catch-up), so alerts fire near-real-time
//   even with the page closed. Off-hours the fetch is skipped
//   unless the stored quotes are >25min old (降频，不空转）.
// - Cloud map: constituent price/d1 are overwritten from the same
//   quote channels at most every 4 minutes while that market is
//   open (US via Yahoo batch, CN via EM ulist); w1/m1/… stay
//   close-based from the hourly cloud stages — only the 当日涨跌
//   colour moves intraday, and the page labels it as such.
// - Failure: per-leg exponential backoff (2min → 15min cap), last
//   stored values keep rendering with their source quote time.
//   Nothing here writes series_points: history/percentiles/RSI stay
//   on daily closes; live prices are a separate, labelled field.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, desc, eq, inArray, like, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { PRICE_SERIES, US_ZH_NAMES, bjDateTimeText, clearYahooAuth, dateInTz, yahooAuth } from "./actions";
import {
  EM_OK_CLASSIFY,
  WB_ALIASES,
  WB_COMMON,
  dispatchWbAlerts,
  emRowToSymbol,
  maybeRefreshDividendAfterClose,
  emSuggest,
  wbAlerts,
  wbTemps,
  wbThresholds,
} from "./workbench";

// ---------------------------------------------------------------------------
// Market hours
// ---------------------------------------------------------------------------

export type MarketOpen = { cn: boolean; hk: boolean; us: boolean; futures: boolean };

function tzParts(now: Date, tz: string): { dow: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number(get("hour")) % 24;
  return { dow: dowMap[get("weekday")] ?? 0, minutes: hour * 60 + Number(get("minute")) };
}

export function marketsOpen(now = new Date()): MarketOpen {
  const cn = tzParts(now, "Asia/Shanghai");
  const hk = tzParts(now, "Asia/Hong_Kong");
  const us = tzParts(now, "America/New_York");
  const weekday = (d: number) => d >= 1 && d <= 5;
  const inWin = (m: number, a: number, b: number) => m >= a && m < b;
  return {
    cn: weekday(cn.dow) && (inWin(cn.minutes, 570, 690) || inWin(cn.minutes, 780, 900)),
    hk: weekday(hk.dow) && (inWin(hk.minutes, 570, 720) || inWin(hk.minutes, 780, 960)),
    us: weekday(us.dow) && inWin(us.minutes, 570, 960),
    // COMEX/ICE/FX run nearly around the clock on weekdays (daily
    // 17:00–18:00 ET maintenance); Sunday evening ET reopens.
    // Domestic futures: day 09:00–15:00 + night 21:00–02:30
    // (Mon–Thu evenings into Tue–Fri early mornings; no Fri night).
    futures:
      (weekday(us.dow) && !inWin(us.minutes, 1020, 1080)) ||
      (us.dow === 0 && us.minutes >= 1080) ||
      (weekday(cn.dow) && inWin(cn.minutes, 540, 900)) ||
      (cn.dow >= 1 && cn.dow <= 4 && cn.minutes >= 1260) ||
      (cn.dow >= 2 && cn.dow <= 5 && cn.minutes < 150),
  };
}

const anyOpen = (m: MarketOpen) => m.cn || m.hk || m.us || m.futures;

// ---------------------------------------------------------------------------
// Quote fetch legs
// ---------------------------------------------------------------------------

type LiveQuote = {
  key: string;
  symbol: string;
  name: string;
  price: number;
  changePct: number | null;
  prevClose: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  quoteTime: string; // ISO
  marketState: string;
  source: string;
};

const EM_HOSTS = [
  "82.push2.eastmoney.com",
  "48.push2.eastmoney.com",
  "61.push2.eastmoney.com",
  "91.push2.eastmoney.com",
  "7.push2.eastmoney.com",
];
// push2delay serves ~15-minute-delayed prints whose f124 stamp
// still reads as "now", so a delayed print would masquerade as
// real-time (2026-12-30 full self-test). It is a last resort
// only: tried after every real-time host has failed, never in
// the random rotation.
const EM_DELAY_HOST = "push2delay.eastmoney.com";
const EM_UT = "fa5fd1943c7b386f172d6893dbfba10b";
const EM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Referer: "https://quote.eastmoney.com/",
};

type EmRow = { f2?: unknown; f3?: unknown; f12?: unknown; f13?: unknown; f14?: unknown; f15?: unknown; f16?: unknown; f18?: unknown; f124?: unknown };

/** One EM ulist call for many secids; rotates hosts on failure.
 *  Returns rows keyed by "market.code". */
async function fetchEmUlist(secids: string[], timeoutMs = 10000, attempts = 3): Promise<Map<string, EmRow>> {
  const out = new Map<string, EmRow>();
  if (secids.length === 0) return out;
  let lastErr: Error | null = null;
  const start = Math.floor(Math.random() * EM_HOSTS.length);
  // Real-time hosts in rotation first; the delayed host only as
  // the final attempt when every real-time host failed.
  const hostOrder = [
    ...Array.from({ length: attempts }, (_, i) => EM_HOSTS[(start + i) % EM_HOSTS.length] as string),
    EM_DELAY_HOST,
  ];
  for (const host of hostOrder) {
    try {
      // Chunk to keep URLs sane (ulist accepts a few hundred secids).
      for (let i = 0; i < secids.length; i += 120) {
        const chunk = secids.slice(i, i + 120);
        const url = `https://${host}/api/qt/ulist.np/get?ut=${EM_UT}&fltt=2&invt=2&fields=f2,f3,f12,f13,f14,f15,f16,f18,f124&secids=${chunk.join(",")}`;
        const res = await fetch(url, { headers: EM_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`东财 push2 HTTP ${res.status}`);
        const j = (await res.json()) as { data?: { diff?: EmRow[] } };
        for (const row of j.data?.diff ?? []) {
          if (row.f13 != null && row.f12 != null) {
            // EM echoes futures codes lowercase (113.aum) while the
            // request secid is uppercase (113.AUM) — store both.
            out.set(`${row.f13}.${row.f12}`, row);
            out.set(`${row.f13}.${String(row.f12).toUpperCase()}`, row);
          }
        }
      }
      return out;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      out.clear();
    }
  }
  throw lastErr ?? new Error("东财 push2 拉取失败");
}

function emNum(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Yahoo symbol → EM secid for CN/HK listings (null = not EM-mappable). */
function emSecidForYahooSymbol(symbol: string): string | null {
  const ss = /^(\d{6})\.SS$/.exec(symbol);
  if (ss) return `1.${ss[1]}`;
  const sz = /^(\d{6})\.SZ$/.exec(symbol);
  if (sz) return `0.${sz[1]}`;
  const hk = /^(\d{1,5})\.HK$/.exec(symbol);
  if (hk) return `116.${(hk[1] as string).padStart(5, "0")}`;
  return null;
}

/** Fixed EM targets: core indices + bond yields EM carries intraday.
 *  US indices are deliberately NOT here (2026-12-30 full
 *  self-test): EM's 100.NDX is not the Nasdaq-100 (it printed
 *  24,946.78 while Yahoo ^NDX printed 27,793 in the same
 *  minute), and the generic EM-overrides-Yahoo merge made the
 *  ticker flap between two different indices depending on
 *  which leg answered that round. EM US-index prints are
 *  delayed anyway; Yahoo's are real-time. HSI stays: EM's HK
 *  print is real-time and matched Yahoo's close exactly. */
const EM_FIXED: { key: string; secid: string; name: string }[] = [
  { key: "hsi", secid: "100.HSI", name: "恒生指数" },
  { key: "csi300idx", secid: "1.000300", name: "沪深 300 指数" },
  { key: "chinextidx", secid: "0.399006", name: "创业板指" },
  // 中证红利 (2026-12-29): denominator of the 市场温度
  // 创业板/中证红利 style-rotation ratio card. ulist f2 is the
  // index level itself (probe 2026-12-29 14:40 CST: 399006
  // 2193.94 / 000922 5601.22 = 0.39).
  { key: "csidividendidx", secid: "1.000922", name: "中证红利" },
  { key: "cn2y", secid: "171.CN2Y", name: "中国 2 年期国债收益率" },
  { key: "cn10y", secid: "171.CN10Y", name: "中国 10 年期国债收益率" },
  { key: "cn30y", secid: "171.CN30Y", name: "中国 30 年期国债收益率" },
  { key: "us2y", secid: "171.US2Y", name: "美国 2 年期国债收益率" },
  { key: "us10y", secid: "171.US10Y", name: "美国 10 年期国债收益率" },
  { key: "us30y", secid: "171.US30Y", name: "美国 30 年期国债收益率" },
];

type YahooQuoteRow = {
  symbol?: string;
  regularMarketPrice?: number;
  regularMarketChangePercent?: number;
  regularMarketPreviousClose?: number;
  regularMarketDayHigh?: number;
  regularMarketDayLow?: number;
  regularMarketTime?: number;
  marketState?: string;
  shortName?: string;
};

/** Yahoo quote batch (100/call behind the shared crumb handshake). */
async function fetchYahooQuotes(symbols: string[], timeoutMs = 6000, authTimeoutMs = 6000): Promise<Map<string, YahooQuoteRow>> {
  const out = new Map<string, YahooQuoteRow>();
  if (symbols.length === 0) return out;
  const { cookie, crumb } = await yahooAuth(authTimeoutMs);
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += 100) batches.push(symbols.slice(i, i + 100));
  await Promise.all(batches.map(async (batch) => {
    const url = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${batch.map(encodeURIComponent).join(",")}&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) clearYahooAuth();
      throw new Error(`Yahoo quote HTTP ${res.status}`);
    }
    const j = (await res.json()) as { quoteResponse?: { result?: YahooQuoteRow[] } };
    for (const q of j.quoteResponse?.result ?? []) {
      if (q.symbol) out.set(q.symbol, q);
    }
  }));
  return out;
}

async function fetchCnnLive(fast = false): Promise<LiveQuote | null> {
  const res = await fetch("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      Referer: "https://edition.cnn.com/markets/fear-and-greed",
    },
    signal: AbortSignal.timeout(fast ? 4000 : 8000),
  });
  if (!res.ok) throw new Error(`CNN HTTP ${res.status}`);
  const j = (await res.json()) as {
    fear_and_greed?: { score?: number; timestamp?: string; previous_close?: number };
  };
  const fg = j.fear_and_greed;
  if (!fg || typeof fg.score !== "number" || !Number.isFinite(fg.score)) {
    throw new Error("CNN 恐惧贪婪结构变化");
  }
  return {
    key: "cnn",
    symbol: "CNN F&G",
    name: "CNN 恐惧贪婪指数",
    price: Math.round(fg.score * 100) / 100,
    changePct: null,
    prevClose: typeof fg.previous_close === "number" ? fg.previous_close : null,
    dayHigh: null,
    dayLow: null,
    quoteTime: fg.timestamp ? new Date(fg.timestamp).toISOString() : new Date().toISOString(),
    marketState: "",
    source: "CNN Business",
  };
}

/** 新浪 hf_ 国际期货实时价 (GC/SI/CL): Yahoo's CME quote prints
 *  lag ~10min (exchange delay), Sina's are real-time (probe
 *  2026-12-24 15:57 CST: hf_GC 3672.05 @15:57:30 vs Yahoo
 *  3670.8 @15:46). Field layout (comma list, Beijing clock):
 *  [0]现价 [4]最高 [5]最低 [6]时间 HH:MM:SS [7]昨结算/昨收
 *  [12]日期 YYYY-MM-DD [13]名称（GBK, ignored — names come from
 *  our own targets, so a UTF-8 decode mangling [13] is harmless).
 *  Returns quotes keyed by Yahoo symbol (GC=F …). */
const SINA_HF: Record<string, string> = { "GC=F": "hf_GC", "SI=F": "hf_SI", "CL=F": "hf_CL" };

async function fetchSinaHf(
  timeoutMs = 6000,
): Promise<{ hf: Map<string, Omit<LiveQuote, "key" | "name">>; vix: LiveQuote | null }> {
  const out = new Map<string, Omit<LiveQuote, "key" | "name">>();
  // znb_VIX rides the same call (2026-12-30, owner: 美股开盘页面
  // 没数据）: Yahoo's ^VIX print lags ~15min (probe 23:15 CST:
  // Yahoo 15.50 @23:01 vs Sina znb_VIX 15.38 @23:15:46), so the
  // VIX card looked frozen a quarter-hour behind VOO/QQQM.
  // Sina's VIX print is real-time; it merges fresher-wins over
  // Yahoo below. VXN has no Sina print (znb_VXN empty, EM carries
  // no 100.VXN) and stays on Yahoo's delayed print, labelled by
  // its own quote time.
  const codes = [...Object.values(SINA_HF), "znb_VIX"].join(",");
  const res = await fetch(`https://hq.sinajs.cn/list=${codes}`, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      Referer: "https://finance.sina.com.cn/",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`新浪 hf HTTP ${res.status}`);
  const text = await res.text();
  for (const [symbol, code] of Object.entries(SINA_HF)) {
    const m = new RegExp(`hq_str_${code}="([^"]*)"`).exec(text);
    if (!m) continue;
    const f = (m[1] as string).split(",");
    const price = Number(f[0]);
    const prevClose = Number(f[7]);
    const date = f[12] ?? "";
    const time = f[6] ?? "";
    if (!Number.isFinite(price) || price <= 0) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) continue;
    const quoteMs = Date.parse(`${date}T${time}+08:00`);
    if (!Number.isFinite(quoteMs)) continue;
    const dayHigh = Number(f[4]);
    const dayLow = Number(f[5]);
    const ageMs = Date.now() - quoteMs;
    out.set(symbol, {
      symbol,
      price,
      changePct:
        Number.isFinite(prevClose) && prevClose > 0
          ? Math.round((price / prevClose - 1) * 10000) / 100
          : null,
      prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
      dayHigh: Number.isFinite(dayHigh) && dayHigh > 0 ? dayHigh : null,
      dayLow: Number.isFinite(dayLow) && dayLow > 0 ? dayLow : null,
      quoteTime: new Date(quoteMs).toISOString(),
      // A print seconds old is itself proof the session is live
      // (COMEX runs past our futures-hours table's edges).
      marketState: ageMs > -5 * 60_000 && ageMs < 10 * 60_000 ? "REGULAR" : "",
      source: "新浪财经国际期货",
    });
  }
  // znb_VIX field layout (probe 2026-12-30 23:15 CST):
  // [0]名称 [1]现价 [2]涨跌 [3]涨跌% [6]日期 [7]时间（北京）
  // [10]最高 [11]最低. 昨收 = 现价 − 涨跌.
  let vix: LiveQuote | null = null;
  const vm = /hq_str_znb_VIX="([^"]*)"/.exec(text);
  if (vm) {
    const f = (vm[1] as string).split(",");
    const price = Number(f[1]);
    const change = Number(f[2]);
    const changePct = Number(f[3]);
    const date = f[6] ?? "";
    const time = f[7] ?? "";
    const dayHigh = Number(f[10]);
    const dayLow = Number(f[11]);
    if (
      Number.isFinite(price) &&
      price > 0 &&
      /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      /^\d{2}:\d{2}:\d{2}$/.test(time)
    ) {
      const quoteMs = Date.parse(`${date}T${time}+08:00`);
      if (Number.isFinite(quoteMs)) {
        const ageMs = Date.now() - quoteMs;
        vix = {
          key: "vix",
          symbol: "^VIX",
          name: "VIX 恐慌指数",
          price,
          changePct: Number.isFinite(changePct) ? changePct : null,
          prevClose:
            Number.isFinite(change) && price - change > 0
              ? Math.round((price - change) * 100) / 100
              : null,
          dayHigh: Number.isFinite(dayHigh) && dayHigh > 0 ? dayHigh : null,
          dayLow: Number.isFinite(dayLow) && dayLow > 0 ? dayLow : null,
          quoteTime: new Date(quoteMs).toISOString(),
          marketState: ageMs > -5 * 60_000 && ageMs < 10 * 60_000 ? "REGULAR" : "",
          source: "新浪财经",
        };
      }
    }
  }
  if (out.size === 0 && !vix) throw new Error("新浪 hf 无有效报价");
  return { hf: out, vix };
}

// ---------------------------------------------------------------------------
// 创业板/中证红利比值两腿整对口径 (2026-12-30, owner: 比值好像有
// 问题、数据源口径一致吗）. Probe that morning: EM 创业板指 real-time
// while the 中证红利 leg 502'd, and the Yahoo backup pair was still
// on yesterday's close — merging per-leg (the old behaviour) could
// divide a live print by a stale one. The two index legs are now
// atomic: a pair is accepted only when BOTH legs come from the same
// source, carry the same Beijing print date, and sit in the same
// freshness class (both <20min old, or both older — e.g. both
// yesterday's close). Preference: EM ulist pair → EM pair retry
// (host rotation, then EM 1-minute-kline latest bar for both legs)
// → Yahoo pair (delayed, labelled 备用源 on the card) → keep the
// previously stored pair untouched. One leg is never written
// without the other, so a stored pair can never drift mixed across
// rounds. Sina cannot be the backup pair: hq sh000922 returns zeros
// (probe 2026-12-30 09:34, sz399006 live but 中证红利 absent), and
// Tencent qt.gtimg.cn returned nothing from this egress.
// ---------------------------------------------------------------------------

const RATIO_PAIR_KEYS = ["chinextidx", "csidividendidx"] as const;
const RATIO_PAIR_TARGETS = [
  { key: "chinextidx", secid: "0.399006", name: "创业板指" },
  { key: "csidividendidx", secid: "1.000922", name: "中证红利" },
] as const;

function ratioPairConsistent(a: LiveQuote | undefined, b: LiveQuote | undefined): boolean {
  if (!a || !b || a.price <= 0 || b.price <= 0) return false;
  const ta = Date.parse(a.quoteTime);
  const tb = Date.parse(b.quoteTime);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return false;
  // Same Beijing print date: a live print never divides by 昨收.
  if (dateInTz(ta / 1000, "Asia/Shanghai") !== dateInTz(tb / 1000, "Asia/Shanghai")) return false;
  // Same freshness class: one leg intraday-fresh and the other
  // frozen is exactly the mixed-caliber case, even on one date.
  const now = Date.now();
  const fresh = (t: number) => now - t < 20 * 60_000 && now - t > -5 * 60_000;
  return fresh(ta) === fresh(tb);
}

function emRowQuote(
  secid: string,
  target: { key: string; name: string },
  row: EmRow | undefined,
): LiveQuote | null {
  if (!row) return null;
  const price = emNum(row.f2);
  if (price == null || price <= 0) return null;
  const ts = emNum(row.f124);
  return {
    key: target.key,
    symbol: secid,
    name: target.name,
    price,
    changePct: emNum(row.f3),
    prevClose: emNum(row.f18),
    dayHigh: (() => { const v = emNum(row.f15); return v != null && v > 0 ? v : null; })(),
    dayLow: (() => { const v = emNum(row.f16); return v != null && v > 0 ? v : null; })(),
    quoteTime: ts ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
    marketState: "",
    source: "东方财富 push2",
  };
}

/** EM 1-minute kline latest bar for both ratio legs (same source,
 *  bar-minute timestamps). Probe 2026-12-30 09:35: push2 hosts
 *  answer klt=1 for 1.000922 (09:36 bar close 5607.73, matching
 *  ulist); push2his hosts reset from this egress. Pre-open the
 *  latest bars are the previous session's last minutes — still a
 *  same-date pair, labelled by its own print time. */
async function fetchEmMinutePair(): Promise<[LiveQuote, LiveQuote] | null> {
  const hosts = ["82.push2.eastmoney.com", "61.push2.eastmoney.com", "91.push2.eastmoney.com", "7.push2.eastmoney.com"];
  const oneLeg = async (host: string, t: (typeof RATIO_PAIR_TARGETS)[number]): Promise<LiveQuote | null> => {
    const url = `https://${host}/api/qt/stock/kline/get?secid=${t.secid}&ut=${EM_UT}&fields1=f1&fields2=f51,f52,f53,f54,f55&klt=1&fqt=0&beg=0&end=20500101`;
    const res = await fetch(url, { headers: EM_HEADERS, signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`东财1分钟K HTTP ${res.status}`);
    const j = (await res.json()) as { data?: { klines?: string[] } };
    const last = j.data?.klines?.[j.data.klines.length - 1];
    if (!last) return null;
    const p = last.split(",");
    const close = Number(p[2]);
    const stamp = p[0] ?? "";
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp) || !Number.isFinite(close) || close <= 0) return null;
    return {
      key: t.key,
      symbol: t.secid,
      name: t.name,
      price: close,
      changePct: null,
      prevClose: null,
      dayHigh: null,
      dayLow: null,
      quoteTime: new Date(`${stamp.replace(" ", "T")}:00+08:00`).toISOString(),
      marketState: "",
      source: "东方财富1分钟K",
    };
  };
  for (const host of hosts) {
    try {
      const [a, b] = await Promise.all(RATIO_PAIR_TARGETS.map((t) => oneLeg(host, t)));
      if (a && b && ratioPairConsistent(a, b)) return [a, b];
    } catch {
      // Next host.
    }
  }
  return null;
}

/** Dedicated EM pair retry when the main ulist batch answered but
 *  the ratio pair came back incomplete/inconsistent (one row
 *  missing or frozen): re-ask for just the two secids across hosts,
 *  then fall to the 1-minute-kline pair. Never runs while the EM
 *  leg is in backoff — the Yahoo pair covers that window. */
async function fetchEmRatioPairRetry(fast: boolean): Promise<[LiveQuote, LiveQuote] | null> {
  try {
    const rows = await fetchEmUlist(
      RATIO_PAIR_TARGETS.map((t) => t.secid),
      3500,
      fast ? 2 : 4,
    );
    const [a, b] = RATIO_PAIR_TARGETS.map((t) => emRowQuote(t.secid, t, rows.get(t.secid)));
    if (a && b && ratioPairConsistent(a, b)) return [a, b];
  } catch {
    // Fall through to the minute-kline pair.
  }
  return fetchEmMinutePair();
}

// ---------------------------------------------------------------------------
// Refresh core (coalesced, TTL'd, backoff per leg)
// ---------------------------------------------------------------------------

type LegState = { backoffUntil: number; fails: number; lastError: string };
const legState: Record<"em" | "yahoo" | "cnn" | "sina", LegState> = {
  em: { backoffUntil: 0, fails: 0, lastError: "" },
  yahoo: { backoffUntil: 0, fails: 0, lastError: "" },
  cnn: { backoffUntil: 0, fails: 0, lastError: "" },
  sina: { backoffUntil: 0, fails: 0, lastError: "" },
};
let inFlight: Promise<LiveRefreshResult> | null = null;
let lastFetchAt = 0;
let lastCsiDivFillAt = 0;
let lastCnnAt = 0;
let lastCloudAt = 0;
let lastNote = "";

export type LiveRefreshResult = {
  fetched: number;
  skipped: boolean;
  note: string;
  errors: string[];
  cloudUpdated: number;
  alertsSent: string[];
};

function legOk(leg: keyof typeof legState): boolean {
  return Date.now() >= legState[leg].backoffUntil;
}
function legFail(leg: keyof typeof legState, e: unknown): string {
  const st = legState[leg];
  st.fails += 1;
  st.lastError = e instanceof Error ? e.message : String(e);
  // 2min → 4 → 8 → 15min cap: a struggling source gets left alone.
  st.backoffUntil = Date.now() + Math.min(15 * 60_000, 2 * 60_000 * 2 ** (st.fails - 1));
  return st.lastError;
}
function legSuccess(leg: keyof typeof legState): void {
  legState[leg].fails = 0;
  legState[leg].backoffUntil = 0;
  legState[leg].lastError = "";
}

/** Cloud constituent 当日涨跌/现价 from the live channels, at most
 *  every 4 minutes and only for markets currently open. */
async function refreshCloudLive(ctx: Ctx, open: MarketOpen): Promise<number> {
  if (Date.now() - lastCloudAt < 4 * 60_000) return 0;
  if (!open.us && !open.cn) return 0;
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.cloudStocks);
  if (rows.length === 0) return 0;
  const updates: BatchItem<"sqlite">[] = [];
  const nowIso = new Date().toISOString();
  void nowIso;
  if (open.us && legOk("yahoo")) {
    const usRows = rows.filter((r) => r.market !== "cn");
    const symbols = [...new Set(usRows.map((r) => r.code))];
    try {
      const quotes = await fetchYahooQuotes(symbols, 6000);
      legSuccess("yahoo");
      for (const r of usRows) {
        const q = quotes.get(r.code);
        if (!q || typeof q.regularMarketPrice !== "number" || !q.regularMarketTime) continue;
        const qDate = dateInTz(q.regularMarketTime, "America/New_York");
        if (qDate < r.date) continue;
        updates.push(
          db
            .update(schema.cloudStocks)
            .set({
              price: q.regularMarketPrice,
              d1: typeof q.regularMarketChangePercent === "number" ? Math.round(q.regularMarketChangePercent * 100) / 100 : r.d1,
              date: qDate,
            })
            .where(and(eq(schema.cloudStocks.market, r.market), eq(schema.cloudStocks.code, r.code))),
        );
      }
    } catch (e) {
      legFail("yahoo", e);
    }
  }
  if (open.cn && legOk("em")) {
    const cnRows = rows.filter((r) => r.market === "cn");
    const secidOf = (code: string) => `${/^[69]/.test(code) ? "1" : "0"}.${code}`;
    try {
      const em = await fetchEmUlist(cnRows.map((r) => secidOf(r.code)), 6000, 2);
      legSuccess("em");
      for (const r of cnRows) {
        const row = em.get(secidOf(r.code));
        const price = row ? emNum(row.f2) : null;
        const ts = row ? emNum(row.f124) : null;
        if (price == null || ts == null) continue;
        const qDate = dateInTz(ts, "Asia/Shanghai");
        if (qDate < r.date) continue;
        const chg = emNum(row?.f3);
        updates.push(
          db
            .update(schema.cloudStocks)
            .set({ price, d1: chg != null ? Math.round(chg * 100) / 100 : r.d1, date: qDate })
            .where(and(eq(schema.cloudStocks.market, r.market), eq(schema.cloudStocks.code, r.code))),
        );
      }
    } catch (e) {
      legFail("em", e);
    }
  }
  if (updates.length > 0) {
    for (let i = 0; i < updates.length; i += 200) {
      const chunk = updates.slice(i, i + 200);
      const [first, ...rest] = chunk;
      if (first) await db.batch([first, ...rest]);
    }
    lastCloudAt = Date.now();
  }
  return updates.length;
}

async function doRefreshLive(ctx: Ctx, force: boolean, withCloud = true, fast = false): Promise<LiveRefreshResult> {
  const open = marketsOpen();
  const errors: string[] = [];
  // Off-hours降频： with every market closed the last prints cannot
  // move, so don't touch the sources unless quotes are >25min old
  // (or the caller forces, e.g. first fill / manual test).
  if (!force && !anyOpen(open) && Date.now() - lastFetchAt < 25 * 60_000 && lastFetchAt > 0) {
    lastNote = "非交易时段，实时层降频（保留最近价，25 分钟内不重复抓取）";
    return { fetched: 0, skipped: true, note: lastNote, errors, cloudUpdated: 0, alertsSent: [] };
  }
  const db = ctx.db<typeof schema>();
  const pool = await db.select().from(schema.workbenchPool);
  const quotes = new Map<string, LiveQuote>();

  // --- Yahoo leg: every price series + pool symbols + ^TNX fallback.
  const yahooTargets = new Map<string, { key: string; name: string }>();
  for (const cfg of PRICE_SERIES) yahooTargets.set(cfg.symbol, { key: cfg.key, name: cfg.name });
  yahooTargets.set("^TNX", { key: "us10y", name: "美国 10 年期国债收益率" });
  // 伯克希尔B (2026-12-30, owner: 美股开盘页面没数据）: the index-
  // temperature card was daily-close only, so BRK.B never moved
  // intraday. Yahoo's BRK-B print is real-time (probe 23:16 CST,
  // print seconds old); the card overlays it silently (PE =
  // 盘中价 ÷ TTM EPS) while the daily snapshot stays the base.
  yahooTargets.set("BRK-B", { key: "brkb", name: "伯克希尔B" });
  // 创业板/中证红利比值两腿的 Yahoo 备用 (2026-12-30): EM push2
  // is the real-time leg and overrides these on merge, but when
  // the EM leg is in backoff (observed ECONNRESET pre-open) the
  // ratio would otherwise freeze at yesterday's print into the
  // session. Yahoo carries both indices (399006.SZ / 000922.SS,
  // probe 2026-12-30: 2199.484 / 5597.653, identical to EM's
  // close); its CN prints lag ~15min. Since the 2026-12-30
  // pair-atomic merge these two only ever serve as a whole pair
  // behind EM (never one leg beside a live EM print), and the
  // card/overview label the backup source + both leg times.
  yahooTargets.set("399006.SZ", { key: "chinextidx", name: "创业板指" });
  yahooTargets.set("000922.SS", { key: "csidividendidx", name: "中证红利" });
  for (const p of pool) {
    // Domestic futures (EMF:<secid>) have no Yahoo symbol; EM leg only.
    if (p.symbol.startsWith("EMF:")) continue;
    if (!yahooTargets.has(p.symbol)) yahooTargets.set(p.symbol, { key: `wb:${p.symbol}`, name: p.name });
  }
  const yahooLeg = async (): Promise<Map<string, LiveQuote>> => {
    const local = new Map<string, LiveQuote>();
    if (!legOk("yahoo")) {
      errors.push(`Yahoo 退避中（${legState.yahoo.lastError}）`);
      return local;
    }
    try {
      const rows = await fetchYahooQuotes([...yahooTargets.keys()], fast ? 4000 : 6000, fast ? 2500 : 6000);
      legSuccess("yahoo");
      for (const [symbol, target] of yahooTargets) {
        const q = rows.get(symbol);
        if (!q || typeof q.regularMarketPrice !== "number" || !Number.isFinite(q.regularMarketPrice)) continue;
        local.set(target.key, {
          key: target.key,
          symbol,
          name: target.name,
          price: q.regularMarketPrice,
          changePct:
            typeof q.regularMarketChangePercent === "number"
              ? Math.round(q.regularMarketChangePercent * 100) / 100
              : null,
          prevClose: typeof q.regularMarketPreviousClose === "number" ? q.regularMarketPreviousClose : null,
          // Yahoo prints 0 day high/low for index symbols (^VIX…)
          // outside the session — never store that as an extreme.
          dayHigh:
            typeof q.regularMarketDayHigh === "number" && q.regularMarketDayHigh > 0
              ? q.regularMarketDayHigh
              : null,
          dayLow:
            typeof q.regularMarketDayLow === "number" && q.regularMarketDayLow > 0
              ? q.regularMarketDayLow
              : null,
          quoteTime: q.regularMarketTime
            ? new Date(q.regularMarketTime * 1000).toISOString()
            : new Date().toISOString(),
          marketState: q.marketState ?? "",
          source: "Yahoo Finance",
        });
      }
      // Pool symbols that are also series symbols (VOO/QQQM…) still
      // need their wb: row.
      for (const p of pool) {
        const key = `wb:${p.symbol}`;
        if (local.has(key)) continue;
        const q = rows.get(p.symbol);
        if (!q || typeof q.regularMarketPrice !== "number") continue;
        local.set(key, {
          key,
          symbol: p.symbol,
          name: p.name,
          price: q.regularMarketPrice,
          changePct:
            typeof q.regularMarketChangePercent === "number"
              ? Math.round(q.regularMarketChangePercent * 100) / 100
              : null,
          prevClose: typeof q.regularMarketPreviousClose === "number" ? q.regularMarketPreviousClose : null,
          // Yahoo prints 0 day high/low for index symbols (^VIX…)
          // outside the session — never store that as an extreme.
          dayHigh:
            typeof q.regularMarketDayHigh === "number" && q.regularMarketDayHigh > 0
              ? q.regularMarketDayHigh
              : null,
          dayLow:
            typeof q.regularMarketDayLow === "number" && q.regularMarketDayLow > 0
              ? q.regularMarketDayLow
              : null,
          quoteTime: q.regularMarketTime
            ? new Date(q.regularMarketTime * 1000).toISOString()
            : new Date().toISOString(),
          marketState: q.marketState ?? "",
          source: "Yahoo Finance",
        });
      }
    } catch (e) {
      errors.push(`Yahoo quote: ${legFail("yahoo", e)}（保留上次值）`);
    }
    return local;
  };

  // --- EM leg: fixed indices/yields + CN/HK series + pool (US pool
  // tries 105/106/107, whichever answers).
  const emTargets = new Map<string, { key: string; name: string }>();
  for (const t of EM_FIXED) emTargets.set(t.secid, { key: t.key, name: t.name });
  for (const cfg of PRICE_SERIES) {
    const secid = emSecidForYahooSymbol(cfg.symbol);
    if (secid && !emTargets.has(secid)) emTargets.set(secid, { key: cfg.key, name: cfg.name });
  }
  for (const p of pool) {
    if (p.symbol.startsWith("EMF:")) {
      emTargets.set(p.symbol.slice(4), { key: `wb:${p.symbol}`, name: p.name });
      continue;
    }
    const secid = emSecidForYahooSymbol(p.symbol);
    if (secid) {
      emTargets.set(secid, { key: `wb:${p.symbol}`, name: p.name });
    } else if (/^[A-Z][A-Z0-9.-]*$/.test(p.symbol)) {
      for (const mkt of ["105", "106", "107"]) {
        emTargets.set(`${mkt}.${p.symbol}`, { key: `wb:${p.symbol}`, name: p.name });
      }
    }
  }
  const emLeg = async (): Promise<Map<string, LiveQuote>> => {
    const local = new Map<string, LiveQuote>();
    if (!legOk("em")) {
      errors.push(`东财 push2 退避中（${legState.em.lastError}）`);
      return local;
    }
    try {
      const rows = await fetchEmUlist([...emTargets.keys()], fast ? 4000 : 6000, fast ? 1 : 2);
      legSuccess("em");
      for (const [secid, target] of emTargets) {
        // EM prints are the real-time leg: they override Yahoo for
        // the same key (CN/HK Yahoo prints lag ~15min).
        const q = emRowQuote(secid, target, rows.get(secid));
        if (q) local.set(target.key, q);
      }
    } catch (e) {
      errors.push(`东财 push2: ${legFail("em", e)}（保留上次值）`);
    }
    return local;
  };

  const cnnLeg = async (): Promise<LiveQuote | null> => {
    // CNN publishes on its own rhythm (minutes, not seconds): one
    // fetch per minute is plenty and keeps the source unhammered
    // even though the page now polls every 15s.
    if (Date.now() - lastCnnAt < 60_000) return null;
    if (!legOk("cnn")) {
      errors.push(`CNN 退避中（${legState.cnn.lastError}）`);
      return null;
    }
    try {
      const q = await fetchCnnLive(fast);
      lastCnnAt = Date.now();
      legSuccess("cnn");
      return q;
    } catch (e) {
      errors.push(`CNN 恐惧贪婪: ${legFail("cnn", e)}（保留上次值）`);
      return null;
    }
  };

  // --- Sina hf leg: real-time COMEX/NYMEX prints overriding
  // Yahoo's ~10min-delayed CME quotes for gold/silver/oil series
  // and any matching pool rows.
  const sinaLeg = async (): Promise<Map<string, LiveQuote>> => {
    const local = new Map<string, LiveQuote>();
    if (!legOk("sina")) {
      errors.push(`新浪 hf 退避中（${legState.sina.lastError}）`);
      return local;
    }
    try {
      const { hf: rows, vix } = await fetchSinaHf(fast ? 4000 : 6000);
      legSuccess("sina");
      for (const cfg of PRICE_SERIES) {
        const q = rows.get(cfg.symbol);
        if (q) local.set(cfg.key, { ...q, key: cfg.key, name: cfg.name });
      }
      for (const p of pool) {
        const q = rows.get(p.symbol);
        if (q) local.set(`wb:${p.symbol}`, { ...q, key: `wb:${p.symbol}`, name: p.name });
      }
      // Real-time VIX; the merge below only lets it replace
      // Yahoo's print when it is at least as fresh.
      if (vix) local.set("vix", vix);
    } catch (e) {
      errors.push(`新浪 hf 国际期货: ${legFail("sina", e)}（保留 Yahoo 值）`);
    }
    return local;
  };

  // All legs fetch in parallel; merge order keeps EM's undelayed
  // CN/HK prints winning shared keys deterministically (the old
  // serial Yahoo→EM chain stacked both timeouts). Sina merges
  // last but only where its print is at least as fresh as the
  // quote it would replace (weekend stale prints never clobber).
  const [yahooQuotes, emQuotes, cnnQuote, sinaQuotes] = await Promise.all([
    yahooLeg(),
    emLeg(),
    cnnLeg(),
    sinaLeg(),
  ]);
  for (const [k, v] of yahooQuotes) quotes.set(k, v);
  for (const [k, v] of emQuotes) quotes.set(k, v);

  // 比值两腿整对合并 (2026-12-30): the generic per-key merge above
  // could pair a live EM 创业板指 with a stale Yahoo 中证红利 (or
  // vice versa across rounds via the stored row). Re-decide the
  // pair atomically: EM pair → EM pair retry (only when the main
  // EM batch answered, i.e. not in backoff) → Yahoo pair → keep
  // the stored pair. A candidate never overwrites a consistent
  // stored pair with older prints (EM dying mid-session must not
  // regress the ratio to Yahoo's 昨收 pair); a legacy mixed stored
  // pair is always replaced by any consistent candidate.
  {
    const pairOf = (m: Map<string, LiveQuote>): [LiveQuote, LiveQuote] | null => {
      const a = m.get(RATIO_PAIR_KEYS[0]);
      const b = m.get(RATIO_PAIR_KEYS[1]);
      return a && b && ratioPairConsistent(a, b) ? [a, b] : null;
    };
    let pair = pairOf(emQuotes);
    if (!pair && emQuotes.size > 0) {
      pair = await fetchEmRatioPairRetry(fast);
      if (pair) errors.push(`比值两腿东财整对重试成功（${pair[0].source}，两腿同源同时刻）`);
    }
    if (!pair) {
      pair = pairOf(yahooQuotes);
      if (pair) errors.push("比值两腿整对切备用源 Yahoo Finance（两腿同源，卡面标备用/延迟）");
    }
    const storedRows = await db
      .select()
      .from(schema.liveQuotes)
      .where(inArray(schema.liveQuotes.key, [...RATIO_PAIR_KEYS]));
    const storedA = storedRows.find((r) => r.key === RATIO_PAIR_KEYS[0]);
    const storedB = storedRows.find((r) => r.key === RATIO_PAIR_KEYS[1]);
    const storedConsistent =
      storedA != null &&
      storedB != null &&
      storedA.source.split(" ")[0] === storedB.source.split(" ")[0] &&
      dateInTz(Date.parse(storedA.quoteTime) / 1000, "Asia/Shanghai") ===
        dateInTz(Date.parse(storedB.quoteTime) / 1000, "Asia/Shanghai");
    const olderMs = (a: { quoteTime: string }, b: { quoteTime: string }) =>
      Math.min(Date.parse(a.quoteTime), Date.parse(b.quoteTime));
    if (
      pair &&
      storedConsistent &&
      storedA &&
      storedB &&
      olderMs(pair[0], pair[1]) < olderMs(storedA, storedB)
    ) {
      pair = null;
      errors.push("比值备用对旧于已存同源对，保留已存对（不混算、不回退）");
    }
    if (pair) {
      quotes.set(pair[0].key, pair[0]);
      quotes.set(pair[1].key, pair[1]);
    } else {
      // Keep the stored pair exactly as-is: writing neither leg is
      // what guarantees the ratio never mixes a live print with a
      // stale one.
      quotes.delete(RATIO_PAIR_KEYS[0]);
      quotes.delete(RATIO_PAIR_KEYS[1]);
      if (!storedConsistent) {
        errors.push("比值两腿同源刷新失败且无一致存量对，卡面显示口径不一致等待刷新（不混算）");
      }
    }
  }
  if (cnnQuote) quotes.set(cnnQuote.key, cnnQuote);
  for (const [k, v] of sinaQuotes) {
    const existing = quotes.get(k);
    if (!existing || Date.parse(v.quoteTime) >= Date.parse(existing.quoteTime)) {
      quotes.set(k, v);
    }
  }

  // Monotonic guard (2026-12-30 full self-test): never overwrite
  // a stored quote with an older print. When one leg dies
  // mid-session the surviving leg's lagged print (Yahoo CN/HK
  // ~15min) used to regress keys the dead leg had just printed
  // fresh, so numbers jumped backwards between polls. The
  // ratio pair is exempt — its atomic merge above already
  // decided the pair as a whole.
  if (quotes.size > 0) {
    const existing = await db
      .select({ key: schema.liveQuotes.key, quoteTime: schema.liveQuotes.quoteTime })
      .from(schema.liveQuotes)
      .where(inArray(schema.liveQuotes.key, [...quotes.keys()]));
    for (const row of existing) {
      if ((RATIO_PAIR_KEYS as readonly string[]).includes(row.key)) continue;
      const next = quotes.get(row.key);
      if (next && Date.parse(next.quoteTime) < Date.parse(row.quoteTime) - 60_000) {
        quotes.delete(row.key);
      }
    }
  }
  // Orphan pool rows: symbols removed from the pool left their
  // wb: quote behind forever (518880/VOOB rows from 2026-12-23
  // were still served on every poll a week later, and would
  // resurface as a stale price if the symbol were re-added).
  {
    const poolKeys = new Set(pool.map((p) => `wb:${p.symbol}`));
    const wbRows = await db
      .select({ key: schema.liveQuotes.key })
      .from(schema.liveQuotes)
      .where(like(schema.liveQuotes.key, "wb:%"));
    const orphans = wbRows.map((r) => r.key).filter((k) => !poolKeys.has(k));
    if (orphans.length > 0) {
      await db.delete(schema.liveQuotes).where(inArray(schema.liveQuotes.key, orphans));
    }
  }

  const nowIso = new Date().toISOString();
  if (quotes.size > 0) {
    const stmts: BatchItem<"sqlite">[] = [...quotes.values()].map((q) =>
      db
        .insert(schema.liveQuotes)
        .values({ ...q, updatedAt: nowIso })
        .onConflictDoUpdate({
          target: schema.liveQuotes.key,
          set: {
            symbol: q.symbol,
            name: q.name,
            price: q.price,
            changePct: q.changePct,
            prevClose: q.prevClose,
            dayHigh: q.dayHigh,
            dayLow: q.dayLow,
            quoteTime: q.quoteTime,
            marketState: q.marketState,
            source: q.source,
            updatedAt: nowIso,
          },
        }),
    );
    for (let i = 0; i < stmts.length; i += 200) {
      const chunk = stmts.slice(i, i + 200);
      const [first, ...rest] = chunk;
      if (first) await db.batch([first, ...rest]);
    }
    lastFetchAt = Date.now();
  }

  // Cloud 当日涨跌 (≤ every 4min, open markets only).
  let cloudUpdated = 0;
  try {
    // Cloud constituent writes (800+ rows) only on the 2-minute
    // cron / manual refresh — page-poll-triggered refreshes stay
    // read-light so they never contend with dashboard reads.
    cloudUpdated = withCloud && !fast ? await refreshCloudLive(ctx, open) : 0;
  } catch (e) {
    errors.push(`云图盘中涨跌: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Threshold alerts on the freshest temps (live VIX/VXN/CNN +
  // daily dividend), cooldown-guarded inside dispatch.
  const alertsSent: string[] = [];
  // Fast manual-refresh round skips alert dispatch here (the
  // workbench core stage + 2-min cron both dispatch, cooldown-
  // guarded); it must not hold the core layer.
  if (!fast) try {
    const [temps, thresholds] = await Promise.all([wbTemps(ctx), wbThresholds(ctx)]);
    const alerts = wbAlerts(temps, thresholds);
    if (alerts.length > 0) {
      const dispatches = await dispatchWbAlerts(ctx, alerts, "alert");
      for (const d of dispatches) {
        if (d.status === "sent") alertsSent.push(d.label);
        else if (d.status === "error") errors.push(`阈值提醒${d.label}发送失败：${d.detail}`);
      }
    }
  } catch (e) {
    errors.push(`阈值提醒检查: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 红利温度计收盘后加密： official daily print, checked every
  // live round inside the post-close window until today's value
  // lands (throttled inside the helper). Never in the fast round.
  if (!fast) {
    try {
      const divNote = await maybeRefreshDividendAfterClose(ctx);
      if (divNote) errors.push(divNote);
    } catch (e) {
      errors.push(`红利温度计收盘后检查: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const openLabels = [
    open.cn ? "A股交易中" : "",
    open.hk ? "港股交易中" : "",
    open.us ? "美股交易中" : "",
    !open.cn && !open.hk && !open.us && open.futures ? "期货/汇率交易中" : "",
  ].filter(Boolean);
  lastNote =
    openLabels.length > 0
      ? `${openLabels.join(" · ")} · 盘中实时（页面 15 秒轮询，后台每 2 分钟）`
      : "非交易时段 · 显示最近价（实时层降频）";
  const summary = `实时层：更新 ${quotes.size} 个报价${cloudUpdated > 0 ? `，云图当日涨跌 ${cloudUpdated} 只` : ""}${alertsSent.length > 0 ? `，阈值提醒已发送 ${alertsSent.join("/")}` : ""}（${bjDateTimeText(new Date())} 北京时间）`;
  try {
    await db.insert(schema.refreshLog).values({
      stage: "live",
      status: errors.length === 0 ? "ok" : quotes.size > 0 ? "partial" : "error",
      detail: errors.length > 0 ? `${summary}；${errors.join("；")}` : summary,
    });
    // Live rows land every few minutes; keep only ~2 days of them.
    await db
      .delete(schema.refreshLog)
      .where(
        and(
          eq(schema.refreshLog.stage, "live"),
          lt(schema.refreshLog.finishedAt, new Date(Date.now() - 2 * 24 * 3600_000)),
        ),
      );
  } catch {
    // Log write must never fail the refresh itself.
  }
  // No invalidateQueries broadcast (2026-12-30, owner: 自动更新
  // 要静默、不要刷新网页）: this used to fire on every live round
  // — including the background fetch a page's own 15s getLive poll
  // triggers and the 2-minute cron — refetching every open query
  // and repainting the whole page. The open page already polls
  // getLive every 15s and stabilizeLive keeps unchanged quotes'
  // identity, so only genuinely changed digits re-render; every
  // other module has its own cadence. Silent incremental only.
  return { fetched: quotes.size, skipped: false, note: lastNote, errors, cloudUpdated, alertsSent };
}

/** Coalesced entry: concurrent callers share one fetch. */
export function refreshLiveCoalesced(
  ctx: Ctx,
  force = false,
  withCloud = true,
  fast = false,
): Promise<LiveRefreshResult> {
  if (inFlight) return inFlight;
  inFlight = doRefreshLive(ctx, force, withCloud, fast)
    .catch((e): LiveRefreshResult => ({
      fetched: 0,
      skipped: false,
      note: lastNote,
      errors: [`实时层刷新异常：${e instanceof Error ? e.message : String(e)}（保留上次值）`],
      cloudUpdated: 0,
      alertsSent: [],
    }))
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const liveQuoteZ = z.object({
  key: z.string(),
  symbol: z.string(),
  name: z.string(),
  price: z.number(),
  changePct: z.number().nullable(),
  prevClose: z.number().nullable(),
  dayHigh: z.number().nullable(),
  dayLow: z.number().nullable(),
  quoteTime: z.string(),
  marketState: z.string(),
  source: z.string(),
  updatedAt: z.string(),
});

const liveResponse = z.object({
  quotes: z.array(liveQuoteZ),
  markets: z.object({ cn: z.boolean(), hk: z.boolean(), us: z.boolean(), futures: z.boolean() }),
  fetchedAt: z.string(), // ISO of newest stored quote update ("" = never)
  note: z.string(),
  errors: z.array(z.string()),
});

type LivePayload = z.infer<typeof liveResponse>;

async function readLive(ctx: Ctx): Promise<LivePayload> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.liveQuotes);
  const fetchedAt = rows.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), "");
  return {
    quotes: rows,
    markets: marketsOpen(),
    fetchedAt,
    note: lastNote || "盘中实时层（页面 15 秒轮询，后台每 2 分钟刷新）",
    errors: (["em", "yahoo", "cnn", "sina"] as const)
      .filter((l) => legState[l].lastError && !legOk(l))
      .map((l) => legState[l].lastError),
  };
}

// ---------------------------------------------------------------------------
// Local search index + matcher （联想提速）
// ---------------------------------------------------------------------------

const searchEntryZ = z.object({
  symbol: z.string(),
  displayCode: z.string(),
  name: z.string(),
  market: z.string(),
  type: z.string(),
  alt: z.string(),
  py: z.string(),
  price: z.number().nullable(),
  changePct: z.number().nullable(),
  inPool: z.boolean(),
  source: z.string(), // pool | common | alias | cloud | remote
});

type SearchEntry = z.infer<typeof searchEntryZ> & { rank: number };

function publicEntry(e: SearchEntry): z.infer<typeof searchEntryZ> {
  const { rank: _rank, ...rest } = e;
  return rest;
}

// Pinyin initials via the ICU pinyin collator: a character's initial
// is the last boundary character it sorts at/after. Polyphones take
// their collator reading （行→x, 长→z); the remote suggest covers the
// rest. Non-CJK characters contribute nothing.
const PY_BOUNDS: [string, string][] = [
  ["a", "阿"], ["b", "八"], ["c", "擦"], ["d", "搭"], ["e", "蛾"],
  ["f", "发"], ["g", "噶"], ["h", "哈"], ["j", "击"], ["k", "喀"],
  ["l", "垃"], ["m", "妈"], ["n", "拿"], ["o", "哦"], ["p", "啪"],
  ["q", "期"], ["r", "然"], ["s", "撒"], ["t", "塌"], ["w", "挖"],
  ["x", "昔"], ["y", "压"], ["z", "匝"],
];
const pyCollator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
export function pinyinInitials(name: string): string {
  let out = "";
  for (const ch of name) {
    if (!/[\u4e00-\u9fff]/.test(ch)) continue;
    let initial = "";
    for (const [letter, bound] of PY_BOUNDS) {
      if (pyCollator.compare(ch, bound) >= 0) initial = letter;
    }
    out += initial;
  }
  return out;
}

let searchIndexCache: { at: number; entries: SearchEntry[] } | null = null;
const searchCache = new Map<
  string,
  { at: number; payload: { candidates: z.infer<typeof searchEntryZ>[]; note: string } }
>();
const quoteCache = new Map<string, { at: number; value: { price: number; changePct: number | null } }>();

async function buildSearchIndex(ctx: Ctx): Promise<SearchEntry[]> {
  if (searchIndexCache && Date.now() - searchIndexCache.at < 60_000) {
    return searchIndexCache.entries;
  }
  const db = ctx.db<typeof schema>();
  const [pool, cloud] = await Promise.all([
    db.select().from(schema.workbenchPool),
    db.select().from(schema.cloudStocks),
  ]);
  const bySymbol = new Map<string, SearchEntry>();
  const push = (e: SearchEntry) => {
    const prev = bySymbol.get(e.symbol);
    if (!prev) {
      bySymbol.set(e.symbol, e);
      return;
    }
    // Keep the higher-priority entry, but borrow a price if it has none.
    if (prev.price == null && e.price != null) {
      prev.price = e.price;
      prev.changePct = e.changePct;
    }
    if (!prev.alt && e.alt) prev.alt = e.alt;
  };
  pool.forEach((r, i) =>
    push({
      symbol: r.symbol,
      displayCode: r.displayCode,
      name: r.name,
      market: r.market,
      type: r.name.includes("主力连续") || r.symbol.startsWith("EMF:") || r.symbol.endsWith("=F")
        ? "期货"
        : r.name.includes("ETF")
          ? "ETF"
          : r.market === "指数"
            ? "指数"
            : "股票",
      alt: "",
      py: pinyinInitials(r.name),
      price: null,
      changePct: null,
      inPool: true,
      source: "pool",
      rank: i,
    }),
  );
  WB_COMMON.forEach((c, i) =>
    push({
      symbol: c.symbol,
      displayCode: c.displayCode,
      name: c.name,
      market: c.market,
      type: c.type,
      alt: c.alt,
      py: pinyinInitials(c.name),
      price: null,
      changePct: null,
      inPool: false,
      source: "common",
      rank: 100 + i,
    }),
  );
  Object.entries(WB_ALIASES).forEach(([alias, sym], i) =>
    push({
      symbol: sym.symbol,
      displayCode: sym.displayCode,
      name: sym.name,
      market: sym.market,
      type: sym.market === "指数" ? "指数" : "ETF",
      alt: alias,
      py: pinyinInitials(sym.name),
      price: null,
      changePct: null,
      inPool: false,
      source: "alias",
      rank: 200 + i,
    }),
  );
  const marketOrder: Record<string, number> = { us: 0, ndx: 1, dow: 2, rut: 3, cn: 4 };
  const sortedCloud = [...cloud].sort(
    (a, b) => (marketOrder[a.market] ?? 9) - (marketOrder[b.market] ?? 9) || b.weightPct - a.weightPct,
  );
  sortedCloud.forEach((r, i) => {
    const price = r.price > 0 ? r.price : null;
    if (r.market === "cn") {
      if (!/^\d{6}$/.test(r.code)) return;
      const sh = /^[569]/.test(r.code);
      if (!sh && !/^[03]/.test(r.code)) return; // 北交所等 Yahoo 口径不稳，跳过
      push({
        symbol: `${r.code}.${sh ? "SS" : "SZ"}`,
        displayCode: `${r.code}.${sh ? "SH" : "SZ"}`,
        name: r.name,
        market: "A股",
        type: "股票",
        alt: "",
        py: pinyinInitials(r.name),
        price,
        changePct: r.d1,
        inPool: false,
        source: "cloud",
        rank: 300 + i,
      });
    } else {
      const zh = US_ZH_NAMES[r.code];
      push({
        symbol: r.code.replace(/\./g, "-"),
        displayCode: `${r.code}.US`,
        name: zh ?? r.name,
        market: "美股",
        type: "股票",
        alt: zh ? r.name : "",
        py: zh ? pinyinInitials(zh) : "",
        price,
        changePct: r.d1,
        inPool: false,
        source: "cloud",
        rank: 300 + i,
      });
    }
  });
  const entries = [...bySymbol.values()];
  searchIndexCache = { at: Date.now(), entries };
  return entries;
}

/** Score one entry against the query; 0 = no match. Case-insensitive;
 *  exact code/name ≥95 (lets the server skip the remote leg). */
export function searchScore(e: SearchEntry, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase().replace(/\s+/g, "");
  if (!q) return 0;
  const code = e.displayCode.toLowerCase();
  const bare = code.replace(/\.(sh|sz|hk|us|ss)$/, "");
  const symbol = e.symbol.toLowerCase();
  const name = e.name.toLowerCase().replace(/\s+/g, "");
  const alt = e.alt.toLowerCase();
  if (q === code || q === bare || q === symbol) return 100;
  // 期货主连写法容错: gc00w / gc0w / cl1! / es=f → 裸代码 gc/cl/es.
  if (e.type === "期货" && q.replace(/(0+w|1!|=f)$/, "") === bare) return 96;
  if (q === name) return 98;
  if (alt.split(/\s+/).includes(q)) return 94;
  if (bare.startsWith(q) || code.startsWith(q)) return 90;
  if (name.replace(/主力连续$/, "") === q) return 97;
  if (name.startsWith(q)) return 88;
  if (/^[a-z]+$/.test(q) && e.py) {
    if (e.py === q) return 86;
    if (e.py.startsWith(q)) return 82;
  }
  if (name.includes(q)) return 72;
  if (alt.includes(q)) return 68;
  if (bare.includes(q) || symbol.includes(q)) return 60;
  if (/^[a-z]+$/.test(q) && e.py.includes(q)) return 55;
  return 0;
}

function matchSearchEntries(
  entries: SearchEntry[],
  query: string,
  limit: number,
): { entry: SearchEntry; score: number }[] {
  const scored: { entry: SearchEntry; score: number }[] = [];
  for (const entry of entries) {
    const score = searchScore(entry, query);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.rank - b.entry.rank);
  return scored.slice(0, limit);
}

export const liveActions = {
  getLive: defineAction({
    description:
      "读取盘中实时层报价：全部行情序列现价/涨跌（东财 push2 + Yahoo quote）、交易工作台标的池现价、中美债收益率盘中值、CNN 恐惧贪婪盘中值，含每条的源站报价时间与各市场开市状态。服务端短 TTL 缓存+请求合并，页面 15 秒轮询也不会打爆源站（CNN 源站节奏限 1 分钟一拉）；非交易时段自动降频返回最近价。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({}),
    response: liveResponse,
    async handler(ctx): Promise<LivePayload> {
      const open = marketsOpen();
      const ttl = anyOpen(open) ? 12_000 : 10 * 60_000;
      if (Date.now() - lastFetchAt > ttl) {
        // Cold start (lastFetchAt=0 after a restart): check the DB
        // stamp first so a fresh stored snapshot is not refetched.
        let stale = true;
        if (lastFetchAt === 0) {
          const db = ctx.db<typeof schema>();
          const newest = await db
            .select()
            .from(schema.liveQuotes)
            .orderBy(desc(schema.liveQuotes.updatedAt))
            .limit(1);
          const at = newest[0]?.updatedAt ? Date.parse(newest[0].updatedAt) : 0;
          if (at > 0) {
            lastFetchAt = at;
            stale = Date.now() - at > ttl;
          }
        }
        if (stale) {
          // 首屏性能：有存量报价时立即返回、后台刷新（下一次 15 秒
          // 轮询拿到新值），不让页面等源站抓取；仅冷启动无存量时
          // 才等第一次抓取完成。
          const db2 = ctx.db<typeof schema>();
          const existing = await db2.select({ key: schema.liveQuotes.key }).from(schema.liveQuotes).limit(1);
          if (existing.length === 0) {
            try {
              await refreshLiveCoalesced(ctx, false, false);
            } catch {
              // Serve stored quotes; the error rides the next refresh log.
            }
          } else {
            void refreshLiveCoalesced(ctx, false, false).catch(() => {});
          }
        }
      }
      // 创业板/中证红利比值卡 (2026-12-29): 中证红利 is a new
      // EM_FIXED key, so a DB seeded before it existed has no row
      // and off-hours降频 would leave the card blank for up to
      // ~25min after deploy. One forced background fill (checked
      // at most every 5min) closes that gap; the next 15s poll
      // picks the row up.
      if (Date.now() - lastCsiDivFillAt > 5 * 60_000) {
        lastCsiDivFillAt = Date.now();
        const db3 = ctx.db<typeof schema>();
        const row = await db3
          .select({ key: schema.liveQuotes.key })
          .from(schema.liveQuotes)
          .where(eq(schema.liveQuotes.key, "csidividendidx"))
          .limit(1);
        if (row.length === 0) {
          void refreshLiveCoalesced(ctx, true, false).catch(() => {});
        }
      }
      return readLive(ctx);
    },
  }),

  refreshLive: defineAction({
    description:
      "立即刷新盘中实时层（报价/云图当日涨跌/阈值提醒检查/红利温度计收盘后加密检查）：供每 2 分钟定时任务与手动触发。非交易时段自动降频跳过（force=true 可强制）；源站失败退避并保留上次值。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({ force: z.boolean().optional(), fast: z.boolean().optional() }),
    response: z.object({
      fetched: z.number(),
      skipped: z.boolean(),
      note: z.string(),
      errors: z.array(z.string()),
      cloudUpdated: z.number(),
      alertsSent: z.array(z.string()),
    }),
    async handler(ctx, args) {
      // Cron cadence is 2min; a manual double-tap inside 60s joins
      // the coalesced fetch instead of hitting sources again.
      if (!args.force && Date.now() - lastFetchAt < 60_000 && lastFetchAt > 0 && !inFlight) {
        return {
          fetched: 0,
          skipped: true,
          note: "60 秒内已刷新，跳过（防源站限流）",
          errors: [],
          cloudUpdated: 0,
          alertsSent: [],
        };
      }
      return refreshLiveCoalesced(ctx, args.force ?? false, !(args.fast ?? false), args.fast ?? false);
    },
  }),
  // ---------------------------------------------------------------------
  // 联想提速 (2026-12-23, owner: 输入 Voo 长时间停在「正在联动查询」):
  // the old path ran 东财 suggest → 东财现价 → Yahoo现价 strictly in
  // series (15s+10s+15s timeouts stacked). Now:
  //  · a local index (pool + cloud-map constituents ~1134 + common
  //    ETFs/HK leaders + aliases) answers instantly, case-insensitive,
  //    by code / Chinese name / English name / pinyin initials;
  //  · the client renders local hits with zero network, then merges
  //    this action's result (local + remote suggest raced with a 1.8s
  //    cap, skipped entirely on an exact local hit);
  //  · candidate prices come from the index/live layer immediately
  //    and are topped up afterwards by quoteWorkbenchCandidates
  //    (EM + Yahoo in parallel) — never blocking the candidate list.
  // ---------------------------------------------------------------------
  getWorkbenchSearchIndex: defineAction({
    description:
      "交易工作台联想本地索引：标的池+云图成分股（标普500/纳指100/道指/罗素2000/沪深300）+常用ETF与港股龙头+别名，一次下发后前端本地即时联想（代码/中文名/英文名/拼音首字母，大小写不敏感），每条带现价与当日涨跌（云图口径）。",
    request: z.object({}),
    response: z.object({
      entries: z.array(searchEntryZ),
      builtAt: z.string(),
    }),
    async handler(ctx) {
      const entries = await buildSearchIndex(ctx);
      return { entries: entries.map(publicEntry), builtAt: new Date().toISOString() };
    },
  }),

  searchWorkbenchSymbols: defineAction({
    description:
      "交易工作台标的池联动查询（快速版）：先查本地索引（标的池/云图成分/常用ETF龙头，大小写不敏感，代码/中文名/拼音首字母），本地精确命中直接返回；否则并行竞速东方财富搜索（1.8 秒封顶）补充候选。现价取本地索引/实时层，缺失时前端再调 quoteWorkbenchCandidates 补齐，不阻塞候选显示。点选后用 displayCode 调 addWorkbenchSymbol 添加。",
    request: z.object({ query: z.string().trim().min(1).max(40) }),
    response: z.object({
      candidates: z.array(searchEntryZ),
      note: z.string(),
      elapsedMs: z.number(),
    }),
    async handler(ctx, args) {
      const started = Date.now();
      const query = args.query.trim();
      const cacheKey = query.toLowerCase();
      const cached = searchCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 180_000) {
        return { ...cached.payload, elapsedMs: Date.now() - started };
      }
      const db = ctx.db<typeof schema>();
      const pool = await db.select().from(schema.workbenchPool);
      const inPool = new Set(pool.map((r) => r.symbol));
      const entries = await buildSearchIndex(ctx);
      const local = matchSearchEntries(entries, query, 9);
      const exact = local.length > 0 && (local[0] as { score: number }).score >= 95;
      const bySymbol = new Map<string, SearchEntry>();
      for (const m of local) bySymbol.set(m.entry.symbol, m.entry);
      let note = "";
      if (!exact && bySymbol.size < 9) {
        try {
          // Local hits already render instantly in the client;
          // the remote leg only supplements, so when local results
          // exist it gets a short leash (2026-12-31 deep test:
          // 东财 suggest hung to the full 1.8s cap on 红利/BRK,
          // delaying the merge for no added candidates).
          const rows = await emSuggest(query, local.length >= 1 ? 800 : 1800);
          for (const row of rows) {
            if (!EM_OK_CLASSIFY.has(row.Classify ?? "")) continue;
            const sym = emRowToSymbol(row);
            if (!sym || bySymbol.has(sym.symbol)) continue;
            // Drop HK warrants / CBBCs （腾讯法兴七三购A…) — not pool material.
            if (/权证|牛熊|(?:购|沽)[A-Z]$/.test(`${sym.name}${row.SecurityTypeName ?? ""}`)) continue;
            const type =
              (sym.name.includes("ETF") ? "ETF" : row.SecurityTypeName?.trim()) ||
              (row.Classify === "Index"
                ? "指数"
                : row.Classify === "Fund"
                  ? "基金/ETF"
                  : "股票");
            bySymbol.set(sym.symbol, {
              ...sym,
              type,
              alt: "",
              py: pinyinInitials(sym.name),
              price: null,
              changePct: null,
              inPool: false,
              source: "remote",
              rank: 900,
            });
            if (bySymbol.size >= 9) break;
          }
        } catch {
          if (bySymbol.size === 0) {
            note = "远程联想暂时不可用，可直接输入完整代码添加，如 515450.SH / 00700.HK / VOO.US。";
          }
        }
      }
      const cands = [...bySymbol.values()].slice(0, 9);
      // Fill any missing price from the stored live layer (pool
      // symbols) — a DB read, never a network wait.
      const missing = cands.filter((c) => c.price == null).map((c) => `wb:${c.symbol}`);
      if (missing.length > 0) {
        try {
          const rows = await db
            .select()
            .from(schema.liveQuotes)
            .where(inArray(schema.liveQuotes.key, missing));
          const byKey = new Map(rows.map((r) => [r.key, r]));
          for (const c of cands) {
            const q = byKey.get(`wb:${c.symbol}`);
            if (q && c.price == null) {
              c.price = q.price;
              c.changePct = q.changePct;
            }
          }
        } catch {
          // Prices stay null; the client tops them up separately.
        }
      }
      const payload = {
        candidates: cands.map((c) => publicEntry({ ...c, inPool: inPool.has(c.symbol) })),
        note,
      };
      if (searchCache.size > 200) searchCache.clear();
      searchCache.set(cacheKey, { at: Date.now(), payload });
      return { ...payload, elapsedMs: Date.now() - started };
    },
  }),

  quoteWorkbenchCandidates: defineAction({
    description:
      "为联想候选补现价与当日涨跌：东方财富 push2 与 Yahoo quote 并行竞速（各 3 秒封顶），谁先回用谁（东财优先），查不到留空不编造。前端在候选先显示后调用，现价随后填入。",
    request: z.object({ symbols: z.array(z.string().trim().min(1).max(24)).max(12) }),
    response: z.object({
      quotes: z.array(
        z.object({
          symbol: z.string(),
          price: z.number().nullable(),
          changePct: z.number().nullable(),
        }),
      ),
    }),
    async handler(_ctx, args) {
      const symbols = [...new Set(args.symbols)].slice(0, 12);
      const prices = new Map<string, { price: number; changePct: number | null }>();
      const now = Date.now();
      const wanted: string[] = [];
      for (const s of symbols) {
        const hit = quoteCache.get(s);
        if (hit && now - hit.at < 20_000) prices.set(s, hit.value);
        else wanted.push(s);
      }
      if (wanted.length > 0) {
        const emLeg = async () => {
          if (!legOk("em")) return;
          const secidToSymbol = new Map<string, string>();
          for (const symbol of wanted) {
            if (symbol.startsWith("EMF:")) {
              secidToSymbol.set(symbol.slice(4), symbol);
              continue;
            }
            const secid = emSecidForYahooSymbol(symbol);
            if (secid) secidToSymbol.set(secid, symbol);
            else if (/^[A-Z][A-Z0-9.-]*$/.test(symbol)) {
              for (const mkt of ["105", "106", "107"]) secidToSymbol.set(`${mkt}.${symbol}`, symbol);
            }
          }
          if (secidToSymbol.size === 0) return;
          const rows = await fetchEmUlist([...secidToSymbol.keys()], 3000, 1);
          legSuccess("em");
          for (const [secid, symbol] of secidToSymbol) {
            const row = rows.get(secid);
            const price = row ? emNum(row.f2) : null;
            if (price != null && price > 0 && !prices.has(symbol)) {
              prices.set(symbol, { price, changePct: emNum(row?.f3) });
            }
          }
        };
        const yahooLeg = async () => {
          if (!legOk("yahoo")) return;
          const rows = await fetchYahooQuotes(wanted.filter((x) => !x.startsWith("EMF:")), 3000, 2500);
          legSuccess("yahoo");
          for (const symbol of wanted) {
            const q = rows.get(symbol);
            if (
              q &&
              typeof q.regularMarketPrice === "number" &&
              q.regularMarketPrice > 0 &&
              !prices.has(symbol)
            ) {
              prices.set(symbol, {
                price: q.regularMarketPrice,
                changePct:
                  typeof q.regularMarketChangePercent === "number"
                    ? Math.round(q.regularMarketChangePercent * 100) / 100
                    : null,
              });
            }
          }
        };
        const [emRes, yahooRes] = await Promise.allSettled([emLeg(), yahooLeg()]);
        if (emRes.status === "rejected") legFail("em", emRes.reason);
        if (yahooRes.status === "rejected") legFail("yahoo", yahooRes.reason);
        for (const s of wanted) {
          const v = prices.get(s);
          if (v) quoteCache.set(s, { at: Date.now(), value: v });
        }
        if (quoteCache.size > 400) quoteCache.clear();
      }
      return {
        quotes: symbols.map((symbol) => ({
          symbol,
          price: prices.get(symbol)?.price ?? null,
          changePct: prices.get(symbol)?.changePct ?? null,
        })),
      };
    },
  }),
};
