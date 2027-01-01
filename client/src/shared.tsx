// Shared formatting helpers and small building blocks used by
// App.tsx and the cloud module (client/src/cloud/). Moved verbatim
// out of App.tsx in the 2026-11-19 cloud split; behaviour unchanged.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { api, ApiResponse } from "./api";

type Stages = ApiResponse<typeof api, "getDashboard">["stages"];

export function fmt(v: number, decimals: number): string {
  return v.toLocaleString("zh-CN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function signed(v: number, decimals: number): string {
  return `${v > 0 ? "+" : ""}${fmt(v, decimals)}`;
}

export function SectionHead({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="flex gap-3.5">
      <span
        aria-hidden
        className="mt-1 w-[3px] shrink-0 rounded-full bg-gradient-to-b from-[var(--accent-strong)] to-[var(--accent)]/25"
      />
      <div className="min-w-0">
        <h2 className="text-[22px] font-semibold leading-tight tracking-tight text-[var(--text)]">{title}</h2>
        {desc ? <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">{desc}</p> : null}
      </div>
    </div>
  );
}

/** Per-stage freshness label: when did this block's data last land?
 *  Blocks whose stage hasn't run in this session keep their stored time —
 *  that visible difference is how cached data and fresh data are told
 *  apart. D-P2-5: NO fallback to the "all"/"legacy" full-refresh rows —
 *  a block that has never had a staged refresh of its own must not
 *  borrow the full-refresh time and look freshly updated; it says
 *  尚未分块刷新 instead. */
export function stageTimeText(stages: Stages, stage: string): string {
  const s = stages.find((x) => x.stage === stage);
  if (!s) return "尚未分块刷新";
  return new Date(s.finishedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

/** Horizontal-scroll wrapper for wide tables. When (and only when) the
 *  content is wider than the viewport AND the user hasn't scrolled yet,
 *  it shows a right-edge fade plus a 「可左右滑动」 pill so the hidden
 *  right-hand columns are discoverable on a phone. The hint disappears
 *  as soon as the user scrolls sideways, and never renders when the
 *  table fits. `fadeBg` must match the surface the table card sits on
 *  so the gradient blends into the card edge. */
export function ScrollHint({
  className,
  fadeBg = "var(--surface)",
  children,
}: {
  className?: string;
  fadeBg?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hint, setHint] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setHint(el.scrollWidth > el.clientWidth + 1 && el.scrollLeft <= 1);
    update();
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [children]);
  return (
    <div className="relative">
      <div ref={ref} className={className}>
        {children}
      </div>
      {hint ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-10"
            style={{ background: `linear-gradient(to right, transparent, ${fadeBg})` }}
          />
          <span
            aria-hidden
            className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-[var(--chip-bg)] px-2 py-1 text-[11px] leading-none text-[var(--chip-text)] shadow"
          >
            可左右滑动 »
          </span>
        </>
      ) : null}
    </div>
  );
}

/** One-line per-block freshness note for module pages: which refresh
 *  stage(s) this page's data comes from, and when each last landed. */
export function FreshLine({ stages, items }: { stages: Stages; items: [string, string][] }) {
  return (
    <p className="mb-2 text-[11px] text-[var(--dim)]">
      本页数据更新于 {items.map(([label, st]) => `${label} ${stageTimeText(stages, st)}`).join(" · ")}
    </p>
  );
}

// ---------------------------------------------------------------------------
// 盘中实时层 (2026-12-23, 加密 2026-12-24): one shared polling
// query for live quotes. The open page refetches every 15s; React
// Query pauses interval refetches while the tab is hidden
// (refetchIntervalInBackground defaults false) and refetches on
// return to the foreground, and the server coalesces + TTL-caches
// (12s) so many open pages still hit each source ~once per 12s.
// ---------------------------------------------------------------------------

import { useQuery } from "@tanstack/react-query";
import { api as liveApi } from "./api";

export type LiveData = ApiResponse<typeof liveApi, "getLive">;
export type LiveQuote = LiveData["quotes"][number];

// 静默更新 (2026-12-30, owner: 你怎么还会自动刷新): a poll whose
// quotes/markets are unchanged returns the PREVIOUS object (and
// unchanged individual quotes keep their identity when siblings
// move), so React Query sees no data change and nothing re-renders
// — fetchedAt/note churn alone never repaints the page. Combined
// with notifyOnChangeProps:["data"], the fetchStatus flips around
// each 15s poll also render nothing. Only a genuinely changed
// quote produces a new object, and only its consumers update.
let lastLive: LiveData | undefined;
function shallowSame(a: object, b: object): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ka.every((k) => Object.is(ra[k], rb[k]));
}
function stabilizeLive(data: LiveData): LiveData {
  const prev = lastLive;
  if (!prev) {
    lastLive = data;
    return data;
  }
  const prevByKey = new Map(prev.quotes.map((q) => [q.key, q]));
  const quotes = data.quotes.map((q) => {
    const old = prevByKey.get(q.key);
    if (!old) return q;
    // updatedAt is the server's storage stamp — rewritten on every
    // fetch leg and displayed nowhere. Comparing it made every
    // quote a "new" object on every 15s poll, re-rendering every
    // consumer (owner 2026-12-30: 页面为啥有刷新）. Identity now
    // turns only on fields the page actually shows.
    const { updatedAt: _oldAt, quoteTime: oldQt, ...oldShown } = old;
    const { updatedAt: _newAt, quoteTime: newQt, ...newShown } = q;
    // quoteTime churn inside the same minute is invisible (every
    // label prints HH:MM) yet used to mint a new quote object on
    // every 15s poll, re-rendering every consumer (owner
    // 2026-12-30: 页面还是有刷新）. Identity turns on the minute.
    const sameMinute = oldQt.slice(0, 16) === newQt.slice(0, 16);
    return sameMinute && shallowSame(oldShown, newShown) ? old : q;
  });
  const markets = shallowSame(prev.markets, data.markets) ? prev.markets : data.markets;
  // fetchedAt alone never repaints: the masthead stamp moves only
  // when a quote (or the note/errors the strip prints) changed.
  const unchanged =
    markets === prev.markets &&
    data.note === prev.note &&
    data.errors.length === prev.errors.length &&
    data.errors.every((e, i) => e === prev.errors[i]) &&
    quotes.length === prev.quotes.length &&
    quotes.every((q, i) => q === prev.quotes[i]);
  if (unchanged) return prev;
  lastLive = { ...data, quotes, markets };
  return lastLive;
}

export function useLiveQuotes(paused = false) {
  return useQuery({
    queryKey: ["live"],
    queryFn: () => liveApi.getLive({}),
    select: stabilizeLive,
    notifyOnChangeProps: ["data"],
    staleTime: 10_000,
    // Paused while a pool card is being dragged so a poll landing
    // mid-gesture never re-renders under the finger; resumes (and
    // refetches if stale) as soon as the card settles.
    refetchInterval: paused ? false : 15_000,
    refetchOnWindowFocus: !paused,
  });
}

export function liveQuoteMap(data: LiveData | undefined): Map<string, LiveQuote> {
  return new Map((data?.quotes ?? []).map((q) => [q.key, q]));
}

/** Beijing clock text for a quote print: "12-23 23:13" / "23:13". */
export function liveTimeText(iso: string, withDate = false): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return withDate
    ? `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`
    : `${get("hour")}:${get("minute")}`;
}

/** Which session a quote belongs to, from its source symbol: EM
 *  secids (1./0. CN, 116. HK, 105/106/107/100. US, 171.CN/US yields,
 *  other numeric prefixes domestic futures) and Yahoo symbols
 *  (.SS/.SZ CN, .HK HK, =F futures, the rest US). */
function quoteMarket(q: LiveQuote): keyof LiveData["markets"] {
  const sym = q.symbol;
  if (q.key === "cnn" || sym === "CNN F&G") return "us";
  if (/^171\.CN/.test(sym)) return "cn";
  if (/^171\.US/.test(sym)) return "us";
  if (/^(1|0)\./.test(sym)) return "cn";
  if (/^116\./.test(sym)) return "hk";
  if (/^(100|105|106|107)\./.test(sym)) return "us";
  if (/^\d+\./.test(sym)) return "futures";
  if (/\.(SS|SZ)$/.test(sym)) return "cn";
  if (/\.HK$/.test(sym)) return "hk";
  if (sym.endsWith("=F")) return "futures";
  return "us";
}

/** Is this print from the current session (its own market open and
 *  print <20min old)? Drives the pulsing 盘中 dot vs a plain 最近价
 *  label. Judged per-market (2026-12-24): a CN close print at 15:05
 *  is 最近价 even while HK/futures are still trading. */
export function isIntradayPrint(q: LiveQuote, markets: LiveData["markets"] | undefined): boolean {
  if (!markets || !q.quoteTime) return false;
  const ageMs = Date.now() - Date.parse(q.quoteTime);
  // 6 minutes, not 20 (2026-12-30 full self-test): Yahoo's
  // delayed index prints (VXN/VIX9D/VIX3M/^TNX/DXY, ~15min
  // behind) always passed a 20-minute window and were labelled
  // 盘中实时 — the exact mislabel the owner flagged on VIX.
  // Real-time legs print seconds-to-~2min old (EM batch cadence
  // included), so 6min separates the two cleanly; a stalled
  // leg (EM backoff) also stops claiming 实时 within minutes.
  if (ageMs > 6 * 60_000 || ageMs < -5 * 60_000) return false;
  // Yahoo's own REGULAR state on a fresh print is authoritative
  // (covers sessions our hours table approximates, e.g. futures).
  if (q.marketState === "REGULAR") return true;
  // EM prints carry no marketState; freshness + its own market open
  // is the signal.
  return markets[quoteMarket(q)];
}

/** Beijing calendar date (YYYY-MM-DD) of an ISO instant. */
export function bjDateText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** Session label for an A-share index print (2026-12-30, owner:
 *  08:52 打开比值总览还写「休市 · 最近价 12-29 16:11」，看不出
 *  数据在更新）. Names the actual phase instead of one blanket
 *  休市： weekday pre-open reads 盘前 · 昨收 MM-DD (the print is
 *  yesterday's close and the 15s poll rolls it the moment the
 *  auction/session prints), intraday 盘中实时 HH:MM, lunch
 *  午间休市， after close / weekend 休市 · 最近价 with the print
 *  time. A stale print inside session hours (holiday, source lag)
 *  never claims 实时 or 休市 falsely: holiday (print before
 *  today) reads 休市 · 最近价， a same-day lagging print reads
 *  plain 最近价 HH:MM. Holidays are not modelled client-side —
 *  the print date in the label is the honest bound. The label is
 *  recomputed on every 15s live poll, so 盘前 flips to 盘中实时
 *  on its own at the open without reopening the page. */
export function cnSessionLabel(printIso: string, intraday: boolean): string {
  if (!printIso) return "暂无报价";
  if (intraday) return `盘中实时 ${liveTimeText(printIso)}`;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dow = dowMap[get("weekday")] ?? 0;
  const minutes = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  const weekday = dow >= 1 && dow <= 5;
  const printDate = bjDateText(printIso);
  const today = bjDateText(new Date().toISOString());
  const printMd = printDate.slice(5);
  if (weekday && minutes < 570) {
    // Before the 09:30 open: yesterday's close, or an auction
    // print already stamped today.
    return printDate === today
      ? `盘前 · 集合竞价 ${liveTimeText(printIso)}`
      : `盘前 · 昨收 ${printMd}`;
  }
  if (weekday && minutes >= 690 && minutes < 780 && printDate === today) {
    return `午间休市 · 最近价 ${liveTimeText(printIso)}`;
  }
  if (weekday && minutes >= 570 && minutes < 900 && printDate === today) {
    // Session hours, today's print, but >20min old: source lag.
    return `最近价 ${liveTimeText(printIso)}`;
  }
  return `休市 · 最近价 ${liveTimeText(printIso, true)}`;
}

/** Beijing clock text with seconds: "09:41:23" (same-day) — the
 *  ratio pair's two leg times, so 同源同时刻 is checkable at a
 *  glance instead of taken on faith. */
export function liveTimeSecText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("hour")}:${get("minute")}:${get("second")}`;
}

export type RatioPairInfo = {
  /** Both legs same source family, same Beijing print date, same
   *  freshness class — only then is the ratio shown at all. */
  consistent: boolean;
  ratio: number | null;
  /** True only for a fresh EM pair in session （盘中实时 pill). */
  intraday: boolean;
  pillLabel: string;
  /** e.g. "东方财富 · 创业板 09:41:23 / 红利 09:41:20" or
   *  "备用源 Yahoo Finance · 创业板 12-29 15:00:00 / 红利 …". */
  sourceLine: string;
};

/** 创业板/中证红利比值两腿口径 (2026-12-30, owner: 数据源口径一致
 *  吗）: the server now refreshes the pair atomically (EM pair →
 *  EM retry → Yahoo pair → keep stored pair), and this is the
 *  client-side mirror guard for any legacy mixed stored pair —
 *  different source family / print date / freshness class renders
 *  no ratio and says 口径不一致 instead of dividing a live print
 *  by a stale one. Backup (Yahoo) pairs never claim 盘中实时：
 *  the pill names 备用源 with 昨收 date or the delay in minutes. */
export function styleRatioPair(
  chinext: LiveQuote | undefined,
  dividend: LiveQuote | undefined,
  markets: LiveData["markets"] | undefined,
): RatioPairInfo {
  if (!chinext || !dividend) {
    return { consistent: false, ratio: null, intraday: false, pillLabel: "暂无报价", sourceLine: "" };
  }
  const family = (s: string) => (s.startsWith("东方财富") ? "em" : s.startsWith("Yahoo") ? "yahoo" : s);
  const ta = Date.parse(chinext.quoteTime);
  const tb = Date.parse(dividend.quoteTime);
  const now = Date.now();
  const fresh = (t: number) => now - t < 20 * 60_000 && now - t > -5 * 60_000;
  const sameDate = bjDateText(chinext.quoteTime) === bjDateText(dividend.quoteTime);
  const consistent =
    family(chinext.source) === family(dividend.source) &&
    sameDate &&
    Number.isFinite(ta) &&
    Number.isFinite(tb) &&
    fresh(ta) === fresh(tb) &&
    dividend.price > 0;
  const olderIso = chinext.quoteTime < dividend.quoteTime ? chinext.quoteTime : dividend.quoteTime;
  const today = bjDateText(new Date().toISOString());
  // Minute precision only (2026-12-30, owner: 页面还是有刷新）:
  // second-level leg stamps ticked on every 15s poll.
  const legText = (q: LiveQuote) =>
    bjDateText(q.quoteTime) === today
      ? liveTimeText(q.quoteTime)
      : `${bjDateText(q.quoteTime).slice(5)} ${liveTimeText(q.quoteTime)}`;
  const sourceName =
    family(chinext.source) === "em"
      ? chinext.source.includes("1分钟K")
        ? "东方财富1分钟K"
        : "东方财富"
      : family(chinext.source) === "yahoo"
        ? "备用源 Yahoo Finance"
        : chinext.source;
  const sourceLine = `${sourceName} · 创业板 ${legText(chinext)} / 红利 ${legText(dividend)}`;
  if (!consistent) {
    return {
      consistent: false,
      ratio: null,
      intraday: false,
      pillLabel: "口径不一致 · 等待同源刷新",
      sourceLine: `${chinext.source} ${legText(chinext)} / ${dividend.source} ${legText(dividend)}`,
    };
  }
  const ratio = chinext.price / dividend.price;
  const backup = family(chinext.source) !== "em";
  const intraday =
    !backup && isIntradayPrint(chinext, markets) && isIntradayPrint(dividend, markets);
  let pillLabel: string;
  if (backup) {
    const printDate = bjDateText(olderIso);
    const delayMin = Math.max(1, Math.round((now - Math.min(ta, tb)) / 60_000));
    pillLabel =
      printDate < today
        ? `备用源 · 昨收 ${printDate.slice(5)}`
        : markets?.cn
          ? `备用源 · 延迟约${delayMin}分钟`
          : `备用源 · 最近价 ${liveTimeText(olderIso)}`;
  } else if (chinext.source.includes("1分钟K") && intraday) {
    pillLabel = `盘中 · 1分钟K ${liveTimeText(olderIso)}`;
  } else {
    pillLabel = cnSessionLabel(olderIso, intraday);
  }
  return { consistent: true, ratio, intraday, pillLabel, sourceLine };
}

/** Small live-status dot + label used across cards/strips. */
export function LiveDot({ intraday }: { intraday: boolean }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${intraday ? "bg-[var(--down)] shadow-[0_0_8px_color-mix(in_srgb,var(--down)_90%,transparent)]" : "bg-[var(--faint)]"}`}
    />
  );
}
