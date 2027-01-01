// 创业板/中证红利比值总览 (2026-12-30, owner: 按他的完整复制，
// 不用我的数据和要求了): the reference page's structure and
// discipline, computed from real daily closes —
//   深蓝结论卡（按纪律今天该做什么）→ 四张数据卡 → 比价走势 +
//   5 年滚动分位双图 → 切换记录.
// Discipline (verified against the reference print 2026-12-28:
// 比值 0.3919 / 5年分位 25.8% / 全期分位 36.9% / 距买点 -18.0% /
// 距卖点 +93.4% / 共4次切换 / 状态自 2026-05-13 起，逐项对上）:
//   5 年滚动分位 = 当前比值在近 1250 个交易日（含当日）中的
//   百分位（≤ 当前的占比）；5% / 99% 分位线为同一窗口的线性
//   插值分位数，随窗口滚动；分位 ≤5% 切创业板、≥99% 卖回
//   中证红利，切换只从窗口满 1250 日后开始判定（此前分位图
//   按已有窗口画，纪律不触发）. 全期分位只作卡片标签.
// History (2010-06 起日线收盘） comes from getStyleRatioOverview
// (server-cached, daily). Zero-perceived-refresh discipline
// (owner 2026-12-30: 页面为啥有刷新）: the model and all three
// charts are built ONLY from that daily history — a 15s live
// tick never rebuilds the model or redraws a chart. Live numbers
// （比值/分位/距买点卖点/两腿点位） overlay as text via
// liveRatioStats, an O(window) recompute over the frozen model;
// an identical history refetch returns the previous object
// (stabilizeOverview) so the 5-minute poll is a no-op too.
// Scroll/range survive refresh (ui-state), first paint comes
// from the local seed. Palette: .srx tokens (reference light
// page in classic, same structure on workbench navy in dark).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { bjDateText, fmt, liveTimeText, signed, styleRatioPair, type LiveData, type LiveQuote } from "./shared";
import { patchUiState, readUiState, restoreScrollPosition, saveRatioScroll, type RatioRange } from "./ui-state";

type Overview = ApiResponse<typeof api, "getStyleRatioOverview">;
const EMPTY_POINTS: Overview["points"] = [];

function bjToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Instant-open seed: 16y history cached in localStorage so the
// overlay paints on the first frame; stale seed still renders
// first and the query refetches silently behind it.
const SR_SEED_KEY = "style-ratio-seed-v1";
const SR_STALE_MS = 10 * 60_000;

function readSrSeed(): { at: number; data: Overview } | null {
  try {
    const raw = window.localStorage.getItem(SR_SEED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; data?: Overview };
    const d = parsed.data;
    if (typeof parsed.at !== "number" || !d) return null;
    if (!Array.isArray(d.points) || d.points.length < 100) return null;
    if (!Array.isArray(d.anchors)) return null;
    const first = d.points[0];
    if (!first || typeof first.d !== "string" || typeof first.c !== "number") return null;
    return { at: parsed.at, data: d };
  } catch {
    return null;
  }
}

function writeSrSeed(at: number, data: Overview): void {
  try {
    window.localStorage.setItem(SR_SEED_KEY, JSON.stringify({ at, data }));
  } catch {
    // Storage unavailable/full: open just uses the network/cache.
  }
}

// Identical-history stabilization: the 5-minute refetch (and the
// seed→network handover) returns a fresh object every time even
// when not one daily close moved; without this, basePoints
// changes identity, the 16y model rebuilds and all three charts
// redraw — the visible "refresh". Content signature = length +
// first/last points + two order-sensitive sums + anchors +
// source + error; fetchedAt alone never counts as a change.
let lastOverview: Overview | undefined;
let lastOverviewSig = "";
function overviewSig(data: Overview): string {
  const pts = data.points;
  let sumC = 0;
  let sumV = 0;
  let weighted = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p) continue;
    sumC += p.c;
    sumV += p.v;
    weighted += p.c * (i + 1) + p.v * (pts.length - i);
  }
  const first = pts[0];
  const last = pts[pts.length - 1];
  return [
    pts.length,
    first ? `${first.d}:${first.c}:${first.v}` : "",
    last ? `${last.d}:${last.c}:${last.v}` : "",
    sumC.toFixed(2),
    sumV.toFixed(2),
    weighted.toFixed(2),
    JSON.stringify(data.anchors),
    data.source,
    data.error,
  ].join("|");
}
function stabilizeOverview(data: Overview): Overview {
  const sig = overviewSig(data);
  if (lastOverview && sig === lastOverviewSig) return lastOverview;
  lastOverview = data;
  lastOverviewSig = sig;
  return data;
}

export const styleRatioOverviewQuery = {
  queryKey: ["style-ratio-overview"] as const,
  queryFn: () => api.getStyleRatioOverview({}),
  staleTime: SR_STALE_MS,
  select: stabilizeOverview,
};

/** Idle-time warm-up from the workbench (seed-first, silent). */
export function prefetchStyleRatioOverview(queryClient: QueryClient): void {
  const seed = readSrSeed();
  if (seed) {
    queryClient.setQueryData(styleRatioOverviewQuery.queryKey, seed.data, {
      updatedAt: seed.at,
    });
    if (Date.now() - seed.at < SR_STALE_MS) return;
  }
  void queryClient.prefetchQuery(styleRatioOverviewQuery).then(() => {
    const data = queryClient.getQueryData<Overview>(styleRatioOverviewQuery.queryKey);
    if (data && data.points.length > 100) writeSrSeed(Date.now(), data);
  });
}

// ---------------------------------------------------------------------------
// Reference-discipline model over daily-close ratios.
// ---------------------------------------------------------------------------

const WINDOW = 1250; // 5 年 ≈ 1250 个交易日
export const RATIO_BUY_PCT = 5;
export const RATIO_SELL_PCT = 99;
const BUY_PCT = RATIO_BUY_PCT;
// 三轮高低点 windows (owner 2026-12-30): each round's extreme of
// the daily-close ratio itself — 0.2525/2012-01-19,
// 0.6792/2015-06-03, 0.3061/2019-01-31, 0.7452/2021-02-10,
// 0.3045/2024-08-27, 0.8647/2026-06-30 on current data.
const RATIO_CYCLE_WINDOWS: { from: string; to: string; kind: "high" | "low" }[] = [
  { from: "2012-01-01", to: "2013-03-31", kind: "low" },
  { from: "2015-01-01", to: "2015-12-31", kind: "high" },
  { from: "2018-01-01", to: "2019-03-31", kind: "low" },
  { from: "2021-01-01", to: "2021-12-31", kind: "high" },
  { from: "2023-06-01", to: "2024-12-31", kind: "low" },
  { from: "2026-01-01", to: "9999-12-31", kind: "high" },
];
const SELL_PCT = RATIO_SELL_PCT;

type Switch = {
  index: number;
  date: string;
  action: "buy" | "sell"; // buy = 切创业板， sell = 卖回红利
  ratio: number;
  pct: number;
};

type RatioModel = {
  dates: string[];
  ratios: number[];
  chinext: number[];
  dividend: number[];
  pct: (number | null)[]; // 5y rolling percentile, null until window fills
  q5: (number | null)[]; // rolling 5% quantile line, null until window full
  q99: (number | null)[];
  switches: Switch[];
  holding: "dividend" | "chinext";
  stateSince: string;
  fullPct: number;
  histMin: { value: number; date: string };
  histMax: { value: number; date: string };
  median: number;
  winMin: { value: number; date: string };
  winMax: { value: number; date: string };
  winCount: number;
};

/** Fenwick tree over compressed ratio values: sliding-window
 *  percentile + quantile order statistics in O(n log n). */
export function buildRatioModel(points: { d: string; c: number; v: number }[]): RatioModel | null {
  const dates: string[] = [];
  const ratios: number[] = [];
  const chinext: number[] = [];
  const dividend: number[] = [];
  for (const p of points) {
    if (p.v > 0 && p.c > 0) {
      dates.push(p.d);
      ratios.push(p.c / p.v);
      chinext.push(p.c);
      dividend.push(p.v);
    }
  }
  const n = ratios.length;
  if (n < 100) return null;

  const uniq = [...new Set(ratios)].sort((a, b) => a - b);
  const rankOf = new Map(uniq.map((v, i) => [v, i + 1])); // 1-based
  const bit = new Array<number>(uniq.length + 2).fill(0);
  const bitAdd = (i: number, delta: number) => {
    for (; i < bit.length; i += i & -i) bit[i] = (bit[i] ?? 0) + delta;
  };
  const bitSum = (i: number) => {
    let s = 0;
    for (; i > 0; i -= i & -i) s += bit[i] ?? 0;
    return s;
  };
  // Smallest index whose prefix count >= k (1 <= k <= total).
  const bitKth = (k: number) => {
    let idx = 0;
    let step = 1;
    while (step * 2 < bit.length) step *= 2;
    for (; step > 0; step >>= 1) {
      const next = idx + step;
      if (next < bit.length && (bit[next] ?? 0) < k) {
        k -= bit[next] ?? 0;
        idx = next;
      }
    }
    return idx + 1;
  };
  const kthValue = (k: number) => uniq[bitKth(k) - 1] ?? 0;
  const quantile = (q: number, count: number) => {
    const pos = q * (count - 1);
    const lo = Math.floor(pos);
    const frac = pos - lo;
    const a = kthValue(lo + 1);
    const b = kthValue(Math.min(count, lo + 2));
    return a * (1 - frac) + b * frac;
  };

  const pct: (number | null)[] = new Array(n).fill(null);
  const q5: (number | null)[] = new Array(n).fill(null);
  const q99: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const r = ratios[i] ?? 0;
    bitAdd(rankOf.get(r) ?? 1, 1);
    if (i >= WINDOW) {
      const old = ratios[i - WINDOW] ?? 0;
      bitAdd(rankOf.get(old) ?? 1, -1);
    }
    const count = Math.min(i + 1, WINDOW);
    if (count >= WINDOW) {
      pct[i] = (bitSum(rankOf.get(r) ?? 1) / count) * 100;
      q5[i] = quantile(BUY_PCT / 100, count);
      q99[i] = quantile(SELL_PCT / 100, count);
    }
  }

  // Switch discipline: only once the 1250-day window is full.
  const switches: Switch[] = [];
  let holding: "dividend" | "chinext" = "dividend";
  let stateSince = dates[Math.min(WINDOW - 1, n - 1)] ?? "";
  for (let i = WINDOW - 1; i < n; i++) {
    const p = pct[i] ?? 50;
    if (holding === "dividend" && p <= BUY_PCT) {
      switches.push({ index: i, date: dates[i] ?? "", action: "buy", ratio: ratios[i] ?? 0, pct: p });
      holding = "chinext";
      stateSince = dates[i] ?? "";
    } else if (holding === "chinext" && p >= SELL_PCT) {
      switches.push({ index: i, date: dates[i] ?? "", action: "sell", ratio: ratios[i] ?? 0, pct: p });
      holding = "dividend";
      stateSince = dates[i] ?? "";
    }
  }

  const last = ratios[n - 1] ?? 0;
  let belowOrEq = 0;
  let histMin = { value: Infinity, date: "" };
  let histMax = { value: -Infinity, date: "" };
  for (let i = 0; i < n; i++) {
    const r = ratios[i] ?? 0;
    if (r <= last) belowOrEq += 1;
    if (r < histMin.value) histMin = { value: r, date: dates[i] ?? "" };
    if (r > histMax.value) histMax = { value: r, date: dates[i] ?? "" };
  }
  const sorted = [...ratios].sort((a, b) => a - b);
  const median =
    n % 2 === 1
      ? (sorted[(n - 1) / 2] ?? 0)
      : ((sorted[n / 2 - 1] ?? 0) + (sorted[n / 2] ?? 0)) / 2;
  const winStart = Math.max(0, n - WINDOW);
  let winMin = { value: Infinity, date: "" };
  let winMax = { value: -Infinity, date: "" };
  for (let i = winStart; i < n; i++) {
    const r = ratios[i] ?? 0;
    if (r < winMin.value) winMin = { value: r, date: dates[i] ?? "" };
    if (r > winMax.value) winMax = { value: r, date: dates[i] ?? "" };
  }

  return {
    dates,
    ratios,
    chinext,
    dividend,
    pct,
    q5,
    q99,
    switches,
    holding,
    stateSince,
    fullPct: (belowOrEq / n) * 100,
    histMin,
    histMax,
    median,
    winMin,
    winMax,
    winCount: n - winStart,
  };
}

export type LiveRatioStats = {
  pct: number | null;
  q5: number | null;
  q99: number | null;
  fullPct: number;
  median: number;
  histMin: { value: number; date: string };
  histMax: { value: number; date: string };
  winMin: { value: number; date: string };
  winMax: { value: number; date: string };
  winCount: number;
};

/** Live overlay stats over the frozen history model: the current
 *  ratio (print precision) takes today's slot — appended when
 *  history ends yesterday, replacing today's partial bar when the
 *  daily fetch already carries it — and percentile / quantile
 *  lines / extremes recompute over that window only. Same
 *  definitions as buildRatioModel's tail (pct = share ≤ current,
 *  linear-interpolation quantiles), so the printed numbers are
 *  exactly what folding the tick into the model produced, minus
 *  the model rebuild and chart redraw. Returns null when the
 *  live print is older than the history tail (stale legs): the
 *  model's own tail stats stand. */
export function liveRatioStats(
  model: RatioModel,
  ratio: number,
  quoteDate: string,
): LiveRatioStats | null {
  const n = model.ratios.length;
  const lastDate = model.dates[n - 1] ?? "";
  if (!quoteDate || quoteDate < lastDate || !(ratio > 0)) return null;
  const replacing = quoteDate === lastDate;
  const priorEnd = replacing ? n - 1 : n; // history days before today
  const winStart = Math.max(0, priorEnd - (WINDOW - 1));
  const window: number[] = [];
  let winMin = { value: ratio, date: quoteDate };
  let winMax = { value: ratio, date: quoteDate };
  for (let i = winStart; i < priorEnd; i++) {
    const r = model.ratios[i] ?? 0;
    window.push(r);
    if (r < winMin.value) winMin = { value: r, date: model.dates[i] ?? "" };
    if (r > winMax.value) winMax = { value: r, date: model.dates[i] ?? "" };
  }
  window.push(ratio);
  const count = window.length;
  let pct: number | null = null;
  let q5: number | null = null;
  let q99: number | null = null;
  if (count >= WINDOW) {
    let belowOrEq = 0;
    for (const r of window) if (r <= ratio) belowOrEq += 1;
    pct = (belowOrEq / count) * 100;
    const sortedWin = [...window].sort((a, b) => a - b);
    const quantile = (q: number) => {
      const pos = q * (count - 1);
      const lo = Math.floor(pos);
      const frac = pos - lo;
      const a = sortedWin[lo] ?? 0;
      const b = sortedWin[Math.min(count - 1, lo + 1)] ?? a;
      return a * (1 - frac) + b * frac;
    };
    q5 = quantile(BUY_PCT / 100);
    q99 = quantile(SELL_PCT / 100);
  }
  // Full-history stats with today's slot swapped in.
  const all: number[] = [];
  let belowOrEqAll = 0;
  let histMin = { value: ratio, date: quoteDate };
  let histMax = { value: ratio, date: quoteDate };
  for (let i = 0; i < priorEnd; i++) {
    const r = model.ratios[i] ?? 0;
    all.push(r);
    if (r <= ratio) belowOrEqAll += 1;
    if (r < histMin.value) histMin = { value: r, date: model.dates[i] ?? "" };
    if (r > histMax.value) histMax = { value: r, date: model.dates[i] ?? "" };
  }
  all.push(ratio);
  belowOrEqAll += 1;
  const sortedAll = all.sort((a, b) => a - b);
  const m = sortedAll.length;
  const median =
    m % 2 === 1
      ? (sortedAll[(m - 1) / 2] ?? 0)
      : ((sortedAll[m / 2 - 1] ?? 0) + (sortedAll[m / 2] ?? 0)) / 2;
  return {
    pct,
    q5,
    q99,
    fullPct: (belowOrEqAll / m) * 100,
    median,
    histMin,
    histMax,
    winMin,
    winMax,
    winCount: count,
  };
}

// ---------------------------------------------------------------------------
// Charts (measured pixel size, hover/touch scrub, synced crosshair)
// ---------------------------------------------------------------------------

function useMeasuredWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setWidth((prev) => (Math.abs(prev - w) > 0.5 ? w : prev));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

/** Min/max bucket downsample keeping each bucket's extremes in
 *  index order — preserves spikes at ~2 points per pixel column. */
function downsampleIdx(values: (number | null)[], from: number, to: number, buckets: number): number[] {
  const len = to - from;
  if (len <= buckets * 2) {
    const out: number[] = [];
    for (let i = from; i < to; i++) if (values[i] != null) out.push(i);
    return out;
  }
  const out: number[] = [];
  const size = len / buckets;
  for (let b = 0; b < buckets; b++) {
    const s = from + Math.floor(b * size);
    const e = Math.min(to, from + Math.floor((b + 1) * size));
    let lo = -1;
    let hi = -1;
    for (let i = s; i < e; i++) {
      const v = values[i];
      if (v == null) continue;
      if (lo === -1 || v < (values[lo] ?? Infinity)) lo = i;
      if (hi === -1 || v > (values[hi] ?? -Infinity)) hi = i;
    }
    if (lo === -1) continue;
    if (lo === hi) out.push(lo);
    else if (lo < hi) out.push(lo, hi);
    else out.push(hi, lo);
  }
  return out;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

type ChartGeom = {
  width: number;
  height: number;
  x: (index: number) => number;
  y: (value: number) => number;
  plotL: number;
  plotR: number;
  plotT: number;
  plotB: number;
};

function useChartHover(
  from: number,
  to: number,
  geom: ChartGeom | null,
  setHover: (index: number | null) => void,
) {
  // Touch discipline (owner 2026-12-30: 滑动碰到图就滑动不了）:
  // the chart wrapper (HTML div, not just the SVG — iOS Safari
  // ignores touch-action on SVG elements, and the hit layer is
  // the in-SVG rect) carries touch-action: pan-y, so a vertical
  // drag scrolls the page natively; only a tap or a horizontal
  // drag scrubs the data. Mouse/pen keep plain hover behaviour.
  const touchRef = useRef<{
    id: number;
    x: number;
    y: number;
    mode: "pending" | "scrub" | "scroll";
  } | null>(null);
  const pick = (e: ReactPointerEvent<SVGRectElement>) => {
    if (!geom) return;
    const rect = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    const frac = (px - geom.plotL) / Math.max(1, geom.plotR - geom.plotL);
    const idx = Math.round(from + frac * (to - 1 - from));
    setHover(Math.min(to - 1, Math.max(from, idx)));
  };
  return {
    onPointerDown: (e: ReactPointerEvent<SVGRectElement>) => {
      if (e.pointerType === "touch") {
        touchRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, mode: "pending" };
        return;
      }
      pick(e);
    },
    onPointerMove: (e: ReactPointerEvent<SVGRectElement>) => {
      if (e.pointerType !== "touch") {
        pick(e);
        return;
      }
      const t = touchRef.current;
      if (!t || t.id !== e.pointerId || t.mode === "scroll") return;
      if (t.mode === "pending") {
        const dx = Math.abs(e.clientX - t.x);
        const dy = Math.abs(e.clientY - t.y);
        if (dy > 6 && dy >= dx) {
          // Vertical intent: hand the gesture to page scroll.
          t.mode = "scroll";
          setHover(null);
          return;
        }
        if (dx <= 6) return;
        t.mode = "scrub";
      }
      pick(e);
    },
    onPointerUp: (e: ReactPointerEvent<SVGRectElement>) => {
      const t = touchRef.current;
      if (e.pointerType === "touch" && t && t.id === e.pointerId && t.mode === "pending") {
        pick(e); // tap: show that day
      }
      if (t && t.id === e.pointerId) touchRef.current = null;
    },
    onPointerCancel: (e: ReactPointerEvent<SVGRectElement>) => {
      // Browser took the gesture over for scrolling.
      if (touchRef.current?.id === e.pointerId) touchRef.current = null;
      setHover(null);
    },
    onPointerLeave: (e: ReactPointerEvent<SVGRectElement>) => {
      if (e.pointerType !== "touch") setHover(null);
    },
  };
}

function XTicks({
  model,
  from,
  to,
  geom,
}: {
  model: RatioModel;
  from: number;
  to: number;
  geom: ChartGeom;
}) {
  // Narrow (phone) charts: even years only, small type, and a
  // hard minimum spacing so labels can never collide (owner
  // 2026-12-30: 2010 / 2012 overlapped at 430px — the series
  // starts mid-2010, so the first two even years sit ~28px
  // apart; the spacing pass drops the crowded first label).
  if (geom.width < 560) {
    const years: { index: number; year: string }[] = [];
    let lastYear = "";
    for (let i = from; i < to; i++) {
      const year = (model.dates[i] ?? "").slice(0, 4);
      if (year && year !== lastYear) {
        if (Number(year) % 2 === 0) years.push({ index: i, year });
        lastYear = year;
      }
    }
    const placed: { x: number; year: string }[] = [];
    for (const { index, year } of years) {
      const x = Math.min(Math.max(geom.x(index), geom.plotL + 11), geom.plotR - 11);
      const prev = placed[placed.length - 1];
      if (prev && x - prev.x < 33) continue;
      placed.push({ x, year });
    }
    return (
      <g>
        {placed.map(({ x, year }) => (
          <text
            key={year}
            x={x}
            y={geom.height - 6}
            textAnchor="middle"
            fontSize={9}
            fill="var(--srx-axis)"
          >
            {year}
          </text>
        ))}
      </g>
    );
  }
  const fractions = [0, 0.14, 0.29, 0.43, 0.57, 0.71, 0.86];
  return (
    <g>
      {fractions.map((f) => {
        const index = Math.min(to - 1, from + Math.round(f * (to - 1 - from)));
        const label = (model.dates[index] ?? "").slice(0, 7);
        const x = geom.x(index);
        const anchor = f === 0 ? "start" : "middle";
        return (
          <text
            key={f}
            x={f === 0 ? geom.plotL : x}
            y={geom.height - 6}
            textAnchor={anchor}
            fontSize={11}
            fill="var(--srx-axis)"
          >
            {label}
          </text>
        );
      })}
    </g>
  );
}

/** Extreme-point tag: white translucent box + thin leader line to
 *  the anchor point, so labels never sit on the line itself
 *  (owner 2026-12-30 优化极值展示）. */
function ExtremeTag({
  cx,
  cy,
  boxX,
  boxY,
  w,
  h,
  color,
  valueText,
  dateText,
  valueSize = 15,
  dateSize = 10,
  extraText,
}: {
  cx: number;
  cy: number;
  boxX: number;
  boxY: number;
  w: number;
  h: number;
  color: string;
  valueText: string;
  dateText: string;
  valueSize?: number;
  dateSize?: number;
  extraText?: string;
}) {
  const edgeX = Math.min(Math.max(cx, boxX + 6), boxX + w - 6);
  const edgeY = cy < boxY ? boxY : cy > boxY + h ? boxY + h : Math.min(Math.max(cy, boxY + 6), boxY + h - 6);
  const leaderX = cy >= boxY && cy <= boxY + h ? (cx < boxX ? boxX : boxX + w) : edgeX;
  const lines = extraText ? 3 : 2;
  const lineH = h >= 44 ? 15 : 13;
  const firstY = boxY + (h - lines * lineH) / 2 + valueSize - 3;
  return (
    <g>
      <line x1={cx} y1={cy} x2={leaderX} y2={edgeY} stroke={color} strokeWidth={1} opacity={0.55} />
      <rect
        x={boxX}
        y={boxY}
        width={w}
        height={h}
        rx={6}
        fill="var(--srx-card)"
        opacity={0.88}
        stroke="var(--srx-border)"
        strokeWidth={1}
      />
      {extraText ? (
        <text x={boxX + w / 2} y={firstY} textAnchor="middle" fontSize={valueSize - 1} fontWeight={800} fill={color}>
          {extraText}
        </text>
      ) : null}
      <text
        x={boxX + w / 2}
        y={firstY + (extraText ? lineH : 0)}
        textAnchor="middle"
        fontSize={valueSize}
        fontWeight={800}
        fill={color}
      >
        {valueText}
      </text>
      <text
        x={boxX + w / 2}
        y={firstY + (extraText ? lineH * 2 : lineH)}
        textAnchor="middle"
        fontSize={dateSize}
        fill="var(--srx-dim)"
      >
        {dateText}
      </text>
    </g>
  );
}

function HoverTip({
  model,
  index,
  geom,
}: {
  model: RatioModel;
  index: number | null;
  geom: ChartGeom | null;
}) {
  if (index == null || !geom) return null;
  const cx = geom.x(index);
  const flip = cx > geom.width * 0.62;
  const q5 = model.q5[index];
  const q99 = model.q99[index];
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute top-1 z-10 whitespace-nowrap rounded-lg bg-[#111827]/95 px-3 py-2 text-[12px] leading-[1.55] text-white shadow-lg"
      style={{
        left: flip ? undefined : Math.min(cx + 12, geom.width - 8),
        right: flip ? Math.max(8, geom.width - cx + 12) : undefined,
      }}
    >
      <div className="font-bold">{model.dates[index]}</div>
      <div className="tabular-nums">比值 {fmt(model.ratios[index] ?? 0, 4)}</div>
      <div className="tabular-nums">
        5 年分位 {model.pct[index] != null ? `${fmt(model.pct[index] ?? 0, 1)}%` : "—（窗口未满）"}
      </div>
      {q5 != null && q99 != null ? (
        <div className="tabular-nums text-white/70">
          5% 线 {fmt(q5, 4)} · 99% 线 {fmt(q99, 4)}
        </div>
      ) : null}
    </div>
  );
}

type CycleSegment = {
  fromIdx: number;
  toIdx: number;
  up: boolean;
  pct: number;
  current: boolean;
};

/** Cycle-segment framework (owner 2026-12-30: 图2蓝线版的形式 +
 *  图1红绿版的做表方法）: blue/green translucent bands between
 *  cycle extremes, a coloured top border per segment, and the
 *  segment % in a row above the plot. Up = blue, down = green;
 *  the line itself is always blue. The first segment's band
 *  extends to the plot's left edge; the current segment's % is
 *  left to the 现在 tag (or hidden when too narrow). */
function SegmentBands({
  geom,
  segments,
  width,
  showPct = true,
}: {
  geom: ChartGeom;
  segments: CycleSegment[];
  width: number;
  /** 比价图不显示顶部段涨跌（owner 2026-12-30）；创业板图保留。 */
  showPct?: boolean;
}) {
  return (
    <>
      {segments.map((seg, i) => {
        const x1 = i === 0 ? geom.plotL : geom.x(seg.fromIdx);
        const x2 = geom.x(seg.toIdx);
        const color = seg.up ? "var(--srx-blue)" : "var(--srx-down)";
        return (
          <g key={`${seg.fromIdx}-${seg.toIdx}`}>
            <rect
              x={x1}
              y={geom.plotT}
              width={Math.max(0, x2 - x1)}
              height={geom.plotB - geom.plotT}
              fill={color}
              opacity={0.07}
            />
            <line x1={x1} y1={geom.plotT} x2={x2} y2={geom.plotT} stroke={color} strokeWidth={2} opacity={0.85} />
            {showPct && !seg.current && x2 - x1 >= 27 ? (
              <text
                x={(x1 + x2) / 2}
                y={geom.plotT - 10}
                textAnchor="middle"
                fontSize={width < 460 ? 11 : 14}
                fontWeight={700}
                fill={color}
              >
                {`${signed(Math.round(seg.pct), 0)}%`}
              </text>
            ) : null}
            {i > 0 ? (
              <line
                x1={geom.x(seg.fromIdx)}
                y1={geom.plotT}
                x2={geom.x(seg.fromIdx)}
                y2={geom.plotB}
                stroke="var(--srx-faint)"
                strokeWidth={1}
                strokeDasharray="3 5"
                opacity={0.55}
              />
            ) : null}
          </g>
        );
      })}
    </>
  );
}

const RatioChart = memo(function RatioChart({
  model,
  from,
  to,
  hover,
  setHover,
}: {
  model: RatioModel;
  from: number;
  to: number;
  hover: number | null;
  setHover: (index: number | null) => void;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>();
  const height = width > 0 && width < 460 ? 286 : 324;

  const { geom, ticks, paths } = useMemo(() => {
    if (width <= 0) return { geom: null, ticks: [] as number[], paths: null };
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i < to; i++) {
      const r = model.ratios[i] ?? 0;
      if (r < lo) lo = r;
      if (r > hi) hi = r;
      const a = model.q5[i];
      const b = model.q99[i];
      if (a != null && a < lo) lo = a;
      if (b != null && b > hi) hi = b;
    }
    const step = hi - lo > 0.42 ? 0.1 : 0.05;
    const yMin = Math.max(0, Math.floor((lo - step * 0.35) / step) * step);
    const yMax = Math.ceil((hi + step * 0.35) / step) * step;
    const ticks: number[] = [];
    for (let v = yMin; v <= yMax + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
    const plotL = 38;
    const plotR = width - 8;
    // No top segment-% row on the ratio chart (owner 2026-12-30),
    // so the plot starts near the top instead of reserving 34px.
    const plotT = 14;
    const plotB = height - 26;
    const geom: ChartGeom = {
      width,
      height,
      plotL,
      plotR,
      plotT,
      plotB,
      x: (i) => plotL + ((i - from) / Math.max(1, to - 1 - from)) * (plotR - plotL),
      y: (v) => plotT + (1 - (v - yMin) / (yMax - yMin)) * (plotB - plotT),
    };
    const buckets = Math.max(120, Math.floor((plotR - plotL) / 2));
    const line = (values: (number | null)[]) =>
      downsampleIdx(values, from, to, buckets)
        .map((i, k) => `${k === 0 ? "M" : "L"}${geom.x(i).toFixed(1)},${geom.y(values[i] ?? 0).toFixed(1)}`)
        .join("");
    return {
      geom,
      ticks,
      paths: { ratio: line(model.ratios), q5: line(model.q5), q99: line(model.q99) },
    };
  }, [model, from, to, width, height]);

  const hoverHandlers = useChartHover(from, to, geom, setHover);
  const markers = model.switches.filter((s) => s.index >= from && s.index < to);
  const extremes = useMemo(() => {
    const out: { index: number; date: string; value: number; kind: "high" | "low"; win: number }[] = [];
    RATIO_CYCLE_WINDOWS.forEach((w, win) => {
      let pick = -1;
      for (let i = 0; i < model.dates.length; i++) {
        const d = model.dates[i] ?? "";
        if (d < w.from || d > w.to) continue;
        if (
          pick === -1 ||
          (w.kind === "high"
            ? (model.ratios[i] ?? 0) > (model.ratios[pick] ?? 0)
            : (model.ratios[i] ?? 0) < (model.ratios[pick] ?? 0))
        ) {
          pick = i;
        }
      }
      if (pick >= from && pick < to) {
        out.push({
          index: pick,
          date: model.dates[pick] ?? "",
          value: model.ratios[pick] ?? 0,
          kind: w.kind,
          win,
        });
      }
    });
    return out;
  }, [model, from, to]);

  return (
    <div ref={ref} className="srx-chart relative touch-pan-y select-none">
      {geom && paths ? (
        <>
          <svg
            width={width}
            height={height}
            className="block touch-pan-y select-none"
            role="img"
            aria-label={`比价走势（日线收盘）：最近收盘比值 ${fmt(model.ratios[model.ratios.length - 1] ?? 0, 4)}（${model.dates[model.dates.length - 1] ?? ""}），5% 分位线与 99% 分位线随 5 年窗口滚动，三轮极值 ${extremes.map((e) => `${fmt(e.value, 4)}（${e.date}）`).join("、")}，共 ${model.switches.length} 次切换`}
          >
            {ticks.map((v) => (
              <g key={v}>
                <line x1={geom.plotL} y1={geom.y(v)} x2={geom.plotR} y2={geom.y(v)} stroke="var(--srx-grid)" strokeWidth={1} />
                <text x={geom.plotL - 6} y={geom.y(v) + 3.5} textAnchor="end" fontSize={11} fill="var(--srx-axis)">
                  {fmt(v, 2)}
                </text>
              </g>
            ))}
            <path d={paths.q5} fill="none" stroke="var(--srx-down)" strokeWidth={1.4} strokeDasharray="5 4" opacity={0.9} />
            <path d={paths.q99} fill="none" stroke="var(--srx-up)" strokeWidth={1.4} strokeDasharray="5 4" opacity={0.9} />
            <path d={paths.ratio} fill="none" stroke="var(--srx-blue)" strokeWidth={1.8} strokeLinejoin="round" />
            {markers.map((s) => {
              const cx = Math.min(geom.plotR - 11, Math.max(geom.plotL + 11, geom.x(s.index)));
              const cy = Math.min(geom.plotB - 11, Math.max(geom.plotT + 11, geom.y(s.ratio)));
              return (
                <g key={s.index}>
                  <circle cx={cx} cy={cy} r={11} fill={s.action === "buy" ? "#2563eb" : "#059669"} stroke="#fff" strokeWidth={1.5} />
                  <text x={cx} y={cy + 4} textAnchor="middle" fontSize={11} fontWeight={700} fill="#fff">
                    {s.action === "buy" ? "买" : "卖"}
                  </text>
                </g>
              );
            })}
            {/* 三轮极值标注 (owner 2026-12-30): white box + leader
                line, 4-decimal value + date, hand-placed per cycle
                window so boxes never overlap each other or the
                买/卖 markers at phone width. The chart itself is
                the reference original — blue line, green 5% /
                red 99% dashed lines, buy/sell circles, no bands. */}
            {extremes.map((e) => {
              const cx = geom.x(e.index);
              const cy = geom.y(e.value);
              const color = e.kind === "high" ? "var(--srx-blue)" : "var(--srx-down)";
              const w = width < 460 ? 62 : 72;
              const h = width < 460 ? 32 : 36;
              let boxX = cx - w / 2;
              let boxY = cy - h - 12;
              if (e.win === 2) {
                // 2019 low: box right-above, clear of the 买 marker.
                boxX = cx + 14;
                boxY = cy - h - 10;
              } else if (e.win === 4) {
                // 2024 low: box left-below, clear of the 买 marker.
                boxX = cx - w - 16;
                boxY = cy + 6;
              } else if (e.win === 5) {
                // 2026 high: box left of the peak, clamped to top.
                boxX = cx - w - 10;
              }
              boxX = Math.min(Math.max(boxX, geom.plotL), geom.plotR - w);
              boxY = Math.min(Math.max(boxY, geom.plotT + 2), geom.plotB - h - 2);
              return (
                <g key={e.date}>
                  <circle cx={cx} cy={cy} r={3.6} fill={color} stroke="#fff" strokeWidth={1.2} />
                  <ExtremeTag
                    cx={cx}
                    cy={cy}
                    boxX={boxX}
                    boxY={boxY}
                    w={w}
                    h={h}
                    color={color}
                    valueText={fmt(e.value, 4)}
                    dateText={e.date.replaceAll("-", "/")}
                    valueSize={width < 460 ? 13 : 15}
                    dateSize={width < 460 ? 8.5 : 10}
                  />
                </g>
              );
            })}
            {hover != null && hover >= from && hover < to ? (
              <g>
                <line x1={geom.x(hover)} y1={geom.plotT} x2={geom.x(hover)} y2={geom.plotB} stroke="var(--srx-faint)" strokeWidth={1} strokeDasharray="3 3" />
                <circle cx={geom.x(hover)} cy={geom.y(model.ratios[hover] ?? 0)} r={4} fill="var(--srx-blue)" stroke="#fff" strokeWidth={1.5} />
              </g>
            ) : null}
            <XTicks model={model} from={from} to={to} geom={geom} />
            <rect
              x={0}
              y={0}
              width={width}
              height={height}
              fill="transparent"
              {...hoverHandlers}
            />
          </svg>
          <HoverTip model={model} index={hover != null && hover >= from && hover < to ? hover : null} geom={geom} />
        </>
      ) : (
        <div style={{ height }} aria-hidden />
      )}
    </div>
  );
});

const PctChart = memo(function PctChart({
  model,
  from,
  to,
  hover,
  setHover,
}: {
  model: RatioModel;
  from: number;
  to: number;
  hover: number | null;
  setHover: (index: number | null) => void;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  // Desktop: plot tops/bottoms align with the ratio chart — the
  // wrapper margin absorbs the taller ratio-card header and this
  // chart gives the same 32px back in height.
  const height = width > 0 && width < 460 ? 262 : isDesktop ? 292 : 300;

  const { geom, linePath, areaPath } = useMemo(() => {
    if (width <= 0) return { geom: null, linePath: "", areaPath: "" };
    const plotL = 38;
    const plotR = width - 8;
    const plotT = 10;
    const plotB = height - 26;
    const geom: ChartGeom = {
      width,
      height,
      plotL,
      plotR,
      plotT,
      plotB,
      x: (i) => plotL + ((i - from) / Math.max(1, to - 1 - from)) * (plotR - plotL),
      y: (v) => plotT + (1 - Math.min(100, Math.max(0, v)) / 100) * (plotB - plotT),
    };
    const buckets = Math.max(120, Math.floor((plotR - plotL) / 2));
    const idx = downsampleIdx(model.pct, from, to, buckets);
    const linePath = idx
      .map((i, k) => `${k === 0 ? "M" : "L"}${geom.x(i).toFixed(1)},${geom.y(model.pct[i] ?? 0).toFixed(1)}`)
      .join("");
    const first = idx[0];
    const lastI = idx[idx.length - 1];
    const areaPath =
      first != null && lastI != null
        ? `${linePath}L${geom.x(lastI).toFixed(1)},${geom.plotB}L${geom.x(first).toFixed(1)},${geom.plotB}Z`
        : "";
    return { geom, linePath, areaPath };
  }, [model, from, to, width, height]);

  const hoverHandlers = useChartHover(from, to, geom, setHover);

  return (
    <div ref={ref} className="srx-chart relative touch-pan-y select-none">
      {geom ? (
        <>
          <svg
            width={width}
            height={height}
            className="block touch-pan-y select-none"
            role="img"
            aria-label={`5 年滚动分位走势（日线收盘）：最近收盘分位 ${fmt(model.pct[model.pct.length - 1] ?? 0, 1)}%（${model.dates[model.dates.length - 1] ?? ""}），买点线 5%，卖点线 99%`}
          >
            {[0, 20, 40, 60, 80, 100].map((v) => (
              <g key={v}>
                <line x1={geom.plotL} y1={geom.y(v)} x2={geom.plotR} y2={geom.y(v)} stroke="var(--srx-grid)" strokeWidth={1} />
                <text x={geom.plotL - 6} y={geom.y(v) + 3.5} textAnchor="end" fontSize={11} fill="var(--srx-axis)">
                  {v}%
                </text>
              </g>
            ))}
            <rect
              x={geom.plotL}
              y={geom.y(BUY_PCT)}
              width={geom.plotR - geom.plotL}
              height={geom.plotB - geom.y(BUY_PCT)}
              fill="var(--srx-down)"
              opacity={0.07}
            />
            <path d={areaPath} fill="var(--srx-blue-fill)" stroke="none" />
            <line x1={geom.plotL} y1={geom.y(SELL_PCT)} x2={geom.plotR} y2={geom.y(SELL_PCT)} stroke="var(--srx-up)" strokeWidth={1.3} strokeDasharray="5 4" opacity={0.9} />
            <line x1={geom.plotL} y1={geom.y(BUY_PCT)} x2={geom.plotR} y2={geom.y(BUY_PCT)} stroke="var(--srx-down)" strokeWidth={1.3} strokeDasharray="5 4" opacity={0.9} />
            <text x={geom.plotL + 4} y={geom.y(SELL_PCT) + 14} fontSize={11} fill="var(--srx-dim)">
              卖点 99%
            </text>
            <text x={geom.plotL + 4} y={geom.y(BUY_PCT) - 6} fontSize={11} fill="var(--srx-dim)">
              买点 5%
            </text>
            <path d={linePath} fill="none" stroke="var(--srx-blue)" strokeWidth={1.8} strokeLinejoin="round" />
            {hover != null && hover >= from && hover < to ? (
              <g>
                <line x1={geom.x(hover)} y1={geom.plotT} x2={geom.x(hover)} y2={geom.plotB} stroke="var(--srx-faint)" strokeWidth={1} strokeDasharray="3 3" />
                <circle cx={geom.x(hover)} cy={geom.y(model.pct[hover] ?? 0)} r={4} fill="var(--srx-blue)" stroke="#fff" strokeWidth={1.5} />
              </g>
            ) : null}
            <XTicks model={model} from={from} to={to} geom={geom} />
            <rect x={0} y={0} width={width} height={height} fill="transparent" {...hoverHandlers} />
          </svg>
          <HoverTip model={model} index={hover != null && hover >= from && hover < to ? hover : null} geom={geom} />
        </>
      ) : (
        <div style={{ height }} aria-hidden />
      )}
    </div>
  );
});

function LegendSwatch({ color, dashed, dot }: { color: string; dashed?: boolean; dot?: boolean }) {
  if (dot) {
    return <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full align-[-1px]" style={{ background: color }} />;
  }
  return (
    <span
      aria-hidden
      className={`inline-block w-4 align-middle ${dashed ? "border-t-2 border-dashed" : "border-t-2"}`}
      style={{ borderColor: color }}
    />
  );
}


// 创业板指走势 (2026-12-30, owner: 也开发创业板走势图，和现在
// 一样的风格）: same white-card / blue-line / grid / legend /
// range-switch language as 比价走势， full row under the dual
// charts. Line = daily closes; labels = intraday extremes from
// the server anchors (1240/585/4038/1185/3576/1483/4380) plus
// the live 现在 point.
const ChinextChart = memo(function ChinextChart({
  model,
  anchors,
  from,
  to,
}: {
  model: RatioModel;
  anchors: { date: string; kind: "high" | "low"; extreme: number }[];
  from: number;
  to: number;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = width > 0 && width < 460 ? 310 : 348;

  const shownAnchors = useMemo(
    () =>
      anchors
        .map((a) => ({ ...a, index: model.dates.indexOf(a.date) }))
        .filter((a) => a.index >= from && a.index < to),
    [anchors, model, from, to],
  );
  const nowIdx = model.dates.length - 1;
  const nowValue = model.chinext[nowIdx] ?? 0;

  // Cycle segments between intraday extremes (owner screenshot
  // 2026-12-30): top % row, red/green background bands, dashed
  // turning lines, red-up / green-down line. Segment % uses the
  // rounded extremes (-53% / +590% / -71% / +202% / -59% /
  // +195%); the current segment % sits at the 现在 point.
  const segments = useMemo(() => {
    type Bound = { index: number; value: number; hidden?: boolean; now?: boolean };
    const bounds: Bound[] = [];
    if (from > 0) bounds.push({ index: from, value: model.chinext[from] ?? 0, hidden: true });
    for (const a of shownAnchors) bounds.push({ index: a.index, value: Math.round(a.extreme) });
    bounds.push({ index: nowIdx, value: Math.round(nowValue), now: true });
    const segs: {
      fromIdx: number;
      toIdx: number;
      up: boolean;
      pct: number;
      current: boolean;
    }[] = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
      const a = bounds[i];
      const b = bounds[i + 1];
      if (!a || !b || a.value <= 0) continue;
      segs.push({
        fromIdx: a.index,
        toIdx: b.index,
        up: b.value >= a.value,
        pct: (b.value / a.value - 1) * 100,
        current: b.now === true,
      });
    }
    return segs;
  }, [model, shownAnchors, from, nowIdx, nowValue]);

  const { geom, ticks, segPaths } = useMemo(() => {
    if (width <= 0) return { geom: null, ticks: [] as number[], segPaths: [] as { d: string; up: boolean }[] };
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i < to; i++) {
      const v = model.chinext[i] ?? 0;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    for (const a of shownAnchors) {
      if (a.extreme < lo) lo = a.extreme;
      if (a.extreme > hi) hi = a.extreme;
    }
    const step = hi - lo > 2600 ? 1000 : hi - lo > 1300 ? 500 : 250;
    const yMin = Math.max(0, Math.floor((lo - step * 0.3) / step) * step);
    const yMax = Math.ceil((hi + step * 0.3) / step) * step;
    const ticks: number[] = [];
    for (let v = yMin; v <= yMax + 1e-9; v += step) ticks.push(v);
    const plotL = 44;
    const plotR = width - 8;
    const plotT = 34;
    const plotB = height - 26;
    const geom: ChartGeom = {
      width,
      height,
      plotL,
      plotR,
      plotT,
      plotB,
      x: (i) => plotL + ((i - from) / Math.max(1, to - 1 - from)) * (plotR - plotL),
      y: (v) => plotT + (1 - (v - yMin) / (yMax - yMin)) * (plotB - plotT),
    };
    const buckets = Math.max(160, Math.floor((plotR - plotL) / 2));
    const segPaths: { d: string; up: boolean }[] = [];
    const firstSeg = segments[0];
    if (firstSeg && firstSeg.fromIdx > from) {
      // Pre-first-anchor stretch takes the first segment colour.
      const idx = downsampleIdx(model.chinext, from, firstSeg.fromIdx + 1, buckets);
      segPaths.push({
        d: idx.map((i, k) => `${k === 0 ? "M" : "L"}${geom.x(i).toFixed(1)},${geom.y(model.chinext[i] ?? 0).toFixed(1)}`).join(""),
        up: firstSeg.up,
      });
    }
    for (const seg of segments) {
      const idx = downsampleIdx(model.chinext, seg.fromIdx, seg.toIdx + 1, buckets);
      segPaths.push({
        d: idx.map((i, k) => `${k === 0 ? "M" : "L"}${geom.x(i).toFixed(1)},${geom.y(model.chinext[i] ?? 0).toFixed(1)}`).join(""),
        up: seg.up,
      });
    }
    return { geom, ticks, segPaths };
  }, [model, shownAnchors, segments, from, to, width, height]);

  const hoverHandlers = useChartHover(from, to, geom, setHover);
  const currentSeg = segments[segments.length - 1];

  return (
    <div ref={ref} className="srx-chart relative touch-pan-y select-none">
      {geom ? (
        <>
          <svg
            width={width}
            height={height}
            className="block touch-pan-y select-none"
            role="img"
            aria-label={`创业板指走势：盘中极值 ${shownAnchors.map((a) => `${Math.round(a.extreme)}（${a.date}）`).join("、")}，最近收盘 ${fmt(nowValue, 2)}（${model.dates[model.dates.length - 1] ?? ""}）`}
          >
            <SegmentBands geom={geom} segments={segments} width={width} />
            {ticks.map((v) => (
              <g key={v}>
                <line x1={geom.plotL} y1={geom.y(v)} x2={geom.plotR} y2={geom.y(v)} stroke="var(--srx-grid)" strokeWidth={1} />
                <text x={geom.plotL - 6} y={geom.y(v) + 3.5} textAnchor="end" fontSize={11} fill="var(--srx-axis)">
                  {fmt(v, 0)}
                </text>
              </g>
            ))}
            {segPaths.map((seg, i) => (
              <path
                key={i}
                d={seg.d}
                fill="none"
                stroke="var(--srx-blue)"
                strokeWidth={1.8}
                strokeLinejoin="round"
              />
            ))}
            {shownAnchors.map((a, ai) => {
              const cx = geom.x(a.index);
              const cy = geom.y(a.extreme);
              const color = a.kind === "high" ? "var(--srx-blue)" : "var(--srx-down)";
              const w = width < 460 ? 58 : 70;
              const h = width < 460 ? 32 : 36;
              let boxX = cx - w / 2;
              let boxY = a.kind === "high" ? cy - h - 12 : cy + 12;
              if (ai === 0 && cx < geom.plotL + 110) {
                boxX = cx + 8;
                boxY = cy - h - 10;
              } else if (ai === 1 && cx < geom.plotL + 150) {
                boxX = cx + 8;
                boxY = cy - 14;
              } else {
                if (width < 460 && a.kind === "high") boxX = cx - w + 4;
                if (width < 460 && a.kind === "low") boxX = cx - 6;
                if (boxY < geom.plotT + 2) {
                  // Top-edge high (4,380): tuck left and just
                  // below the point, clear of the 现在 box which
                  // sits lower-left of the last point.
                  boxX = cx - w - 16;
                  boxY = width < 460 ? cy + 14 : cy - 8;
                }
                if (boxY + h > geom.plotB - 2) boxY = cy - h - 12;
              }
              boxX = Math.min(Math.max(boxX, geom.plotL), geom.plotR - w);
              boxY = Math.min(Math.max(boxY, geom.plotT + 2), geom.plotB - h - 2);
              return (
                <g key={a.date}>
                  <circle cx={cx} cy={cy} r={3.6} fill={color} stroke="#fff" strokeWidth={1.2} />
                  <ExtremeTag
                    cx={cx}
                    cy={cy}
                    boxX={boxX}
                    boxY={boxY}
                    w={w}
                    h={h}
                    color={color}
                    valueText={fmt(Math.round(a.extreme), 0)}
                    dateText={a.date.replaceAll("-", "/")}
                    valueSize={width < 460 ? 13 : 15}
                    dateSize={width < 460 ? 8.5 : 10}
                  />
                </g>
              );
            })}
            {nowIdx >= from && nowIdx < to ? (
              <g>
                <circle cx={geom.x(nowIdx)} cy={geom.y(nowValue)} r={4.5} fill={currentSeg?.up ? "var(--srx-blue)" : "var(--srx-down)"} stroke="#fff" strokeWidth={1.5} />
                <ExtremeTag
                  cx={geom.x(nowIdx)}
                  cy={geom.y(nowValue)}
                  // Left and down from the last point, clear of
                  // the 4,380 box above it (owner screenshot
                  // 2026-12-30: -50% / 2,195 box pressed on it).
                  boxX={Math.max(
                    geom.plotL,
                    geom.x(nowIdx) - (width < 460 ? 82 : 88),
                  )}
                  boxY={Math.min(
                    Math.max(
                      geom.y(nowValue) - (width < 460 ? 22 : 30),
                      geom.plotT + 2,
                    ),
                    geom.plotB - (width < 460 ? 46 : 52),
                  )}
                  w={width < 460 ? 66 : 72}
                  h={width < 460 ? 44 : 50}
                  color={currentSeg?.up ? "var(--srx-blue)" : "var(--srx-down)"}
                  extraText={currentSeg ? `${signed(Math.round(currentSeg.pct), 0)}%` : undefined}
                  valueText={fmt(Math.round(nowValue), 0)}
                  dateText={`${model.dates[nowIdx]?.replaceAll("-", "/")}`}
                  valueSize={width < 460 ? 13.5 : 15}
                  dateSize={width < 460 ? 8.5 : 10}
                />
              </g>
            ) : null}
            {hover != null && hover >= from && hover < to ? (
              <g>
                <line x1={geom.x(hover)} y1={geom.plotT} x2={geom.x(hover)} y2={geom.plotB} stroke="var(--srx-faint)" strokeWidth={1} strokeDasharray="3 3" />
                <circle cx={geom.x(hover)} cy={geom.y(model.chinext[hover] ?? 0)} r={4} fill="var(--srx-blue)" stroke="#fff" strokeWidth={1.5} />
              </g>
            ) : null}
            <XTicks model={model} from={from} to={to} geom={geom} />
            <rect x={0} y={0} width={width} height={height} fill="transparent" {...hoverHandlers} />
          </svg>
          {hover != null && hover >= from && hover < to ? (
            <div
              aria-hidden
              className="pointer-events-none absolute top-1 z-10 whitespace-nowrap rounded-lg bg-[#111827]/95 px-3 py-2 text-[12px] leading-[1.55] text-white shadow-lg"
              style={{
                left: geom.x(hover) > geom.width * 0.62 ? undefined : Math.min(geom.x(hover) + 12, geom.width - 8),
                right: geom.x(hover) > geom.width * 0.62 ? Math.max(8, geom.width - geom.x(hover) + 12) : undefined,
              }}
            >
              <div className="font-bold">{model.dates[hover]}</div>
              <div className="tabular-nums">创业板指 {fmt(model.chinext[hover] ?? 0, 2)}</div>
            </div>
          ) : null}
        </>
      ) : (
        <div style={{ height }} aria-hidden />
      )}
    </div>
  );
});

function ChinextChartSection({
  model,
  anchors,
  dataDate,
  cx,
  cxDay,
}: {
  model: RatioModel;
  anchors: { date: string; kind: "high" | "low"; extreme: number }[];
  dataDate: string;
  cx: number | null;
  cxDay: number | null;
}) {
  const [range, setRange] = useState<RatioRange>("all");
  const total = model.dates.length;
  const from = useMemo(() => {
    if (range === "all") return 0;
    const years = range === "5y" ? 5 : 10;
    const lastDate = model.dates[model.dates.length - 1] ?? "";
    const cutoff = `${Number(lastDate.slice(0, 4)) - years}${lastDate.slice(4)}`;
    const idx = model.dates.findIndex((d) => d >= cutoff);
    return idx === -1 ? 0 : idx;
  }, [model, range]);
  const signColor =
    cxDay == null || cxDay === 0
      ? "var(--srx-text)"
      : cxDay > 0
        ? "var(--srx-up)"
        : "var(--srx-down)";
  return (
    <section className="srx-card mt-4 p-4 min-[640px]:p-5" aria-label="创业板指走势">
      <div className="flex flex-wrap items-baseline gap-x-2.5">
        <h4 className="text-[16px] font-bold">创业板指走势</h4>
        <p className="text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
          截至 {dataDate} · 创业板指 {cx != null ? fmt(cx, 2) : "—"}
        </p>
      </div>
      <p className="text-[12px] leading-relaxed text-[var(--srx-dim)]">
        蓝线 = 创业板指日线收盘 · 蓝/绿带 = 每轮涨跌段 · 顶部为段涨跌幅 · 标注为盘中极值
      </p>
      <div className="mt-2.5 flex items-center gap-4">
        <span className="text-[19px] font-bold leading-none tabular-nums" style={{ color: signColor }}>
          {cx != null ? fmt(cx, 2) : "—"}
        </span>
        <div role="radiogroup" aria-label="创业板指图表时间范围" className="flex shrink-0 rounded-full bg-[var(--srx-seg-bg)] p-1">
          {(
            [
              ["5y", "近5年"],
              ["10y", "近10年"],
              ["all", "全部"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={range === value}
              aria-label={`创业板指图表范围${label}`}
              onClick={() => setRange(value)}
              className={`h-8 min-h-0 whitespace-nowrap rounded-full px-3.5 text-[13px] leading-none ${
                range === value
                  ? "bg-[var(--srx-seg-active)] font-bold text-[var(--srx-text)] shadow-[0_1px_4px_rgb(17_24_39/0.14)]"
                  : "font-medium text-[var(--srx-dim)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-2">
        <ChinextChart model={model} anchors={anchors} from={from} to={total} />
      </div>
      <p className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--srx-dim)]">
        <span><LegendSwatch color="var(--srx-blue)" /> 上涨段</span>
        <span><LegendSwatch color="var(--srx-down)" /> 下跌段</span>
        <span><LegendSwatch color="var(--srx-text)" dot /> 盘中极值</span>
        <span className="text-[var(--srx-faint)]">鼠标悬停看某天点位</span>
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function StyleRatioOverviewInner({
  chinext,
  dividend,
  markets,
  onClose,
}: {
  chinext: LiveQuote | undefined;
  dividend: LiveQuote | undefined;
  markets: LiveData["markets"] | undefined;
  onClose: () => void;
}) {
  const [seed] = useState(readSrSeed);
  const [range, setRangeState] = useState<RatioRange>(() => readUiState().ratioRange ?? "all");
  const setRange = (next: RatioRange) => {
    patchUiState({ ratioRange: next });
    setRangeState(next);
    setHover(null);
  };
  const [hover, setHover] = useState<number | null>(null);
  const [btRange, setBtRange] = useState<"all" | "5y">("all");
  const q = useQuery({
    ...styleRatioOverviewQuery,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
    notifyOnChangeProps: ["data", "error"],
    gcTime: 30 * 60_000,
    initialData: seed?.data,
    initialDataUpdatedAt: seed?.at,
  });
  const qData = q.data;
  const qUpdatedAt = q.dataUpdatedAt;
  useEffect(() => {
    if (qData && qData.points.length > 100 && qUpdatedAt > 0) {
      writeSrSeed(qUpdatedAt, qData);
    }
  }, [qData, qUpdatedAt]);

  const rootRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleCloseRef = useRef<() => void>(() => {});
  const restoringScrollRef = useRef(false);
  const scrollSaveTimerRef = useRef<number | null>(null);
  // In-flow scrolling (2026-12-30, owner: 往下划不动了): the
  // overview used to be a portal'd fixed inset-0 overlay with its
  // own overflow-y-auto scroller plus a body overflow lock. On
  // the owner's iPhone that nested fixed scroller stopped taking
  // vertical swipes entirely. It now renders in flow inside the
  // SDK main scroller — the one container every other page
  // scrolls with — replacing the workbench content. No nested
  // scroller, no body lock. Saved position is relative to the
  // overview's own top inside that scroller.
  const mainScroller = (): HTMLElement | null =>
    rootRef.current?.closest<HTMLElement>("[data-generated-space-root]") ?? null;
  const rootOffset = (): number => {
    const root = rootRef.current;
    const scroller = mainScroller();
    if (!root) return 0;
    if (!scroller) return root.getBoundingClientRect().top + window.scrollY;
    return root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  };
  const currentRatioScroll = (): number => {
    const scroller = mainScroller();
    const top = scroller ? scroller.scrollTop : window.scrollY;
    return Math.max(0, top - rootOffset());
  };
  const handleScroll = () => {
    if (restoringScrollRef.current || scrollSaveTimerRef.current !== null) return;
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = null;
      if (!restoringScrollRef.current && rootRef.current) {
        saveRatioScroll(currentRatioScroll());
      }
    }, 120);
  };
  const handleClose = () => {
    if (rootRef.current) saveRatioScroll(currentRatioScroll());
    onCloseRef.current();
  };
  handleCloseRef.current = handleClose;
  useLayoutEffect(() => {
    const target = readUiState().ratioScroll ?? 0;
    const scroller = mainScroller();
    const offset = rootOffset();
    let cancelRestore: (() => void) | undefined;
    if (target > 0) {
      restoringScrollRef.current = true;
      cancelRestore = restoreScrollPosition(offset + target, () => mainScroller(), () => {
        restoringScrollRef.current = false;
      });
    } else if (scroller) {
      scroller.scrollTop = offset;
    } else {
      window.scrollTo(0, offset);
    }
    const saveOnHide = () => {
      if (!restoringScrollRef.current && rootRef.current) {
        saveRatioScroll(currentRatioScroll());
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveOnHide();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", saveOnHide);
    scroller?.addEventListener("scroll", handleScroll, { passive: true });
    if (!scroller) window.addEventListener("scroll", handleScroll, { passive: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelRestore?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", saveOnHide);
      scroller?.removeEventListener("scroll", handleScroll);
      window.removeEventListener("scroll", handleScroll);
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      document.removeEventListener("keydown", onKey);
    };
    // Mount only: live ticks must never touch scroll position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pair = styleRatioPair(chinext, dividend, markets);
  const data = q.data;
  const basePoints = data?.points;
  const printIso =
    chinext && dividend
      ? chinext.quoteTime < dividend.quoteTime
        ? chinext.quoteTime
        : dividend.quoteTime
      : (chinext?.quoteTime ?? dividend?.quoteTime ?? "");
  const quoteDate = printIso ? bjDateText(printIso) : bjToday();

  // Zero-perceived-refresh: the model (and every chart, segment
  // and backtest derived from it) depends ONLY on the daily
  // history, whose identity stabilizeOverview freezes across
  // identical refetches. A 15s tick changes only the text numbers
  // below — ratio/pct/distances via liveRatioStats over the
  // frozen model, leg prices straight from the quote.
  const ratioPrint = pair.ratio != null ? Math.round(pair.ratio * 10000) / 10000 : null;
  const cxLive = chinext?.price ?? null;
  const pairConsistent = pair.consistent;
  const points = basePoints ?? EMPTY_POINTS;
  const model = useMemo(() => buildRatioModel(points), [points]);
  const liveStats = useMemo(
    () =>
      model && pairConsistent && ratioPrint != null
        ? liveRatioStats(model, ratioPrint, quoteDate)
        : null,
    [model, pairConsistent, ratioPrint, quoteDate],
  );

  const lastPoint = points[points.length - 1];
  const modelLastDate = model?.dates[model.dates.length - 1] ?? lastPoint?.d ?? "";
  // Day-change base: yesterday's close — the history tail when
  // today isn't in history yet, the prior bar when it is.
  const prevPoint =
    quoteDate > modelLastDate ? lastPoint : points[points.length - 2];
  const dataDate =
    pairConsistent && quoteDate > modelLastDate ? quoteDate : modelLastDate || quoteDate;
  const cx = pairConsistent && cxLive != null ? cxLive : (lastPoint?.c ?? null);
  const dv = pairConsistent && dividend ? dividend.price : (lastPoint?.v ?? null);
  const ratio = liveStats
    ? ratioPrint
    : model
      ? (model.ratios[model.ratios.length - 1] ?? null)
      : ratioPrint;
  const pctNow = liveStats
    ? liveStats.pct
    : model
      ? (model.pct[model.pct.length - 1] ?? null)
      : null;
  const q5Now = liveStats ? liveStats.q5 : model ? model.q5[model.q5.length - 1] : null;
  const q99Now = liveStats ? liveStats.q99 : model ? model.q99[model.q99.length - 1] : null;
  const fullPct = liveStats?.fullPct ?? model?.fullPct ?? 0;
  const histMin = liveStats?.histMin ?? model?.histMin;
  const histMax = liveStats?.histMax ?? model?.histMax;
  const median = liveStats?.median ?? model?.median ?? 0;
  const winMin = liveStats?.winMin ?? model?.winMin;
  const winMax = liveStats?.winMax ?? model?.winMax;
  const winCount = liveStats?.winCount ?? model?.winCount ?? 0;
  const distBuy = ratio != null && q5Now != null && ratio > 0 ? (q5Now / ratio - 1) * 100 : null;
  const distSell = ratio != null && q99Now != null && ratio > 0 ? (q99Now / ratio - 1) * 100 : null;
  // Owner's fixed zones (2026-12-30): 0.30 买入 / 0.68 卖出，
  // shown as two lines under the conclusion card in the old
  // screenshot's form — 还差多少比值 + 创业板约多少点 (dividend
  // leg held at its current print). Not drawn on the chart.
  const zoneBuyDiff = ratio != null ? ratio - 0.3 : null;
  const zoneSellDiff = ratio != null ? 0.68 - ratio : null;
  const zoneBuyPoints = dv != null ? 0.3 * dv : null;
  const zoneSellPoints = dv != null ? 0.68 * dv : null;
  const dayPct = (cur: number | null, prev: number | undefined) =>
    cur != null && prev != null && prev > 0 ? (cur / prev - 1) * 100 : null;
  const ratioDay = ratio != null && prevPoint && prevPoint.v > 0 ? (ratio / (prevPoint.c / prevPoint.v) - 1) * 100 : null;
  const cxDay = dayPct(cx, prevPoint?.c);
  const dvDay = dayPct(dv, prevPoint?.v);
  const signColor = (v: number | null) =>
    v == null || v === 0 ? "var(--srx-text)" : v > 0 ? "var(--srx-up)" : "var(--srx-down)";

  // Conclusion per the reference discipline.
  const holding = model?.holding ?? "dividend";
  const needBuy = pctNow != null && pctNow <= BUY_PCT && holding === "dividend";
  const needSell = pctNow != null && pctNow >= SELL_PCT && holding === "chinext";
  const zoneLabel = pctNow == null ? "—" : pctNow <= BUY_PCT ? "买点区" : pctNow >= SELL_PCT ? "卖点区" : "中性区间";
  const title = needBuy
    ? "买点 · 切到创业板"
    : needSell
      ? "卖点 · 卖回中证红利"
      : holding === "chinext"
        ? "中性 · 继续持有创业板"
        : "中性 · 继续持有中证红利";
  const pctText = pctNow != null ? fmt(pctNow, 1) : "—";
  const desc = needBuy
    ? `5 年滚动分位 ${pctText}%，已到「≤5% 切创业板」的买点 → 按纪律切到创业板。`
    : needSell
      ? `5 年滚动分位 ${pctText}%，已到「≥99% 卖回红利」的卖点 → 按纪律卖回中证红利。`
      : holding === "chinext"
        ? `5 年滚动分位 ${pctText}%，落在 5% ~ 99% 的中性区间：没到「≥99% 卖回红利」的卖点 → 按纪律不动，继续持有创业板。`
        : `5 年滚动分位 ${pctText}%，落在 5% ~ 99% 的中性区间：没到「≤5% 切创业板」的买点，也没到「≥99% 卖回红利」的卖点 → 按纪律不动，继续持有中证红利。`;
  const statusLine = model
    ? `当前状态自 ${model.stateSince} 起 · ${
        holding === "dividend"
          ? "等分位 ≤ 5% 切创业板，或 ≥ 99% 才需要动"
          : "等分位 ≥ 99% 卖回红利才需要动"
      }`
    : "";

  // Range slice (both charts together; discipline/stats stay full).
  const total = model?.dates.length ?? 0;
  const rangeFrom = useMemo(() => {
    if (!model || range === "all") return 0;
    const years = range === "5y" ? 5 : 10;
    const lastDate = model.dates[model.dates.length - 1] ?? "";
    const cutoff = `${Number(lastDate.slice(0, 4)) - years}${lastDate.slice(4)}`;
    const idx = model.dates.findIndex((d) => d >= cutoff);
    return idx === -1 ? 0 : idx;
  }, [model, range]);

  // Switch segments （持有至/交易日/本段涨跌）: signal-day close
  // boundaries, held asset to the next signal (or today).
  const segments = useMemo(() => {
    if (!model) return [];
    const endIdx = model.dates.length - 1;
    return model.switches.map((sw, k) => {
      const next = model.switches[k + 1];
      const toIdx = next ? next.index : endIdx;
      const asset = sw.action === "buy" ? model.chinext : model.dividend;
      const from = asset[sw.index] ?? 0;
      const to = asset[toIdx] ?? 0;
      return {
        ...sw,
        holdTo: next ? next.date : null,
        tradingDays: toIdx - sw.index,
        segPct: from > 0 ? (to / from - 1) * 100 : null,
      };
    });
  }, [model]);
  // Strategy backtest （全部 = 分位就绪次日起 / 近5年）: daily
  // equity replay, signal takes effect at the next trading
  // day's close (replicates the reference +469.1% / +16.46% /
  // -36.6% at 2026-12-25), price indices, no costs.
  const backtest = useMemo(() => {
    if (!model) return null;
    const endIdx = model.dates.length - 1;
    const endDate = model.dates[endIdx] ?? "";
    let startIdx = WINDOW; // first day after the window fills
    if (btRange === "5y") {
      const cutoff = `${Number(endDate.slice(0, 4)) - 5}${endDate.slice(4)}`;
      const found = model.dates.findIndex((d) => d >= cutoff);
      startIdx = found === -1 ? WINDOW : Math.max(WINDOW, found);
    }
    const startDate = model.dates[startIdx] ?? "";
    const years =
      (Date.parse(`${endDate}T00:00:00+08:00`) - Date.parse(`${startDate}T00:00:00+08:00`)) /
      (365.25 * 86_400_000);
    const signalAt = new Map(model.switches.map((sw) => [sw.index, sw.action]));
    let holding: "dividend" | "chinext" = "dividend";
    for (const sw of model.switches) {
      if (sw.index + 1 <= startIdx) holding = sw.action === "buy" ? "chinext" : "dividend";
    }
    let equity = 1;
    let peak = 1;
    let maxDd = 0;
    let switchCount = 0;
    for (let i = startIdx + 1; i <= endIdx; i++) {
      const asset = holding === "chinext" ? model.chinext : model.dividend;
      const prev = asset[i - 1] ?? 0;
      const cur = asset[i] ?? 0;
      if (prev > 0) equity *= cur / prev;
      if (equity > peak) peak = equity;
      maxDd = Math.min(maxDd, equity / peak - 1);
      const signal = signalAt.get(i - 1);
      if (signal) {
        holding = signal === "buy" ? "chinext" : "dividend";
        if (i - 1 > startIdx) switchCount += 1;
      }
    }
    const row = (cum: number, dd: number) => ({
      cum: cum * 100,
      ann: years > 0 ? (Math.pow(1 + cum, 1 / years) - 1) * 100 : 0,
      maxDd: dd * 100,
    });
    const holdRow = (asset: number[]) => {
      const from = asset[startIdx] ?? 0;
      const to = asset[endIdx] ?? 0;
      let pk = from;
      let dd = 0;
      for (let i = startIdx; i <= endIdx; i++) {
        const v = asset[i] ?? 0;
        if (v > pk) pk = v;
        if (pk > 0) dd = Math.min(dd, v / pk - 1);
      }
      return { ...row(from > 0 ? to / from - 1 : 0, dd), from, peak: pk, ddRaw: dd };
    };
    return {
      startDate,
      endDate,
      years,
      switchCount,
      strategy: row(equity - 1, maxDd),
      chinext: holdRow(model.chinext),
      dividend: holdRow(model.dividend),
      // Raw state for the live text overlay below.
      raw: { equity, peak, maxDd },
    };
  }, [model, btRange]);

  // Live text overlay for the two tables: the open segment and
  // the backtest end values roll with today's print; the frozen
  // history rows underneath never rebuild. Only when today's
  // print is newer than the history tail (intraday); once the
  // daily bar lands, history carries the same numbers.
  const liveTail = useMemo(
    () =>
      liveStats && quoteDate > modelLastDate && cx != null && dv != null
        ? { cx, dv }
        : null,
    [liveStats, quoteDate, modelLastDate, cx, dv],
  );
  const segmentsLive = useMemo(() => {
    if (!model || !liveTail || segments.length === 0) return segments;
    const last = segments[segments.length - 1];
    if (!last || last.holdTo != null) return segments;
    const asset = last.action === "buy" ? model.chinext : model.dividend;
    const from = asset[last.index] ?? 0;
    const to = last.action === "buy" ? liveTail.cx : liveTail.dv;
    return [
      ...segments.slice(0, -1),
      {
        ...last,
        tradingDays: last.tradingDays + 1,
        segPct: from > 0 ? (to / from - 1) * 100 : last.segPct,
      },
    ];
  }, [model, segments, liveTail]);
  const backtestLive = useMemo(() => {
    if (!model || !backtest || !liveTail) return backtest;
    const years =
      (Date.parse(`${quoteDate}T00:00:00+08:00`) -
        Date.parse(`${backtest.startDate}T00:00:00+08:00`)) /
      (365.25 * 86_400_000);
    const row = (cum: number, dd: number) => ({
      cum: cum * 100,
      ann: years > 0 ? (Math.pow(1 + cum, 1 / years) - 1) * 100 : 0,
      maxDd: dd * 100,
    });
    const heldLive = holding === "chinext" ? liveTail.cx : liveTail.dv;
    const heldLast =
      (holding === "chinext" ? model.chinext : model.dividend)[
        model.dates.length - 1
      ] ?? 0;
    const equity =
      heldLast > 0 ? backtest.raw.equity * (heldLive / heldLast) : backtest.raw.equity;
    const peak = Math.max(backtest.raw.peak, equity);
    const holdLive = (
      base: { from: number; peak: number; ddRaw: number },
      live: number,
    ) => {
      const pk = Math.max(base.peak, live);
      const dd = Math.min(base.ddRaw, pk > 0 ? live / pk - 1 : 0);
      return {
        ...row(base.from > 0 ? live / base.from - 1 : 0, dd),
        from: base.from,
        peak: pk,
        ddRaw: dd,
      };
    };
    return {
      ...backtest,
      endDate: quoteDate,
      years,
      strategy: row(equity - 1, Math.min(backtest.raw.maxDd, equity / peak - 1)),
      chinext: holdLive(backtest.chinext, liveTail.cx),
      dividend: holdLive(backtest.dividend, liveTail.dv),
    };
  }, [model, backtest, liveTail, quoteDate, holding]);

  const historyError = data?.error || (q.isError ? "历史数据拉取失败" : "");

  return (
    <div className="wb1">
      <div
        ref={rootRef}
        className="srx relative -mx-[18px] -mb-14 min-h-[100dvh] bg-[var(--srx-bg)] text-[var(--srx-text)] max-[400px]:-mx-3.5 min-[820px]:-mx-7 min-[820px]:-mb-[72px]"
        role="region"
        aria-label="创业板 / 中证红利比值总览"
      >
        <div className="mx-auto w-full max-w-[1440px] px-3 pb-10 pt-2 min-[640px]:px-5 lg:px-8">
          {/* header */}
          {/* Solid ground, no backdrop-blur (2026-12-30, owner:
              页面还是有刷新）: a blurred sticky bar over scrolling
              charts repaints/flickers on iOS every live tick. */}
          <div className="sticky top-0 z-20 -mx-3 flex items-center bg-[color-mix(in_srgb,var(--srx-bg)_96%,transparent)] px-3 py-2 min-[640px]:-mx-5 min-[640px]:px-5 lg:-mx-8 lg:px-8">
            <button
              type="button"
              onClick={handleClose}
              aria-label="返回交易工作台"
              className="flex min-h-11 items-center gap-1 rounded-full pr-3 text-[16px] font-medium text-[var(--srx-text)]"
            >
              <span aria-hidden className="text-[22px] leading-none">‹</span> 返回
            </button>
            <h2 className="flex-1 text-center text-[17px] font-bold">比值总览</h2>
            <span aria-hidden className="w-[64px]" />
          </div>

          {q.isPending && !model ? (
            <div className="wb-skeleton mt-3 h-[520px]" aria-label="正在加载比值历史数据" />
          ) : !model ? (
            <div className="srx-card mt-3 px-5 py-10 text-center">
              <p className="text-[15px] font-semibold">比值历史数据暂时没取到</p>
              <p className="mx-auto mt-2 max-w-[420px] text-[13px] leading-relaxed text-[var(--srx-dim)]">
                {historyError ? `源站返回：${historyError}。` : ""}
                恢复后自动补上，不编造数值。
              </p>
              <button
                type="button"
                onClick={() => void q.refetch()}
                className="mt-4 min-h-11 rounded-full bg-[#2563eb] px-5 text-[14px] font-semibold text-white"
              >
                重新加载
              </button>
            </div>
          ) : (
            <>
              {/* 结论卡 */}
              <section
                aria-label="按纪律今天该做什么"
                className="mt-3 rounded-[14px] px-5 py-5 text-[var(--srx-navy-text)] shadow-[0_10px_28px_rgb(10_23_41/0.28)] min-[640px]:px-7 min-[640px]:py-6"
                style={{ background: "linear-gradient(120deg, var(--srx-navy-a), var(--srx-navy-b))" }}
              >
                <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
                  <div className="min-w-0">
                    <p className="text-[12.5px] text-[var(--srx-navy-faint)]">
                      数据日 {dataDate} · 按纪律，今天该做什么
                    </p>
                    <h3 className="mt-1.5 text-[26px] font-extrabold leading-tight tracking-tight min-[640px]:text-[28px]">
                      {title}
                    </h3>
                    <p className="mt-2 max-w-[940px] text-[13.5px] leading-relaxed text-[var(--srx-navy-dim)]">
                      {desc}
                    </p>
                    <p className="mt-2 text-[12.5px] text-[var(--srx-navy-faint)]">{statusLine}</p>
                  </div>
                  <dl className="grid shrink-0 grid-cols-2 gap-x-10 gap-y-4 border-t border-white/10 pt-4 lg:border-t-0 lg:pt-0">
                    <div>
                      <dt className="text-[12px] text-[var(--srx-navy-faint)]">当前比值</dt>
                      <dd className="mt-0.5 text-[22px] font-bold leading-none tabular-nums">
                        {ratio != null ? fmt(ratio, 4) : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[12px] text-[var(--srx-navy-faint)]">5 年滚动分位</dt>
                      <dd className="mt-0.5 text-[22px] font-bold leading-none tabular-nums">{pctText}%</dd>
                    </div>
                    <div>
                      <dt className="text-[12px] text-[var(--srx-navy-faint)]">距 5% 买点（需再跌）</dt>
                      <dd
                        className="mt-0.5 text-[17px] font-bold leading-none tabular-nums"
                      >
                        {distBuy != null ? `${signed(distBuy, 1)}%` : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[12px] text-[var(--srx-navy-faint)]">距 99% 卖点（需再涨）</dt>
                      <dd
                        className="mt-0.5 text-[17px] font-bold leading-none tabular-nums"
                      >
                        {distSell != null ? `${signed(distSell, 1)}%` : "—"}
                      </dd>
                    </div>
                  </dl>
                </div>
              </section>

              {/* 0.30 买入 / 0.68 卖出区间提示 (owner 2026-12-30,
                  old-screenshot form): green buy line, red sell
                  line, ratio gap + 创业板 points at current 红利. */}
              <div
                className="srx-card mt-3 px-5 py-3.5 text-[15px] font-semibold leading-relaxed tabular-nums"
                aria-label="距 0.30 买入区与 0.68 卖出区的距离"
              >
                <p style={{ color: "var(--srx-down)" }}>
                  {zoneBuyDiff != null && zoneBuyDiff <= 0
                    ? `已进入0.30买入区（创业板约${zoneBuyPoints != null ? fmt(zoneBuyPoints, 0) : "—"}点）`
                    : `距0.30买入 还差${zoneBuyDiff != null ? fmt(zoneBuyDiff, 4) : "—"}（创业板约${zoneBuyPoints != null ? fmt(zoneBuyPoints, 0) : "—"}点）`}
                </p>
                <p style={{ color: "var(--srx-up)" }}>
                  {zoneSellDiff != null && zoneSellDiff <= 0
                    ? `已进入0.68卖出区（创业板约${zoneSellPoints != null ? fmt(zoneSellPoints, 0) : "—"}点）`
                    : `距0.68卖出 还差${zoneSellDiff != null ? fmt(zoneSellDiff, 4) : "—"}（创业板约${zoneSellPoints != null ? fmt(zoneSellPoints, 0) : "—"}点）`}
                </p>
              </div>

              {/* 四张数据卡 */}
              <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
                <article className="srx-card flex flex-col p-4 min-[640px]:p-5" aria-label="当前比值">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-[12.5px] leading-snug text-[var(--srx-dim)]">
                      <span className="min-[640px]:hidden">当前比值</span>
                      <span className="hidden min-[640px]:inline">当前比值（创业板指 ÷ 中证红利）</span>
                    </h4>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--srx-amber-bg)] px-2 py-[3px] text-[11px] font-semibold text-[var(--srx-amber-text)]">
                      全期分位 {fmt(fullPct, 1)}%
                    </span>
                  </div>
                  <div
                    className="mt-2.5 text-[26px] font-bold leading-none tabular-nums min-[640px]:text-[30px]"
                    style={{ color: signColor(ratioDay) }}
                  >
                    {ratio != null ? fmt(ratio, 4) : "—"}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                    当日 {ratioDay != null ? `${signed(ratioDay, 2)}%` : "—"} · 历史区间{" "}
                    {fmt(histMin?.value ?? 0, 4)}（{histMin?.date ?? ""}）~ {fmt(histMax?.value ?? 0, 4)}（
                    {histMax?.date ?? ""}）· 中位 {fmt(median, 4)}
                  </p>
                </article>

                <article className="srx-card flex flex-col p-4 min-[640px]:p-5" aria-label="5 年滚动分位">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-[12.5px] leading-snug text-[var(--srx-dim)]">5 年滚动分位</h4>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--srx-amber-bg)] px-2 py-[3px] text-[11px] font-semibold text-[var(--srx-amber-text)]">
                      {zoneLabel}
                    </span>
                  </div>
                  <div className="mt-2.5 text-[26px] font-bold leading-none tabular-nums min-[640px]:text-[30px]">
                    {pctText}%
                  </div>
                  {/* 温度条 1:1 参考图：青绿→浅灰→橙的柔和渐变，
                      5% / 99% 处细刻度，黑圆点白边按分位精确落位 */}
                  <div
                    aria-hidden
                    className="relative mt-3.5 h-[6px] rounded-full"
                    style={{
                      background:
                        "linear-gradient(90deg,#14b8a6 0%,#5eead4 22%,#e2e8f0 45%,#e2e8f0 68%,#fdba74 88%,#f97316 100%)",
                    }}
                  >
                    <span className="absolute top-1/2 h-[10px] w-px -translate-x-1/2 -translate-y-1/2 bg-[#64748b]/70" style={{ left: "5%" }} />
                    <span className="absolute top-1/2 h-[10px] w-px -translate-x-1/2 -translate-y-1/2 bg-[#64748b]/70" style={{ left: "99%" }} />
                    {pctNow != null ? (
                      <span
                        className="absolute top-1/2 h-[13px] w-[13px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[#111827] shadow-[0_0_0_1px_rgb(17_24_39/0.18),0_1px_3px_rgb(17_24_39/0.3)]"
                        style={{ left: `${Math.min(100, Math.max(0, pctNow))}%` }}
                      />
                    ) : null}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                    窗口 {fmt(winCount, 0)} 交易日（约 5 年）· 近 5 年比值区间{" "}
                    {fmt(winMin?.value ?? 0, 4)}（{winMin?.date ?? ""}）~ {fmt(winMax?.value ?? 0, 4)}（
                    {winMax?.date ?? ""}）
                  </p>
                </article>

                <article className="srx-card flex flex-col p-4 min-[640px]:p-5" aria-label="创业板指">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-[12.5px] leading-snug text-[var(--srx-dim)]">创业板指</h4>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--srx-code-bg)] px-2 py-[3px] text-[11px] font-semibold text-[var(--srx-code-text)]">
                      399006.SZ
                    </span>
                  </div>
                  <div
                    className="mt-2.5 text-[26px] font-bold leading-none tabular-nums min-[640px]:text-[30px]"
                    style={{ color: signColor(cxDay) }}
                  >
                    {cx != null ? fmt(cx, 2) : "—"}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                    当日 {cxDay != null ? `${signed(cxDay, 2)}%` : "—"} · 数据日 {dataDate}
                  </p>
                </article>

                <article className="srx-card flex flex-col p-4 min-[640px]:p-5" aria-label="中证红利">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-[12.5px] leading-snug text-[var(--srx-dim)]">中证红利</h4>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--srx-code-bg)] px-2 py-[3px] text-[11px] font-semibold text-[var(--srx-code-text)]">
                      000922.CSI
                    </span>
                  </div>
                  <div
                    className="mt-2.5 text-[26px] font-bold leading-none tabular-nums min-[640px]:text-[30px]"
                    style={{ color: signColor(dvDay) }}
                  >
                    {dv != null ? fmt(dv, 2) : "—"}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                    当日 {dvDay != null ? `${signed(dvDay, 2)}%` : "—"} · 价格指数（不含股息）
                  </p>
                </article>
              </div>

              {/* 双图 */}
              <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[1.28fr_1fr]">
                <section className="srx-card p-4 min-[640px]:p-5" aria-label="比价走势">
                  <div className="flex flex-wrap items-baseline gap-x-2.5">
                    <h4 className="text-[16px] font-bold">比价走势</h4>
                    <p className="text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                      截至 {dataDate} · 创业板指 {cx != null ? fmt(cx, 2) : "—"} ÷ 中证红利{" "}
                      {dv != null ? fmt(dv, 2) : "—"}
                    </p>
                  </div>
                  <p className="text-[12px] leading-relaxed text-[var(--srx-dim)]">
                    蓝线 = 比值 · 绿虚线 = 5% 分位线 · 红虚线 = 99% 分位线 · 白框 = 三轮极值
                  </p>
                  <div className="mt-2.5 flex items-center gap-4">
                    <span
                      className="text-[19px] font-bold leading-none tabular-nums"
                      style={{ color: signColor(ratioDay) }}
                    >
                      {ratio != null ? fmt(ratio, 4) : "—"}
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="图表时间范围"
                      className="flex shrink-0 rounded-full bg-[var(--srx-seg-bg)] p-1"
                    >
                      {(
                        [
                          ["5y", "近5年"],
                          ["10y", "近10年"],
                          ["all", "全部"],
                        ] as const
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={range === value}
                          aria-label={`图表范围${label}`}
                          onClick={() => setRange(value)}
                          className={`h-8 min-h-0 whitespace-nowrap rounded-full px-3.5 text-[13px] leading-none ${
                            range === value
                              ? "bg-[var(--srx-seg-active)] font-bold text-[var(--srx-text)] shadow-[0_1px_4px_rgb(17_24_39/0.14)]"
                              : "font-medium text-[var(--srx-dim)]"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="mt-2">
                    <RatioChart model={model} from={rangeFrom} to={total} hover={hover} setHover={setHover} />
                  </div>
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--srx-dim)]">
                    <span><LegendSwatch color="var(--srx-blue)" /> 比值</span>
                    <span><LegendSwatch color="var(--srx-down)" dashed /> 5% 分位线</span>
                    <span><LegendSwatch color="var(--srx-up)" dashed /> 99% 分位线</span>
                    <span><LegendSwatch color="#2563eb" dot /> 切创业板</span>
                    <span><LegendSwatch color="#059669" dot /> 卖回红利</span>
                    <span className="text-[var(--srx-faint)]">鼠标悬停看某天比值 / 分位 / 两条线</span>
                  </p>
                </section>

                <section className="srx-card p-4 min-[640px]:p-5" aria-label="5 年滚动分位走势">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h4 className="text-[16px] font-bold">5 年滚动分位</h4>
                      <p className="mt-1 text-[12px] leading-relaxed text-[var(--srx-dim)]">
                        <span className="min-[640px]:hidden">0–100 · 越低越便宜 · ≤5% 买 / ≥99% 卖</span>
                        <span className="hidden min-[640px]:inline">0–100 · 越低创业板越便宜 · ≤5% 买 / ≥99% 卖</span>
                      </p>
                    </div>
                    <span className="shrink-0 text-[20px] font-bold leading-none tabular-nums">{pctText}%</span>
                  </div>
                  <div className="mt-2 lg:mt-[84px]">
                    <PctChart model={model} from={rangeFrom} to={total} hover={hover} setHover={setHover} />
                  </div>
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--srx-dim)]">
                    <span><LegendSwatch color="var(--srx-blue)" /> 5 年滚动分位</span>
                    <span><LegendSwatch color="var(--srx-down)" dashed /> 买点线 5%</span>
                    <span><LegendSwatch color="var(--srx-up)" dashed /> 卖点线 99%</span>
                  </p>
                </section>
              </div>

              <ChinextChartSection
                model={model}
                anchors={data?.anchors ?? []}
                dataDate={dataDate}
                cx={cx}
                cxDay={cxDay}
              />

              {/* 切换记录 */}
              <section className="srx-card mt-4 p-4 min-[640px]:p-5" aria-label="切换记录">
                <h4 className="text-[16px] font-bold">
                  切换记录
                  <span className="ml-2 text-[12.5px] font-normal text-[var(--srx-dim)]">
                    （共 {model.switches.length} 次切换）
                  </span>
                </h4>
                <p className="mt-1 text-[12px] leading-relaxed text-[var(--srx-dim)]">
                  按时间倒序 · 本段涨跌 = 切换后所持有标的（创业板指 / 中证红利）到下一次切换日的涨跌幅，价格指数不含分红
                </p>
                {/* Phone: stacked rows — the 7-column table hid
                    分位/持有至/交易日/本段涨跌 off-screen at 390px
                    with no scroll hint (2026-12-30 self-test). */}
                <ul className="mt-2 min-[640px]:hidden">
                  {[...segmentsLive].reverse().map((seg) => (
                    <li key={seg.index} className="border-t border-[var(--srx-border)] py-3 first:border-t-0">
                      <div className="flex items-center gap-2.5">
                        <span className="font-semibold tabular-nums">{seg.date}</span>
                        <span
                          className="inline-block whitespace-nowrap rounded-md px-2 py-[3px] text-[12px] font-medium"
                          style={{
                            background:
                              seg.action === "buy" ? "var(--srx-pill-buy-bg)" : "var(--srx-pill-sell-bg)",
                            color:
                              seg.action === "buy" ? "var(--srx-pill-buy-text)" : "var(--srx-pill-sell-text)",
                          }}
                        >
                          {seg.action === "buy" ? "切创业板" : "卖回红利"}
                        </span>
                        <span
                          className="ml-auto font-semibold tabular-nums"
                          style={{ color: signColor(seg.segPct) }}
                        >
                          {seg.segPct != null ? `${signed(seg.segPct, 2)}%` : "—"}
                        </span>
                      </div>
                      <div className="mt-1.5 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                        比值 {fmt(seg.ratio, 4)} · 5 年分位 {fmt(seg.pct, 1)}% · 持有至{" "}
                        {seg.holdTo ?? "持有中"} · {fmt(seg.tradingDays, 0)} 个交易日
                      </div>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 hidden overflow-x-auto min-[640px]:block">
                  <table className="w-full min-w-[780px] border-collapse text-[13px]">
                    <thead>
                      <tr className="bg-[var(--srx-table-head)] text-left text-[12px] font-normal text-[var(--srx-dim)]">
                        <th scope="col" className="px-3.5 py-2.5 font-normal">日期</th>
                        <th scope="col" className="px-3.5 py-2.5 font-normal">操作</th>
                        <th scope="col" className="px-3.5 py-2.5 text-right font-normal">比值</th>
                        <th scope="col" className="px-3.5 py-2.5 text-right font-normal">5 年分位</th>
                        <th scope="col" className="px-3.5 py-2.5 font-normal">持有至</th>
                        <th scope="col" className="px-3.5 py-2.5 text-right font-normal">交易日</th>
                        <th scope="col" className="px-3.5 py-2.5 text-right font-normal">本段涨跌</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...segmentsLive].reverse().map((seg) => (
                        <tr key={seg.index} className="border-t border-[var(--srx-border)]">
                          <td className="whitespace-nowrap px-3.5 py-3 font-semibold tabular-nums">{seg.date}</td>
                          <td className="whitespace-nowrap px-3.5 py-3">
                            <span
                              className="inline-block whitespace-nowrap rounded-md px-2 py-[3px] text-[12px] font-medium"
                              style={{
                                background:
                                  seg.action === "buy"
                                    ? "var(--srx-pill-buy-bg)"
                                    : "var(--srx-pill-sell-bg)",
                                color:
                                  seg.action === "buy"
                                    ? "var(--srx-pill-buy-text)"
                                    : "var(--srx-pill-sell-text)",
                              }}
                            >
                              {seg.action === "buy" ? "切创业板" : "卖回红利"}
                            </span>
                          </td>
                          <td className="px-3.5 py-3 text-right tabular-nums">{fmt(seg.ratio, 4)}</td>
                          <td className="px-3.5 py-3 text-right tabular-nums">{fmt(seg.pct, 1)}%</td>
                          <td className="whitespace-nowrap px-3.5 py-3 tabular-nums">
                            {seg.holdTo ?? (
                              <span
                                className="inline-block whitespace-nowrap rounded-md px-2 py-[3px] text-[12px] font-medium"
                                style={{
                                  background: "var(--srx-pill-sell-bg)",
                                  color: "var(--srx-pill-sell-text)",
                                }}
                              >
                                持有中
                              </span>
                            )}
                          </td>
                          <td className="px-3.5 py-3 text-right tabular-nums">{fmt(seg.tradingDays, 0)}</td>
                          <td
                            className="px-3.5 py-3 text-right font-semibold tabular-nums"
                            style={{ color: signColor(seg.segPct) }}
                          >
                            {seg.segPct != null ? `${signed(seg.segPct, 2)}%` : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* 策略对比（回测） */}
              {backtestLive ? (
                <section className="srx-card mt-4 p-4 min-[640px]:p-5" aria-label="策略对比回测">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h4 className="text-[16px] font-bold">策略对比（回测）</h4>
                      <p className="mt-1 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                        回测区间 {backtestLive.startDate} ~ {backtestLive.endDate}（{fmt(backtestLive.years, 2)} 年）·
                        价格指数 · 不计交易成本
                      </p>
                    </div>
                    <div
                      role="radiogroup"
                      aria-label="回测区间"
                      className="flex shrink-0 rounded-full bg-[var(--srx-seg-bg)] p-1"
                    >
                      {(
                        [
                          ["all", "全部（分位就绪以来）"],
                          ["5y", "近 5 年"],
                        ] as const
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={btRange === value}
                          aria-label={`回测区间${label}`}
                          onClick={() => setBtRange(value)}
                          className={`h-8 min-h-0 whitespace-nowrap rounded-full px-3.5 text-[13px] leading-none ${
                            btRange === value
                              ? "bg-[var(--srx-seg-active)] font-bold text-[var(--srx-text)] shadow-[0_1px_4px_rgb(17_24_39/0.14)]"
                              : "font-medium text-[var(--srx-dim)]"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {/* Phone: stacked rows — 累计收益 was clipped
                      mid-number at 390px (2026-12-30 self-test). */}
                  <ul className="mt-2 min-[640px]:hidden">
                    {[
                      { name: "5 年分位切换", sub: "≤5% 切创业板 · ≥99% 卖回红利", row: backtestLive.strategy, count: `${backtestLive.switchCount} 次` },
                      { name: "一直持有创业板", sub: "", row: backtestLive.chinext, count: "—" },
                      { name: "一直持有中证红利（价格指数）", sub: "", row: backtestLive.dividend, count: "—" },
                    ].map((item) => (
                      <li key={item.name} className="border-t border-[var(--srx-border)] py-3 first:border-t-0">
                        <div className="flex items-baseline gap-2">
                          <span className="font-semibold">{item.name}</span>
                          <span
                            className="ml-auto text-[15px] font-semibold tabular-nums"
                            style={{ color: signColor(item.row.cum) }}
                          >
                            {signed(item.row.cum, 1)}%
                          </span>
                        </div>
                        {item.sub ? (
                          <div className="mt-0.5 text-[11.5px] text-[var(--srx-dim)]">{item.sub}</div>
                        ) : null}
                        <div className="mt-1.5 text-[12px] leading-relaxed text-[var(--srx-dim)] tabular-nums">
                          累计收益 · 年化 {signed(item.row.ann, 2)}% · 最大回撤 {fmt(item.row.maxDd, 1)}% ·
                          切换 {item.count}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-3 hidden overflow-x-auto min-[640px]:block">
                    <table className="w-full min-w-[640px] border-collapse text-[13px]">
                      <thead>
                        <tr className="bg-[var(--srx-table-head)] text-left text-[12px] font-normal text-[var(--srx-dim)]">
                          <th scope="col" className="px-3.5 py-2.5 font-normal">策略</th>
                          <th scope="col" className="px-3.5 py-2.5 text-right font-normal">累计收益</th>
                          <th scope="col" className="px-3.5 py-2.5 text-right font-normal">年化</th>
                          <th scope="col" className="px-3.5 py-2.5 text-right font-normal">最大回撤</th>
                          <th scope="col" className="px-3.5 py-2.5 text-right font-normal">切换次数</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[
                          {
                            name: "5 年分位切换",
                            badge: true,
                            sub: "≤5% 切创业板 · ≥99% 卖回红利",
                            row: backtestLive.strategy,
                            count: `${backtestLive.switchCount} 次`,
                          },
                          {
                            name: "一直持有创业板",
                            badge: false,
                            sub: "",
                            row: backtestLive.chinext,
                            count: "—",
                          },
                          {
                            name: "一直持有中证红利（价格指数）",
                            badge: false,
                            sub: "",
                            row: backtestLive.dividend,
                            count: "—",
                          },
                        ].map((item) => (
                          <tr key={item.name} className="border-t border-[var(--srx-border)]">
                            <td className="px-3.5 py-3">
                              <span className="font-semibold">{item.name}</span>
                              {item.badge ? (
                                <span
                                  className="ml-2 inline-block whitespace-nowrap rounded-md px-1.5 py-[2px] align-[1px] text-[11px] font-medium"
                                  style={{
                                    background: "var(--srx-pill-sell-bg)",
                                    color: "var(--srx-pill-sell-text)",
                                  }}
                                >
                                  策略
                                </span>
                              ) : null}
                              {item.sub ? (
                                <span className="block text-[11.5px] text-[var(--srx-dim)]">{item.sub}</span>
                              ) : null}
                            </td>
                            <td
                              className="px-3.5 py-3 text-right font-semibold tabular-nums"
                              style={{ color: signColor(item.row.cum) }}
                            >
                              {signed(item.row.cum, 1)}%
                            </td>
                            <td
                              className="px-3.5 py-3 text-right font-semibold tabular-nums"
                              style={{ color: signColor(item.row.ann) }}
                            >
                              {signed(item.row.ann, 2)}%
                            </td>
                            <td className="px-3.5 py-3 text-right tabular-nums">
                              {fmt(item.row.maxDd, 1)}%
                            </td>
                            <td className="px-3.5 py-3 text-right tabular-nums">{item.count}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mt-3 text-[12px] leading-relaxed text-[var(--srx-dim)]">
                    口径：价格指数、不含股息（中证红利分红约 +4%/年，策略与红利的实际全收益会更高）；切换按信号日收盘价成交，不计交易成本；
                    {model.switches[model.switches.length - 1]?.date ?? ""} 起的最后一段仍在持有中。样本只有{" "}
                    {model.switches.length} 次切换，过去不代表未来。
                  </p>
                </section>
              ) : null}

              <p className="mt-4 px-1 text-[11.5px] leading-relaxed text-[var(--srx-faint)] tabular-nums">
                日线收盘计算 · 历史{data?.source || "东方财富"}（{model.dates[0]} 起 {fmt(total, 0)} 个交易日）
                {data?.fetchedAt ? ` · 历史更新于 ${liveTimeText(data.fetchedAt, true)}` : ""} · 图表为日线收盘、当前数值随两腿同源报价更新（
                {pair.pillLabel}
                {pair.sourceLine ? ` · ${pair.sourceLine}` : ""}）
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Memoised: workbench ticks that don't move the two ratio legs
// (props keep identity via stabilizeLive) render nothing here.
export const StyleRatioOverview = memo(StyleRatioOverviewInner);
