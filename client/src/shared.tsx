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

export function useLiveQuotes(paused = false) {
  return useQuery({
    queryKey: ["live"],
    queryFn: () => liveApi.getLive({}),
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
  if (ageMs > 20 * 60_000 || ageMs < -5 * 60_000) return false;
  // Yahoo's own REGULAR state on a fresh print is authoritative
  // (covers sessions our hours table approximates, e.g. futures).
  if (q.marketState === "REGULAR") return true;
  // EM prints carry no marketState; freshness + its own market open
  // is the signal.
  return markets[quoteMarket(q)];
}

/** Small live-status dot + label used across cards/strips. */
export function LiveDot({ intraday }: { intraday: boolean }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${intraday ? "animate-pulse bg-[var(--down)] shadow-[0_0_8px_color-mix(in_srgb,var(--down)_90%,transparent)]" : "bg-[var(--faint)]"}`}
    />
  );
}
