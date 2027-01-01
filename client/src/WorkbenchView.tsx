// 交易工作台 (2026-12-23): 我的标的池 / 收益全景矩阵 / 市场温度 /
// 指数温度 / 周K RSI / 阈值提醒 — the owner's reference modules rebuilt in this
// console's own style (surface cards, serif figures, 红涨绿跌） on the
// console's own data (Yahoo 前复权日线 + stored VIX/VXN/CNN series +
// 南方基金官方温度计接口）. Threshold alerts dispatch over four
// owner-configured channels (Bark iOS 推送 / 邮件 SMTP / 短信 / 电话）
// configured in
// the settings panel below; secrets are write-only.
// All numbers come from getWorkbench; nothing is copied from the
// reference screenshot.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { bjDateText, fmt, isIntradayPrint, liveQuoteMap, liveTimeText, signed, styleRatioPair, useLiveQuotes, type LiveData, type LiveQuote } from "./shared";
import {
  RATIO_BUY_PCT,
  RATIO_SELL_PCT,
  StyleRatioOverview,
  buildRatioModel,
  liveRatioStats,
  prefetchStyleRatioOverview,
  styleRatioOverviewQuery,
} from "./StyleRatioOverview";
import { patchUiState, readUiState, restoreScrollPosition } from "./ui-state";

const FIELDS = actionFields<typeof Actions>();

// 静默更新 (2026-12-30): memoised cards — a 15s tick re-renders
// only the card(s) whose quote actually changed (unchanged quotes
// keep identity via stabilizeLive in shared.tsx); everything else
// produces no DOM work and no visible refresh.
const SparklineMemo = memo(Sparkline);
const ScaleBarMemo = memo(ScaleBar);
const RsiCardMemo = memo(RsiCard);
const IndexTempCardMemo = memo(IndexTempCard);
const TempCardMemo = memo(TempCard);
const StyleRatioCardMemo = memo(StyleRatioCard);
const PoolCardMemo = memo(PoolCard);

type Workbench = ApiResponse<typeof api, "getWorkbench">;
type WbItem = Workbench["items"][number];
type WbTemp = Workbench["temps"][number];
type WbIndexTemp = Workbench["indexTemps"][number];
type Thresholds = Workbench["thresholds"];


function moveCls(v: number | null): string {
  if (v == null || v === 0) return "text-[var(--dim)]";
  return v > 0 ? "text-[var(--up)]" : "text-[var(--down)]";
}

/** Headline price/value colour tied to its change (2026-12-24,
 *  owner: 价格数值颜色和涨跌关联下）: the big number wears the
 *  same --up/--down token as the 涨跌 pill under it （红涨绿跌，
 *  both themes already tune those tokens), flat / no-change
 *  stays the neutral text colour instead of fading to dim.
 *  One rule everywhere a direction exists — pool price by 当日
 *  涨跌， matrix 现价 by 昨日列， 市场温度 by 昨日变化（红利按
 *  温度变化方向）, RSI by 本周 vs 上周， 盘中预估 by vs 周线值.
 *  Pure levels with no direction （昨日/上周值、30日高低、温度
 *  分项） stay neutral. */
function priceCls(v: number | null): string {
  if (v == null || v === 0) return "text-[var(--text)]";
  return v > 0 ? "text-[var(--up)]" : "text-[var(--down)]";
}

function pctText(v: number | null): string {
  return v == null ? "—" : `${signed(v, 2)}%`;
}

/** One-decimal variant for the matrix on phones, where 现价 + six
 *  return columns share ~340px and two decimals would touch. */
function pctText1(v: number | null): string {
  return v == null ? "—" : `${signed(v, 1)}%`;
}

function priceText(v: number | null): string {
  if (v == null) return "—";
  return fmt(v, v < 10 ? 3 : 2);
}

/** Direction pill (UI 测试版一）: neutral chip ground, red/green only
 *  in the mono number, ▲/▼ prefix at the call site. */
function movePillCls(v: number | null): string {
  if (v == null || v === 0) return "bg-[var(--chip-bg)] text-[var(--dim)]";
  return v > 0
    ? "bg-[var(--chip-bg)] text-[var(--up)]"
    : "bg-[var(--chip-bg)] text-[var(--down)]";
}

/** State badge tone (2026-12-24, owner: 卡片右上角的提醒要有颜色
 *  变化）: the top-right status pill on the 市场温度 / 周K RSI cards
 *  colours by what the status MEANS, so the four cards read at a
 *  glance instead of all wearing the same gold. Hot / greedy /
 *  high-volatility (risk side) runs amber → orange-red → red;
 *  cold / fearful / low-volatility runs soft green → green →
 *  bright teal-green; normal bands are a calm blue-teal and the
 *  true middle stays muted grey-gold. Colours live in theme.css
 *  (.wb1-badge--*), one set per theme. Mapping covers every status
 *  string the server can print (dividendStatus / vixStatus /
 *  vxnStatus / fgRatingLabel) plus the RSI zones; extremes are
 *  tested before the plain words they contain （超高温 before 高温）. */
type BadgeTone =
  | "extreme-hot"
  | "hot"
  | "warm"
  | "neutral"
  | "calm"
  | "cool"
  | "cold"
  | "extreme-cold"
  | "none";

function statusBadgeTone(status: string): BadgeTone {
  if (/超高温|极度贪婪|极端恐慌|高恐慌/.test(status)) return "extreme-hot";
  if (/高温|贪婪|警觉|超买/.test(status)) return "hot";
  if (/偏强/.test(status)) return "warm";
  if (/超低温|极度恐惧|超卖/.test(status)) return "extreme-cold";
  if (/低温|恐惧|平静/.test(status)) return "cold";
  if (/偏弱/.test(status)) return "cool";
  if (/正常|常态/.test(status)) return "calm";
  if (/中温|中性|适中/.test(status)) return "neutral";
  return "none";
}

function zoneBadgeCls(tone: BadgeTone): string {
  return `wb1-badge wb1-badge--${tone}`;
}

/** Short display name for pool / matrix / RSI cards (2026-12-24,
 *  owner: 要简称即可，卡片内容对齐）: full names wrap unevenly and
 *  knock every row below out of alignment. Known symbols map
 *  directly; anything the owner adds later is shortened by rule
 *  (drop the issuer after "-", fund-company suffix, 主力连续→主连）.
 *  The full name stays in title/aria-label at the call sites. */
const SHORT_NAME_BY_CODE: Record<string, string> = {
  "VOO.US": "标普500ETF",
  "QQQM.US": "纳指100ETF",
  "515450.SH": "红利低波50ETF南方",
  "518880.SH": "黄金ETF",
  "AU主连": "沪金主连",
};
const FUND_COMPANY_SUFFIXES = [
  "华泰柏瑞", "景顺长城", "申万菱信", "交银施罗德", "工银瑞信",
  "南方", "华夏", "易方达", "嘉实", "国泰", "博时", "广发", "富国",
  "汇添富", "鹏华", "银华", "招商", "建信", "平安", "天弘", "万家",
  "华宝", "华安", "国联安", "中欧", "兴全",
];
function shortName(item: { name: string; displayCode: string }): string {
  const known = SHORT_NAME_BY_CODE[item.displayCode];
  if (known) return known;
  let s = (item.name.split(/[-—]/)[0] ?? item.name).trim();
  s = s
    .replace(/纳斯达克/g, "纳指")
    .replace(/指数ETF/g, "ETF")
    .replace(/主力连续|主力合约|连续合约/g, "主连");
  for (const co of FUND_COMPANY_SUFFIXES) {
    if (s.endsWith(co) && s.length > co.length + 2) {
      s = s.slice(0, -co.length);
      break;
    }
  }
  if (/(红利|低波|高股息)/.test(s)) s = s.replace(/ETF$/, "");
  return s || item.name;
}

/** Matrix first-column name: one notch shorter than the pool card
 *  （标普500 / 纳指100 / 红利低波） so 现价 + seven return columns
 *  fit a phone without truncation. */
function matrixName(item: { name: string; displayCode: string }): string {
  if (item.displayCode === "515450.SH") return "红利低波";
  return shortName(item).replace(/ETF$/, "").replace(/低波50$/, "低波");
}

/** Prominent live-status pill (2026-12-24, owner: 所有卡上的盘中
 *  实时提示明显些）: intraday = bright-green breathing dot +
 *  「盘中实时 HH:MM」on a green-tinted ground; 最近价/收盘/每日
 *  更新 = neutral grey pill. Colour lives in theme.css
 *  (.wb1-live-pill-on/off, classic-theme aware). */
function LivePill({ on, label, title }: { on: boolean; label: string; title?: string }) {
  return (
    <span
      title={title}
      className={`wb1-live-pill ${on ? "wb1-live-pill-on" : "wb1-live-pill-off"} inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-[3px] text-[11px] font-[650] leading-none`}
    >
      <span aria-hidden className="wb1-live-pill-dot h-[6px] w-[6px] shrink-0 rounded-full" />
      <span className="wb1-num">{label}</span>
    </span>
  );
}

/** Closed-session label for pool cards (2026-12-24, owner: 金价
 *  为什么没有实时刷新 — 沪金日盘 15:00 收盘、夜盘 21:00 开，
 *  胶囊只写「最近价 15:15」看不出休市原因）. Names the reason
 *  and the next open instead: 休市 · 夜盘21:00 / 午休 · 13:00开盘
 *  / 休市 · 今晚22:30. Returns null while the symbol's own
 *  session is actually open (a stale print then stays 最近价，
 *  never a false 休市） or for sessions we don't model. Beijing
 *  clock throughout; holidays are not modelled (a holiday reads
 *  as the next regular open — the 最近价 time in the title
 *  still shows the last print). */
function bjClock(now = new Date()): { dow: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { dow: dowMap[get("weekday")] ?? 0, minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}

/** US session open in Beijing time: 09:30 ET = 21:30 (EDT) /
 *  22:30 (EST). Offset read from Intl so DST flips itself. */
function usOpenBjText(): string {
  const off = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    timeZoneName: "shortOffset",
  })
    .formatToParts(new Date())
    .find((p) => p.type === "timeZoneName")?.value;
  return off === "GMT-4" ? "21:30" : "22:30";
}

function closedSessionLabel(item: { symbol: string; market: string }): string | null {
  const { dow, minutes: m } = bjClock();
  const weekday = dow >= 1 && dow <= 5;
  const inWin = (a: number, b: number) => m >= a && m < b;
  const sym = item.symbol;

  // 国内期货 (EMF:<secid>): 中金所 220 股指/国债无夜盘，其余
  // 日盘 09:00–15:00（午休 11:30–13:30）+ 夜盘 21:00 起
  // （周五晚无夜盘；各品种夜盘结束 23:00–02:30 不一，凌晨
  // 02:30 前一律视为夜盘时段内，不误报休市）。
  if (sym.startsWith("EMF:")) {
    const mkt = sym.slice(4).split(".")[0];
    if (mkt === "220") {
      if (weekday && (inWin(570, 690) || inWin(780, 900))) return null;
      if (weekday && inWin(690, 780)) return "午休 · 13:00开盘";
      if (weekday && m < 570) return "休市 · 09:30开盘";
      return dow === 5 || dow === 6 || dow === 0 ? "休市 · 周一09:30" : "休市 · 次日09:30";
    }
    if (weekday && (inWin(540, 615) || inWin(630, 690) || inWin(810, 900))) return null;
    if (dow >= 1 && dow <= 4 && m >= 1260) return null; // 夜盘
    if (dow >= 2 && dow <= 5 && m < 150) return null; // 夜盘尾段
    if (weekday && inWin(615, 630)) return "休市 · 10:30开盘";
    if (weekday && inWin(690, 810)) return "午休 · 13:30开盘";
    if (dow >= 1 && dow <= 4 && inWin(900, 1260)) return "休市 · 夜盘21:00";
    if (weekday && m >= 150 && m < 540) return "休市 · 09:00开盘";
    return "休市 · 周一09:00";
  }
  // 国际期货连续合约：近 24 小时，周末休市（周一凌晨重开，
  // 夏令 06:00 / 冬令 07:00 北京时间），每日维护窗约 1 小时。
  if (sym.endsWith("=F")) {
    // 周六凌晨收盘（美东周五 17:00）→ 周一凌晨重开（美东周日
    // 18:00 = 北京周一 06:00 夏令 / 07:00 冬令）：周六白天、
    // 周日全天、周一重开前都休市。
    const reopen = usOpenBjText() === "21:30" ? "06:00" : "07:00";
    if (dow === 6 && m >= 300) return `休市 · 周一${reopen}`;
    if (dow === 0) return `休市 · 周一${reopen}`;
    if (dow === 1 && m < (reopen === "06:00" ? 360 : 420)) return `休市 · ${reopen}开盘`;
    return null;
  }
  if (item.market === "A股" || /\.(SS|SZ)$/.test(sym)) {
    if (weekday && (inWin(570, 690) || inWin(780, 900))) return null;
    if (weekday && inWin(690, 780)) return "午休 · 13:00开盘";
    if (weekday && m < 570) return "休市 · 09:30开盘";
    return dow >= 5 || dow === 0 ? "休市 · 周一09:30" : "休市 · 次日09:30";
  }
  if (item.market === "港股" || /\.HK$/.test(sym)) {
    if (weekday && (inWin(570, 720) || inWin(780, 960))) return null;
    if (weekday && inWin(720, 780)) return "午休 · 13:00开盘";
    if (weekday && m < 570) return "休市 · 09:30开盘";
    return dow >= 5 || dow === 0 ? "休市 · 周一09:30" : "休市 · 次日09:30";
  }
  if (item.market === "美股" || /^[A-Z][A-Z0-9.-]*$/.test(sym)) {
    // 美股时段落在北京时间夜里：21:30/22:30–04:00/05:00。
    const open = usOpenBjText();
    const openMin = open === "21:30" ? 1290 : 1350;
    const closeMin = open === "21:30" ? 240 : 300;
    if (dow >= 1 && dow <= 5 && m >= openMin) return null;
    if (dow >= 2 && dow <= 6 && m < closeMin) return null;
    if (dow === 6 || dow === 0) return `休市 · 周一晚${open}`;
    return `休市 · 今晚${open}`;
  }
  return null;
}

/** Section heading (UI 测试版一）: mono gold index, serif title,
 *  gradient hairline rule running to the right-hand meta. */
function SectionTitle({
  index,
  title,
  right,
  first,
}: {
  index: string;
  title: string;
  right?: ReactNode;
  /** First section under the ticker: tighter top gap so the pool
   *  cards arrive sooner (owner 2026-12-24: 标的池往上空白有点多）. */
  first?: boolean;
}) {
  // Test-build section rhythm: margin-top 44, head gap 14,
  // content follows 16 below (call sites carry the mt-4). The
  // first section sits right under the ticker, so it takes 20 —
  // the full 44 there read as a hole.
  return (
    <div className={`${first ? "mt-3.5 gap-2.5" : "mt-11 gap-3.5"} flex items-baseline`}>
      <span aria-hidden className={`wb1-num shrink-0 font-semibold tracking-[0.18em] text-[var(--gold)] ${first ? "text-xs" : "text-[13px]"}`}>
        {index}
      </span>
      <h3 className={`wb1-serif shrink-0 font-bold tracking-[0.02em] text-[var(--text)] ${first ? "text-[clamp(18px,3.2vw,23px)]" : "text-[clamp(20px,3.6vw,26px)]"}`}>
        {title}
      </h3>
      <span
        aria-hidden
        className="h-px min-w-4 flex-1 -translate-y-1 bg-[linear-gradient(90deg,var(--wb1-line),transparent)]"
      />
      {right ? (
        <div className="shrink-0 whitespace-nowrap text-right text-[12.5px] text-[var(--faint)]">{right}</div>
      ) : null}
    </div>
  );
}

/** A live number, updated silently (2026-12-30, owner: 你怎么还会
 *  自动刷新): a polled tick changes only this text node — no
 *  direction flash, no glow, no colour transition. The name stays
 *  so call sites read the same; `value` is accepted for them. */
function FlashNumber({
  text,
  className,
}: {
  value: number | null;
  text: string;
  className?: string;
}) {
  return <span className={className}>{text}</span>;
}

type WbAlertItem = Workbench["alerts"][number];

/** Dismissal signature for one triggered alert: metric + direction +
 *  threshold, matching the server's wbAlertSig. The threshold falls
 *  back to the thresholds table for payloads seeded before the field
 *  existed. */
function alertSig(a: WbAlertItem, t: Thresholds): string {
  const fromTable = (t as unknown as Record<string, number>)[
    `${a.key}${a.level === "high" ? "High" : "Low"}`
  ];
  return `${a.key}:${a.level}:${a.threshold ?? fromTable ?? 0}`;
}

/** 阈值提醒已触发 banner — swipe left to delete (owner request
 *  2026-12-24): the card follows the finger, a swipe past 35% of its
 *  width (or a fast flick) deletes it outright — no confirm, no
 *  revealed delete button — and anything shorter springs back.
 *  Vertical scrolling never fights it: touch-action pan-y hands
 *  vertical gestures to the browser, and horizontal intent must win
 *  the axis lock before the card moves. Mouse drag works the same;
 *  the quiet × is the keyboard/desktop equivalent. Deletion slides
 *  the card out, then collapses its height so the page doesn't jump.
 *  onDismiss fires at the decision instant (the parent persists the
 *  signatures server-side immediately and keeps the leaving card
 *  mounted from a snapshot until onDone), so the same trigger stays
 *  gone even if the page reloads mid-animation. */
function AlertBanner({
  alerts,
  thresholds,
  onDismiss,
  onDone,
}: {
  alerts: WbAlertItem[];
  thresholds: Thresholds;
  /** Fires the instant deletion is decided, before the animation,
   *  so a reload mid-animation can't lose the dismissal. The parent
   *  keeps this banner mounted from a snapshot until onDone. */
  onDismiss: (signatures: string[], alerts: WbAlertItem[]) => void;
  onDone: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const timersRef = useRef<number[]>([]);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    dx: number;
    lastX: number;
    lastT: number;
    vx: number;
    lock: "h" | "v" | null;
    width: number;
  } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    const timers = timersRef.current;
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, []);

  const dismiss = () => {
    if (leaving) return;
    const signatures = alerts.map((a) => alertSig(a, thresholds));
    onDismiss(signatures, alerts);
    const card = cardRef.current;
    if (!card || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onDone();
      return;
    }
    setLeaving(true);
    card.style.transition =
      "transform 260ms cubic-bezier(0.32, 0.72, 0.24, 1), opacity 220ms ease-out";
    card.style.transform = "translateX(-108%)";
    card.style.opacity = "0";
    timersRef.current.push(window.setTimeout(() => setCollapsed(true), 130));
    timersRef.current.push(window.setTimeout(onDone, 470));
  };

  const springBack = () => {
    const card = cardRef.current;
    if (!card) return;
    card.style.transition =
      "transform 340ms cubic-bezier(0.22, 1.25, 0.36, 1), opacity 240ms ease-out";
    card.style.transform = "translateX(0)";
    card.style.opacity = "1";
    timersRef.current.push(
      window.setTimeout(() => {
        if (cardRef.current === card && !dragRef.current) {
          card.style.transition = "";
          card.style.transform = "";
          card.style.opacity = "";
        }
      }, 360),
    );
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (leaving || dragRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const card = cardRef.current;
    if (!card) return;
    card.style.transition = "";
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: 0,
      lastX: e.clientX,
      lastT: e.timeStamp,
      vx: 0,
      lock: null,
      width: card.offsetWidth || 1,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const card = cardRef.current;
    if (!drag || !card || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.lock == null) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
        drag.lock = "v";
        dragRef.current = null;
        return;
      }
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
        drag.lock = "h";
        try {
          card.setPointerCapture(e.pointerId);
        } catch {
          // Capture is a nicety; moves keep arriving without it.
        }
      } else {
        return;
      }
    }
    if (drag.lock !== "h") return;
    const dt = Math.max(1, e.timeStamp - drag.lastT);
    drag.vx = 0.7 * drag.vx + 0.3 * ((e.clientX - drag.lastX) / dt);
    drag.lastX = e.clientX;
    drag.lastT = e.timeStamp;
    drag.dx = dx;
    // Left follows the finger 1:1; rightward gets rubber-band
    // resistance so the delete direction reads clearly.
    const shown = dx < 0 ? dx : dx * 0.25;
    card.style.transform = `translateX(${shown}px)`;
    card.style.opacity = String(1 - Math.min(0.55, (Math.abs(shown) / drag.width) * 0.75));
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (drag.lock !== "h" || cancelled) {
      if (drag.lock === "h") springBack();
      return;
    }
    const flicked = drag.vx < -0.45 && drag.dx < -48;
    if (drag.dx < -drag.width * 0.35 || flicked) dismiss();
    else springBack();
  };

  return (
    <div
      className="grid transition-[grid-template-rows,opacity] duration-300 ease-out"
      style={{ gridTemplateRows: collapsed ? "0fr" : "1fr", opacity: collapsed ? 0 : 1 }}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="pt-4">
          <div
            ref={cardRef}
            role="alert"
            aria-label="阈值提醒已触发，左滑删除"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(e) => endDrag(e, false)}
            onPointerCancel={(e) => endDrag(e, true)}
            className="wb-card flex touch-pan-y select-none gap-3 border-[var(--up)]/35 bg-[var(--up)]/[0.08] p-5 will-change-transform"
          >
            <span aria-hidden className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--up)]/16 text-xs font-bold text-[var(--up)]">
              !
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-[var(--up)]">阈值提醒已触发</p>
              <ul className="mt-1 list-none space-y-0.5 text-sm leading-relaxed text-[var(--text)]">
                {alerts.map((a) => (
                  <li key={a.key}>{a.message}</li>
                ))}
              </ul>
            </div>
            <div className="flex shrink-0 flex-col items-end justify-between">
              <button
                type="button"
                aria-label="删除此提醒"
                onClick={dismiss}
                className="-mr-1 -mt-1 flex h-8 w-8 items-center justify-center rounded-full text-base leading-none text-[var(--dim)] transition hover:bg-[var(--up)]/12 hover:text-[var(--up)]"
              >
                ×
              </button>
              <span aria-hidden className="pb-0.5 text-[11px] leading-none text-[var(--faint)]">
                左滑删除
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Segmented scale bar with a value marker — muted zone segments on a
 *  recessed track, champagne marker with a soft halo. Segments are
 *  [from, to, colour] in value units; marks label the thresholds. */
function ScaleBar({
  max,
  value,
  segments,
  marks,
  ariaLabel,
}: {
  max: number;
  value: number | null;
  segments: [number, number, string][];
  marks: { v: number; label: string }[];
  ariaLabel: string;
}) {
  const pos = value == null ? null : Math.min(100, Math.max(0, (value / max) * 100));
  return (
    <div>
      <div className="relative" role="img" aria-label={ariaLabel}>
        <div className="flex h-[6px] w-full overflow-hidden rounded-full bg-[var(--track)]">
          {segments.map(([from, to, color], i) => (
            <div
              key={i}
              style={{
                width: `${((to - from) / max) * 100}%`,
                background: color,
                opacity: color.includes("chip-bg") ? 1 : 0.9,
              }}
              className="h-full"
            />
          ))}
        </div>
        {pos != null ? (
          <span
            aria-hidden
            className="absolute top-1/2 h-[15px] w-[15px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-[var(--gold)] bg-[var(--surface-3)] shadow-[0_2px_8px_rgb(0_0_0/0.35)]"
            style={{ left: `${pos}%` }}
          />
        ) : null}
      </div>
      <div className="wb1-num mt-[7px] flex justify-between text-[10.5px] leading-4 text-[var(--faint)]">
        {marks.map((m) => (
          <span key={`${m.v}-${m.label}`} className="whitespace-nowrap">
            {m.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function Sparkline({
  values,
  up,
  ariaLabel = "近52周周线收盘走势",
  className = "h-9 w-full",
}: {
  values: number[];
  up: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 120;
  const h = 36;
  const coords = values.map(
    (v, i) =>
      [((i / (values.length - 1)) * w), h - 3 - ((v - min) / span) * (h - 7)] as const,
  );
  const pts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `0,${h} ${pts} ${w},${h}`;
  const stroke = up ? "var(--up)" : "var(--down)";
  const last = coords[coords.length - 1];
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className={`${className} shrink-0`}
      role="img"
      aria-label={ariaLabel}
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient id={`spark-${gid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={`url(#spark-${gid})`} stroke="none" />
      <polyline
        points={pts}
        fill="none"
        stroke={stroke}
        strokeWidth="1.6"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {last ? <circle cx={last[0]} cy={last[1]} r="2.2" fill={stroke} /> : null}
    </svg>
  );
}

function RsiCard({
  item,
  live,
  intraday,
}: {
  item: WbItem;
  live: LiveQuote | undefined;
  intraday: boolean;
}) {
  const rsi = item.rsi;
  // Test-build state bands: 超买区 ≥70 / 偏强 ≥55 / 中性 ≥45 /
  // 偏弱 >30 / 超卖区 ≤30.
  const zone =
    rsi == null
      ? null
      : rsi.value >= 70
        ? "超买区"
        : rsi.value >= 55
          ? "偏强"
          : rsi.value >= 45
            ? "中性"
            : rsi.value > 30
              ? "偏弱"
              : "超卖区";
  const zoneCls = zoneBadgeCls(zone ? statusBadgeTone(zone) : "none");
  const rsiDelta = rsi != null && rsi.prev != null ? rsi.value - rsi.prev : null;
  // 盘中预估 RSI (2026-12-24): one more Wilder step from the last
  // complete week's state, using the live price (前复权 caliber) as
  // this unfinished week's close. Labelled 预估 everywhere it shows;
  // the headline value stays the complete-week close reading.
  const rsiEst =
    rsi != null &&
    intraday &&
    live &&
    typeof rsi.avgGain === "number" &&
    typeof rsi.avgLoss === "number" &&
    typeof rsi.lastWeeklyClose === "number" &&
    item.adjRatio != null &&
    item.adjRatio > 0
      ? (() => {
          const diff = live.price * item.adjRatio - rsi.lastWeeklyClose;
          const g = (rsi.avgGain * 13 + Math.max(diff, 0)) / 14;
          const l = (rsi.avgLoss * 13 + Math.max(-diff, 0)) / 14;
          return l === 0 ? 100 : 100 - 100 / (1 + g / l);
        })()
      : null;
  const sparkUp =
    rsi != null &&
    rsi.weeklyCloses.length > 1 &&
    (rsi.weeklyCloses[rsi.weeklyCloses.length - 1] as number) >= (rsi.weeklyCloses[0] as number);
  return (
    <article
      className="wb-card wb-card-hover flex h-full flex-col overflow-hidden p-[18px] max-[400px]:p-[15px_14px]"
      aria-label={`${item.name} 周K RSI`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {/* Fixed two-line title zone (515450 keeps its full
              name 红利低波50ETF南方 per owner) so every row below
              lines up across the four cards. */}
          <div
            className="line-clamp-2 h-[40px] text-[14.5px] font-[650] leading-[1.35] text-[var(--text)]"
            title={item.name}
          >
            {shortName(item)}
          </div>
          <div className="mt-[3px] h-4 truncate text-[11px] leading-4 tracking-[-0.02em] text-[var(--faint)]">
            <span className="wb1-num">{item.displayCode}</span> · {item.market}
          </div>
        </div>
        {rsi ? (
          <span className={`shrink-0 whitespace-nowrap rounded-full px-[9px] py-[3px] text-[11px] font-semibold leading-normal ${zoneCls}`}>
            {zone}
          </span>
        ) : null}
      </div>
      {rsi ? (
        <>
          {/* Fixed-height value block: on phones 上周/差值/盘中预估
              (three lines) wraps under the big number, on desktop
              it sits beside it — either way the scale bar starts
              at the same y. Phone height must hold number + three
              lines or 盘中预估 overprints the scale bar. */}
          <div className="mt-3 flex h-[104px] flex-wrap content-start items-baseline gap-x-2 gap-y-1 min-[820px]:h-[58px]">
            <span className={`wb1-num text-[clamp(34px,8vw,44px)] font-semibold leading-none ${priceCls(rsiDelta)}`}>
              {fmt(rsi.value, 1)}
            </span>
            <span className="ml-auto shrink-0 whitespace-nowrap text-right text-xs leading-[1.45] text-[var(--faint)]">
              上周{" "}
              <span className="wb1-num text-[13px] text-[var(--dim)]">
                {rsi.prev != null ? fmt(rsi.prev, 1) : "—"}
              </span>
              {rsiDelta != null ? (
                <>
                  <br />
                  <span className={`wb1-num text-[13px] ${moveCls(rsiDelta)}`}>
                    {signed(rsiDelta, 1)}
                  </span>
                </>
              ) : null}
              {rsiEst != null ? (
                <>
                  <br />
                  <span
                    className="text-[11px] text-[var(--gold)]"
                    title="以盘中现价作本周未完成周K滚动计算的预估值，非收盘口径"
                  >
                    盘中预估{" "}
                    <span className={`wb1-num text-[12.5px] font-semibold ${priceCls(rsiEst - rsi.value)}`}>
                      {fmt(rsiEst, 1)}
                    </span>
                  </span>
                </>
              ) : null}
            </span>
          </div>
          <div className="mt-4">
            <ScaleBarMemo
              max={100}
              value={rsi.value}
              segments={[
                [0, 30, "var(--down)"],
                [30, 70, "var(--chip-bg)"],
                [70, 100, "var(--up)"],
              ]}
              marks={[
                { v: 0, label: "0" },
                { v: 30, label: "30" },
                { v: 50, label: "50" },
                { v: 70, label: "70" },
                { v: 100, label: "100" },
              ]}
              ariaLabel={`周线 RSI ${fmt(rsi.value, 1)}，${zone}`}
            />
          </div>
          <div className="mt-3">
            <SparklineMemo
              values={rsi.weeklyCloses}
              up={sparkUp}
              ariaLabel={`${item.name} 近52周周线收盘走势`}
              className="h-[34px] w-full"
            />
          </div>
          <div className="mt-auto pt-[13px]">
            <dl className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--border-soft)] pt-[11px] text-[11.5px] text-[var(--faint)]">
              {/* RSI itself is weekly-close; the pill reports the
                  underlying symbol's print state, labelled as such. */}
              <LivePill
                on={intraday}
                label={
                  intraday && live
                    ? `标的盘中 ${liveTimeText(live.quoteTime)}`
                    : `周线 ${rsi.weekDate.slice(5)}`
                }
                title={
                  intraday
                    ? `标的盘中实时报价；RSI 按完整周收盘（${rsi.weekDate}）`
                    : `RSI 按完整周收盘，完整周收盘日 ${rsi.weekDate}`
                }
              />
              <span className="ml-auto whitespace-nowrap">
                52周分位 <span className="wb1-num text-[var(--dim)]">{rsi.percentile}%</span>
              </span>
              {rsi.streakKind !== "none" && rsi.streak > 0 ? (
                <span className="w-full whitespace-nowrap">
                  连续{" "}
                  <span className="wb1-num text-[var(--dim)]">
                    {rsi.streakKind === "overbought" ? `超买 ${rsi.streak} 周` : `超卖 ${rsi.streak} 周`}
                  </span>
                </span>
              ) : null}
            </dl>
          </div>
        </>
      ) : (
        <>
          <div className="mt-3 flex h-[76px] items-start min-[820px]:h-11">
            <span className="wb1-num text-[34px] font-semibold leading-none text-[var(--dim)]">—</span>
          </div>
          <p className="mt-4 text-[13px] leading-relaxed text-[var(--dim)]">
            周线样本不足，暂无 RSI（完整周收盘满 20 周后出现）。
          </p>
          <div className="mt-auto border-t border-[var(--border-soft)] pt-2.5">
            <LivePill
              on={intraday}
              label={
                intraday && live
                  ? `标的盘中 ${liveTimeText(live.quoteTime)}`
                  : item.date
                    ? `${item.date.slice(5)} 收盘`
                    : "待刷新"
              }
              title={item.date ? `${item.date} 收盘` : undefined}
            />
          </div>
        </>
      )}
    </article>
  );
}

// 指数温度四卡 (2026-12-25, owner: 把邮件里新加的指数温度模块同步
// 到网页）: 标普500 / 纳斯达克100 / 红利低波 / 伯克希尔B, same layout
// as the daily-market email cards — navy title strip (name + data
// date), left 最新PE + 远期市盈率/股息率 + 10年分位 (orange), right
// 当前回撤 (emerald) + 参考本轮回撤 (purple, with its window), bottom
// PE-TTM历史分位 1/5/10年 left-aligned with blue bars, 口径小字 at the
// foot. Numbers arrive computed from getWorkbench (daily snapshot);
// the card only formats. Missing values print 「—」, never a guess.
function IndexTempCard({
  card: baseCard,
  live,
  markets,
}: {
  card: WbIndexTemp;
  live?: LiveQuote;
  markets?: LiveData["markets"];
}) {
  // 伯克希尔B盘中折算 (2026-12-30, owner: 美股开盘页面没数据）:
  // the daily snapshot stays the base; while BRK.B trades, PE /
  // 远期PE / 当前回撤 roll silently with the 15s live print
  // (PE = 盘中价 ÷ TTM EPS 35.82, the rest scaled by price vs
  // the snapshot close implied by its PE). Only this card
  // re-renders, only when the print actually moves.
  const liveBrk =
    baseCard.key === "brkb" &&
    live != null &&
    live.price > 0 &&
    baseCard.pe != null &&
    baseCard.pe > 0 &&
    isIntradayPrint(live, markets)
      ? live
      : null;
  const card: WbIndexTemp = liveBrk
    ? (() => {
        const basePrice = (baseCard.pe as number) * 35.82;
        const coef = liveBrk.price / basePrice;
        return {
          ...baseCard,
          pe: Math.round((liveBrk.price / 35.82) * 100) / 100,
          secondaryValue:
            baseCard.secondaryValue == null
              ? null
              : Math.round(baseCard.secondaryValue * coef * 100) / 100,
          currentDrawdown:
            baseCard.currentDrawdown == null
              ? null
              : Math.round(((1 + baseCard.currentDrawdown / 100) * coef - 1) * 10000) / 100,
          note: baseCard.note.replaceAll("收盘价", "盘中价"),
        };
      })()
    : baseCard;
  const dateLabel = liveBrk
    ? `盘中 ${liveTimeText(liveBrk.quoteTime)}`
    : /^\d{4}-\d{2}-\d{2}$/.test(card.date)
      ? `${Number(card.date.slice(5, 7))}月${Number(card.date.slice(8, 10))}日`
      : "—";
  const num2 = (v: number | null) => (v == null ? "—" : fmt(v, 2));
  const ddText = (v: number | null) => (v == null ? "—" : `${fmt(v, 2)}%`);
  const pctText = (v: number | null) =>
    v == null ? "—" : `${fmt(v, Number.isInteger(v) ? 0 : 1)}%`;
  return (
    <article
      className="wb-card wb-card-hover flex h-full flex-col overflow-hidden"
      aria-label={`${card.name}指数温度，数据日期 ${card.date || "暂无"}`}
    >
      <div className="flex items-baseline justify-between gap-3 bg-[var(--idx-strip-bg)] px-[18px] py-3 max-[400px]:px-4">
        <h4 className="wb1-serif min-w-0 truncate text-[16px] font-bold leading-snug text-[var(--idx-strip-text)]">
          {card.name} 指数温度
        </h4>
        <span className="wb1-num shrink-0 whitespace-nowrap text-xs text-[var(--idx-strip-dim)]">
          {dateLabel}
        </span>
      </div>
      <div className="flex flex-1 flex-col px-[18px] pb-4 pt-4 max-[400px]:px-4">
        <div className="grid grid-cols-2 gap-4">
          <div className="min-w-0">
            <div className="text-xs text-[var(--faint)]">最新PE</div>
            <div className="wb1-num mt-1.5 whitespace-nowrap text-[clamp(30px,7.5vw,40px)] font-semibold leading-none text-[var(--text)]">
              {num2(card.pe)}
            </div>
            <div className="mt-2.5 whitespace-nowrap text-[13.5px] leading-snug text-[var(--dim)]">
              {card.secondaryLabel}{" "}
              <span className="wb1-num font-semibold text-[var(--text)]">
                {card.secondaryValue == null
                  ? "—"
                  : `${fmt(card.secondaryValue, 2)}${card.secondaryUnit}`}
              </span>
            </div>
            <div className="mt-1.5 text-[13px] leading-snug text-[var(--dim)]">
              {card.tenYearLabel}{" "}
              <span className="wb1-num whitespace-nowrap text-[17px] font-bold text-[var(--idx-orange)]">
                {pctText(card.tenYearPercentile)}
              </span>
            </div>
          </div>
          <div className="min-w-0 border-l border-[var(--border-soft)] pl-4">
            <div className="text-xs text-[var(--faint)]">当前回撤幅度</div>
            <div
              className={`wb1-num mt-1.5 whitespace-nowrap text-[clamp(30px,7.5vw,40px)] font-semibold leading-none ${
                card.currentDrawdown == null || card.currentDrawdown === 0
                  ? "text-[var(--dim)]"
                  : "text-[var(--down)]"
              }`}
            >
              {ddText(card.currentDrawdown)}
            </div>
            <div className="mt-2.5 whitespace-nowrap text-[13.5px] leading-snug text-[var(--dim)]">
              收盘距离前高
            </div>
            <div className="mt-1.5 text-[13.5px] leading-snug text-[var(--dim)]">
              参考本轮回撤{" "}
              <span className="wb1-num whitespace-nowrap font-bold text-[var(--idx-purple)]">
                {ddText(card.referenceDrawdown)}
              </span>
              <span className="wb1-num block whitespace-nowrap text-xs text-[var(--faint)]">
                （{card.referencePeriod}）
              </span>
            </div>
          </div>
        </div>
        <div className="mt-4 border-t border-[var(--border-soft)] pt-3.5">
          <div className="text-[13px] text-[var(--dim)]">PE-TTM历史分位</div>
          <div className="mt-2 grid grid-cols-3 gap-4">
            {(
              [
                ["过去1年", card.percentiles.y1],
                ["过去5年", card.percentiles.y5],
                ["过去10年", card.percentiles.y10],
              ] as const
            ).map(([label, v]) => (
              <div key={label} className="min-w-0 text-left">
                <div className="whitespace-nowrap text-xs text-[var(--faint)]">{label}</div>
                <div className="wb1-num mt-1 whitespace-nowrap text-[22px] font-semibold leading-none text-[var(--text)]">
                  {pctText(v)}
                </div>
                <div
                  aria-hidden
                  className="mt-2 h-[5px] overflow-hidden rounded-full bg-[var(--track)]"
                >
                  <div
                    className="h-full rounded-full bg-[var(--idx-blue)]"
                    style={{ width: `${v == null ? 0 : Math.min(100, Math.max(0, v))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
        <p className="mt-3.5 text-[11px] leading-relaxed text-[var(--faint)]">{card.note}</p>
      </div>
    </article>
  );
}

// 市场温度四卡对称 (2026-12-24, owner: 四个卡片对称的）: 红利 /
// VIX / VXN / CNN share one card structure, one value size and a
// 2x2 grid (4 across on desktop) — the dividend hero span is
// gone; its 估值/拥挤/情绪 sub-bars sit compactly inside its card
// in the same slot the other cards use for range stats. Titles,
// subs and scale labels are the test build's.
const TEMP_META: Record<
  string,
  {
    title: string;
    sub: string;
    unit: string;
    decimals: number;
    max: number;
    segments: [number, number, string][];
    marks: { v: number; label: string }[];
    historyLabel: string;
    /** Delta vs yesterday prints as points (dividend/CNN) or %. */
    deltaPct: boolean;
  }
> = {
  dividend: {
    title: "红利温度计",
    sub: "南方基金 · 每日收盘后",
    unit: "°",
    decimals: 0,
    max: 100,
    segments: [
      [0, 20, "var(--down)"],
      [20, 80, "var(--chip-bg)"],
      [80, 100, "var(--up)"],
    ],
    marks: [
      { v: 0, label: "0°" },
      { v: 30, label: "30°" },
      { v: 50, label: "50°" },
      { v: 80, label: "80°" },
      { v: 100, label: "100°" },
    ],
    historyLabel: "官方温度",
    deltaPct: false,
  },
  vix: {
    title: "VIX",
    sub: "CBOE 波动率指数",
    unit: "",
    decimals: 2,
    max: 50,
    segments: [
      [0, 15, "var(--down)"],
      [15, 35, "var(--chip-bg)"],
      [35, 50, "var(--up)"],
    ],
    marks: [
      { v: 10, label: "10" },
      { v: 15, label: "15" },
      { v: 25, label: "25" },
      { v: 35, label: "35" },
      { v: 50, label: "50" },
    ],
    historyLabel: "日线",
    deltaPct: true,
  },
  vxn: {
    title: "VXN",
    sub: "纳指波动率指数",
    unit: "",
    decimals: 2,
    max: 60,
    segments: [
      [0, 20, "var(--down)"],
      [20, 40, "var(--chip-bg)"],
      [40, 60, "var(--up)"],
    ],
    marks: [
      { v: 12, label: "12" },
      { v: 20, label: "20" },
      { v: 30, label: "30" },
      { v: 40, label: "40" },
      { v: 55, label: "55" },
    ],
    historyLabel: "日线",
    deltaPct: true,
  },
  cnn: {
    // Short title (2026-12-24): 「CNN 恐惧贪婪」+ 中性 badge
    // clipped to 「CNN 恐惧…」 at phone card width; CNN stays
    // in the sub-line.
    title: "恐惧贪婪",
    sub: "CNN Business",
    unit: "",
    decimals: 1,
    max: 100,
    segments: [
      [0, 25, "var(--down)"],
      [25, 75, "var(--chip-bg)"],
      [75, 100, "var(--up)"],
    ],
    marks: [
      { v: 0, label: "0 恐惧" },
      { v: 25, label: "25" },
      { v: 50, label: "50" },
      { v: 75, label: "75" },
      { v: 100, label: "100" },
    ],
    historyLabel: "日线",
    deltaPct: false,
  },
};

const TEMP_SOURCE_SHORT: Record<string, string> = {
  dividend: "南方基金",
  vix: "Yahoo",
  vxn: "Yahoo",
  cnn: "CNN",
};

function TempCard({
  temp,
  thresholds,
  live,
}: {
  temp: WbTemp;
  thresholds: Thresholds;
  live?: LiveQuote;
}) {
  const meta = TEMP_META[temp.key] ?? TEMP_META.cnn;
  if (!meta) return null;
  const hist = temp.history;
  const histUp = hist.length > 1 && (hist[hist.length - 1] as number) >= (hist[0] as number);
  // Range extremes: server rangeHigh/Low (VIX/VXN = 90 trading days
  // of daily intraday high/low, 行情软件口径; CNN = close caliber,
  // no OHLC exists), with today's live day high/low overlaid so a
  // fresh spike extends the range immediately. Falls back to the
  // stored history extremes for older payloads.
  const liveFresh =
    live != null && Date.now() - Date.parse(live.quoteTime) < 4 * 24 * 3600_000;
  const histMin =
    temp.rangeLow ??
    (hist.length > 0 ? Math.min(...hist) : null);
  const histMax =
    temp.rangeHigh ??
    (hist.length > 0 ? Math.max(...hist) : null);
  const rangeLow =
    histMin != null && liveFresh && live?.dayLow != null && live.dayLow > 0
      ? Math.min(histMin, live.dayLow)
      : histMin;
  const rangeHigh =
    histMax != null && liveFresh && live?.dayHigh != null && live.dayHigh > 0
      ? Math.max(histMax, live.dayHigh)
      : histMax;
  const rangeDays = temp.rangeDays > 0 ? temp.rangeDays : hist.length;
  const rangeBasisLabel =
    temp.rangeBasis === "intraday"
      ? "盘中极值"
      : temp.rangeBasis === "official"
        ? "官方日频"
        : "收盘口径";
  const statusHead = temp.status.split(" · ")[0] ?? temp.status;
  // Badge colour follows the status word itself （高温 77° is hot
  // even below the old ≥80 line), so it always agrees with the
  // label it sits on.
  const badgeCls = zoneBadgeCls(temp.value == null ? "none" : statusBadgeTone(statusHead));
  const statusTail = temp.status.includes(" · ")
    ? temp.status.split(" · ").slice(1).join(" · ")
    : "";
  // Yesterday = the live quote's own prevClose (same source as
  // the print it sits beside). The stored history's second-last
  // point is NOT reliably yesterday: whether today's intraday
  // bar has been written yet varies by series, so VXN showed
  // 前日 as 昨日 with the delta sign flipped (2026-12-30 full
  // self-test: card +1.05% vs actual -2.17%). Dividend has no
  // live leg; its official history tail is exact.
  const prev =
    live?.prevClose ?? (hist.length > 1 ? (hist[hist.length - 2] as number) : null);
  const delta =
    temp.value != null && prev != null
      ? meta.deltaPct
        ? prev !== 0
          ? ((temp.value - prev) / prev) * 100
          : null
        : temp.value - prev
      : null;
  const thr = thresholds as unknown as Record<string, number>;
  const thrLow = thr[`${temp.key}Low`];
  const thrHigh = thr[`${temp.key}High`];
  const rangePos =
    temp.value != null && rangeLow != null && rangeHigh != null && rangeHigh > rangeLow
      ? Math.round(((temp.value - rangeLow) / (rangeHigh - rangeLow)) * 100)
      : null;
  return (
    <article
      className="wb-card wb-card-hover flex h-full flex-col overflow-hidden p-[18px] max-[400px]:p-[15px_14px]"
      aria-label={`${meta.title}（${meta.sub}）`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="h-[20px] truncate text-[14.5px] font-[650] leading-[1.35] text-[var(--text)]">
            {meta.title}
          </div>
          <div className="mt-[3px] h-4 whitespace-nowrap text-[11.5px] leading-4 text-[var(--faint)]">
            {meta.sub}
          </div>
        </div>
        <span className={`shrink-0 whitespace-nowrap rounded-full px-[9px] py-[3px] text-[11px] font-[650] leading-normal ${badgeCls}`}>
          {statusHead}
        </span>
      </div>
      {/* Fixed-height value block so the scale bar starts at the
          same y on all four cards whether 昨日/差值 sits beside
          the big number (红利/CNN) or wraps under it (VIX/VXN). */}
      <div className="mt-3 flex h-[76px] flex-wrap content-start items-baseline gap-x-2 gap-y-1 min-[820px]:h-11">
        <FlashNumber
          value={temp.value}
          text={temp.value != null ? fmt(temp.value, meta.decimals) : "暂无"}
          className={`wb1-num text-[clamp(34px,8vw,44px)] font-semibold leading-none ${priceCls(delta)}`}
        />
        {meta.unit ? (
          <span className={`text-[13px] ${priceCls(delta)}`}>{meta.unit}</span>
        ) : null}
        {prev != null ? (
          <span className="ml-auto shrink-0 whitespace-nowrap text-right text-xs leading-[1.45] text-[var(--faint)]">
            昨日{" "}
            <span className="wb1-num text-[13px] text-[var(--dim)]">
              {fmt(prev, meta.decimals)}
              {meta.unit}
            </span>
            {delta != null ? (
              <>
                <br />
                <span className={`wb1-num text-[13px] ${moveCls(delta)}`}>
                  {meta.deltaPct ? `${signed(delta, 2)}%` : `${signed(delta, meta.decimals)}${meta.unit}`}
                </span>
              </>
            ) : null}
          </span>
        ) : null}
      </div>
      <div className="mt-4">
        {temp.key === "dividend" ? (
          <div>
            <div
              className="relative h-[6px] rounded-[3px]"
              role="img"
              aria-label={`${meta.title} ${temp.value != null ? fmt(temp.value, meta.decimals) : "暂无数据"}，${temp.status}`}
              style={{
                background:
                  "linear-gradient(90deg,var(--down),#7fae6d 30%,#d9b45c 55%,#d97c4a 78%,var(--up))",
              }}
            >
              {temp.value != null ? (
                <span
                  aria-hidden
                  className="absolute top-1/2 h-[15px] w-[15px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-[var(--gold)] bg-[var(--surface-3)] shadow-[0_2px_8px_rgb(0_0_0/0.35)]"
                  style={{ left: `${Math.min(100, Math.max(0, temp.value))}%` }}
                />
              ) : null}
            </div>
            <div className="wb1-num mt-[7px] flex justify-between text-[10.5px] text-[var(--faint)]">
              {meta.marks.map((m) => (
                <span key={m.label} className="whitespace-nowrap">{m.label}</span>
              ))}
            </div>
          </div>
        ) : (
          <ScaleBarMemo
            max={meta.max}
            value={temp.value}
            segments={meta.segments}
            marks={meta.marks}
            ariaLabel={`${meta.title} ${temp.value != null ? fmt(temp.value, meta.decimals) : "暂无数据"}，${temp.status}`}
          />
        )}
      </div>
      {temp.sub ? (
        <dl className="mt-3 grid min-h-[34px] grid-cols-3 gap-2.5" aria-label="红利温度计分项">
          {(
            [
              ["估值", temp.sub.valuation],
              ["拥挤", temp.sub.crowding],
              ["情绪", temp.sub.sentiment],
            ] as const
          ).map(([label, v]) => (
            <div key={label} className="min-w-0">
              <div className="flex items-baseline justify-between gap-1">
                <dt className="whitespace-nowrap text-[11.5px] text-[var(--dim)]">{label}</dt>
                <dd className="wb1-num whitespace-nowrap text-[13px] font-semibold text-[var(--text)]">
                  {v != null ? `${fmt(v, 0)}°` : "—"}
                </dd>
              </div>
              <div aria-hidden className="mt-1.5 h-1 overflow-hidden rounded-sm bg-[var(--chip-bg)]">
                <div
                  className="h-full rounded-sm bg-[linear-gradient(90deg,var(--gold),var(--up))]"
                  style={{ width: `${v != null ? Math.min(100, Math.max(0, v)) : 0}%` }}
                />
              </div>
            </div>
          ))}
        </dl>
      ) : hist.length > 1 ? (
        /* Two segments that wrap as units (2026-12-24, owner:
           有字没显示出来 — the one-line 「90日低…高…盘中极值」
           clipped at the card edge on phones): the range itself
           never breaks, the 口径 label drops to a second line
           when the card is narrow. min-h matches the dividend
           sub-block so sparklines stay level across the row. */
        <dl className="mt-3 flex min-h-[34px] flex-wrap content-start gap-x-1.5 gap-y-0.5 text-[11.5px] leading-[1.45] text-[var(--faint)]">
          <span
            className="whitespace-nowrap"
            title={`近${rangeDays}个交易日最低 ${rangeLow != null ? fmt(rangeLow, meta.decimals) : "—"} · 最高 ${rangeHigh != null ? fmt(rangeHigh, meta.decimals) : "—"}（${rangeBasisLabel}口径）`}
          >
            {rangeDays}日{" "}
            <span className="wb1-num text-[var(--dim)]">
              {rangeLow != null ? fmt(rangeLow, meta.decimals) : "—"}
              {"–"}
              {rangeHigh != null ? fmt(rangeHigh, meta.decimals) : "—"}
            </span>
          </span>
          <span className="whitespace-nowrap text-[10px] leading-[1.7] text-[var(--faint)]">
            {rangeBasisLabel}
          </span>
        </dl>
      ) : (
        <div className="mt-3 min-h-[34px] text-[11.5px] leading-[1.45] text-[var(--faint)]">区间积累中</div>
      )}
      {hist.length > 1 ? (
        <div className="mt-3">
          <SparklineMemo
            values={hist}
            up={histUp}
            ariaLabel={`${meta.title}近 ${hist.length} 个交易日${meta.historyLabel}走势`}
            className="h-[34px] w-full"
          />
        </div>
      ) : (
        <div className="mt-3 flex h-[34px] items-center text-[11px] text-[var(--faint)]">走势积累中</div>
      )}
      <div className="mt-auto pt-[13px]">
        {/* Fixed-height foot: the border line and the status pill
            sit at the same y on all four cards even though only
            红利 carries the 宜适度防御 advice line. */}
        <div className="flex h-[104px] flex-col border-t border-[var(--border-soft)] pt-[11px] min-[820px]:h-[84px]">
          {statusTail ? (
            <p className="mb-1.5 text-[11.5px] leading-snug text-[var(--dim)]">{statusTail}</p>
          ) : null}
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[11.5px] text-[var(--faint)]">
            {rangePos != null ? (
              <span className="whitespace-nowrap">
                近{rangeDays}日区间位 <span className="wb1-num text-[var(--dim)]">{rangePos}%</span>
              </span>
            ) : null}
            {thrLow != null && thrHigh != null ? (
              <span className="whitespace-nowrap">
                阈值{" "}
                <span className="wb1-num text-[var(--dim)]">
                  ≤{thrLow}
                  {meta.unit} / ≥{thrHigh}
                  {meta.unit}
                </span>
              </span>
            ) : null}
          </div>
          <div
            className="mt-auto flex items-center gap-2 whitespace-nowrap pt-1.5"
            title={`${temp.note} 来源：${temp.source}`}
          >
            {/* temp.live only means a live-layer print exists; the
                bright-green 盘中实时 pill additionally requires the
                print to be fresh (<6min, Beijing-stamped date) —
                a US-close VIX print at Beijing afternoon is 最近价,
                and so is VXN's ~15min-delayed Yahoo print, which a
                20-minute window used to pass as 实时. */}
            {(() => {
              const printMs =
                temp.date.length > 10
                  ? Date.parse(`${temp.date.replace(" ", "T")}:00+08:00`)
                  : Number.NaN;
              const ageMs = Date.now() - printMs;
              const fresh = temp.live && ageMs > -5 * 60_000 && ageMs < 6 * 60_000;
              return (
                <LivePill
                  on={fresh}
                  label={
                    fresh
                      ? `盘中实时 ${temp.date.slice(11, 16)}`
                      : temp.key === "dividend"
                        ? // Shortened from 每日收盘后 (2026-12-24):
                          // the long pill squeezed the source
                          // into 「南…」; the sub-line under the
                          // title already says 每日收盘后.
                          `收盘后 ${temp.date ? temp.date.slice(5, 10) : ""}`.trim()
                        : temp.date.length > 10
                          ? `最近价 ${temp.date.slice(11, 16)}`
                          : `日线 ${temp.date ? temp.date.slice(5, 10) : ""}`.trim()
                  }
                  title={temp.date || undefined}
                />
              );
            })()}
            {/* Source never ellipsizes (owner: 有字没显示出来）:
                short names only, full source in the row title. */}
            <span className="ml-auto shrink-0 whitespace-nowrap text-[10.5px] text-[var(--faint)]">
              {/* VIX rides Sina's real-time print when it is the
                  fresher leg (2026-12-30); name the actual source. */}
              {temp.key === "vix" && live?.source.includes("新浪")
                ? "新浪"
                : (TEMP_SOURCE_SHORT[temp.key] ?? temp.source)}
            </span>
          </div>
        </div>
      </div>
    </article>
  );
}

/** 创业板 / 中证红利比值卡 (2026-12-30, owner: 按他的完整复制，
 *  不用我的数据和要求了）: entry card under the four temperature
 *  cards, same discipline as the overview it opens — 5 年滚动
 *  分位（近 1250 交易日）≤5% 切创业板 / ≥99% 卖回红利，中间
 *  中性区间. Percentile from the same history + model as the
 *  overview (prefetched idle, quantized live tail, silent).
 *  两腿整对口径： ratio only when both legs same-source /
 *  same-date / same freshness (styleRatioPair); footer names
 *  the source and both leg print times. */
function StyleRatioCard({
  chinext,
  dividend,
  markets,
  onOpen,
}: {
  chinext: LiveQuote | undefined;
  dividend: LiveQuote | undefined;
  markets: LiveData["markets"] | undefined;
  onOpen: () => void;
}) {
  const pair = styleRatioPair(chinext, dividend, markets);
  const ratio = pair.ratio;
  const history = useQuery({
    ...styleRatioOverviewQuery,
    notifyOnChangeProps: ["data"],
  });
  const basePoints = history.data?.points;
  const ratioPrint = ratio != null ? Math.round(ratio * 10000) / 10000 : null;
  const pairConsistent = pair.consistent;
  const printIso =
    chinext && dividend
      ? chinext.quoteTime < dividend.quoteTime
        ? chinext.quoteTime
        : dividend.quoteTime
      : (chinext?.quoteTime ?? dividend?.quoteTime ?? "");
  // Model from daily history only (identity frozen by
  // stabilizeOverview); the live percentile overlays as text —
  // a 15s tick must never rebuild the 16y model （页面为啥有刷新）.
  const model = useMemo(
    () => (basePoints && basePoints.length > 0 ? buildRatioModel(basePoints) : null),
    [basePoints],
  );
  const quoteDate = printIso ? bjDateText(printIso) : "";
  const liveStats = useMemo(
    () =>
      model && pairConsistent && ratioPrint != null
        ? liveRatioStats(model, ratioPrint, quoteDate)
        : null,
    [model, pairConsistent, ratioPrint, quoteDate],
  );
  const pctNow = liveStats
    ? liveStats.pct
    : model
      ? (model.pct[model.pct.length - 1] ?? null)
      : null;
  const zone =
    pctNow == null
      ? {
          // Ratio present but history still loading is not
          // "暂无数据" (2026-12-31 audit capture showed both).
          label: ratio != null && !history.isError ? "分位加载中" : "暂无数据",
          tone: "none" as BadgeTone,
        }
      : pctNow <= RATIO_BUY_PCT
        ? { label: "买点区", tone: "extreme-cold" as BadgeTone }
        : pctNow >= RATIO_SELL_PCT
          ? { label: "卖点区", tone: "extreme-hot" as BadgeTone }
          : { label: "中性区间", tone: "neutral" as BadgeTone };
  const intraday = pair.intraday;
  const pillLabel = pair.pillLabel;
  return (
    <article
      className="wb-card wb-card-hover mt-3 cursor-pointer overflow-hidden p-[18px] max-[400px]:p-[15px_14px]"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      aria-label={`创业板 / 中证红利比值 ${ratio != null ? fmt(ratio, 4) : "暂无数据"}，5 年滚动分位 ${pctNow != null ? `${fmt(pctNow, 1)}%` : zone.label}，${zone.label}，点开查看比值总览`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="h-[20px] truncate text-[14.5px] font-[650] leading-[1.35] text-[var(--text)]">
          创业板 / 中证红利
        </div>
        <span
          className={`shrink-0 whitespace-nowrap rounded-full px-[9px] py-[3px] text-[11px] font-[650] leading-normal ${zoneBadgeCls(zone.tone)}`}
        >
          {zone.label}
        </span>
      </div>
      <div className="mt-3 flex items-end justify-between gap-4">
        <FlashNumber
          value={ratio}
          text={ratio != null ? fmt(ratio, 4) : "—"}
          className="wb1-num text-[clamp(30px,7.2vw,40px)] font-semibold leading-none text-[var(--text)]"
        />
        <dl className="shrink-0 space-y-1 text-right text-[12.5px] leading-[1.45]">
          <div className="whitespace-nowrap">
            <dt className="inline text-[var(--faint)]">创业板指 </dt>
            <dd className="wb1-num inline font-semibold text-[var(--dim)]">
              {chinext ? fmt(chinext.price, 2) : "—"}
            </dd>
          </div>
          <div className="whitespace-nowrap">
            <dt className="inline text-[var(--faint)]">中证红利 </dt>
            <dd className="wb1-num inline font-semibold text-[var(--dim)]">
              {dividend ? fmt(dividend.price, 2) : "—"}
            </dd>
          </div>
          <div className="whitespace-nowrap">
            <dt className="inline text-[var(--faint)]">5年分位 </dt>
            <dd className="wb1-num inline font-semibold text-[var(--dim)]">
              {pctNow != null ? `${fmt(pctNow, 1)}%` : "—"}
            </dd>
          </div>
        </dl>
      </div>
      <div className="mt-4">
        <div
          className="relative"
          role="img"
          aria-label={`5 年滚动分位 0 至 100，5% 以下切创业板，99% 以上卖回红利，当前 ${pctNow != null ? `${fmt(pctNow, 1)}%` : zone.label}`}
        >
          <div
            aria-hidden
            className="h-[6px] w-full rounded-full"
            style={{
              background:
                "linear-gradient(90deg,#14b8a6,#22c55e 35%,#eab308 65%,#f97316 85%,#ef4444)",
            }}
          />
          {pctNow != null ? (
            <span
              aria-hidden
              className="absolute top-1/2 h-[13px] w-[13px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--surface)] bg-[var(--text)] shadow-[0_2px_8px_rgb(0_0_0/0.35)]"
              style={{ left: `${Math.min(100, Math.max(0, pctNow))}%` }}
            />
          ) : null}
        </div>
        {/* Labels pinned to the bar ends, not centred on the 5% /
            99% ticks: centred at 5% the buy label overflowed the
            card's left edge and clipped (2026-12-30 self-test). */}
        <div className="wb1-num relative mt-[7px] h-4 text-[11px] leading-4">
          <span className="absolute left-0 whitespace-nowrap font-semibold text-[var(--down)]">
            5% 切创业板
          </span>
          <span className="absolute right-0 whitespace-nowrap font-semibold text-[var(--up)]">
            99% 卖回红利
          </span>
        </div>
      </div>
      <div className="mt-3 border-t border-[var(--border-soft)] pt-[11px]">
        <div className="flex items-center gap-2">
          <LivePill on={intraday} label={pillLabel} title={printIso || undefined} />
          <span className="ml-auto shrink-0 whitespace-nowrap text-[11.5px] font-medium text-[var(--accent)]">
            点开总览 ›
          </span>
        </div>
        {pair.sourceLine ? (
          <div className="wb1-num mt-1.5 text-[10.5px] leading-relaxed text-[var(--faint)]" title={pair.sourceLine}>
            {pair.sourceLine}
          </div>
        ) : null}
      </div>
    </article>
  );
}

const THRESHOLD_ROWS: { label: string; low: keyof Thresholds; high: keyof Thresholds; unit: string }[] = [
  { label: "红利温度计", low: "dividendLow", high: "dividendHigh", unit: "°" },
  { label: "VIX", low: "vixLow", high: "vixHigh", unit: "" },
  { label: "VXN", low: "vxnLow", high: "vxnHigh", unit: "" },
  { label: "CNN 恐惧贪婪", low: "cnnLow", high: "cnnHigh", unit: "" },
];

type AlertConfig = ApiResponse<typeof api, "getAlertConfig">;
type ChannelId = "bark" | "email" | "sms" | "voice";

const inputCls =
  "h-12 w-full rounded-xl border border-[var(--border-soft)] bg-[var(--input-bg)] px-3.5 text-[15px] text-[var(--text)] outline-none transition placeholder:text-[var(--faint)] focus:border-[var(--gold)] focus:ring-4 focus:ring-[var(--wb1-glow)]";

function ConfigField({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-[var(--dim)]">{label}</span>
      {children}
      {hint ? <span className="mt-1.5 block text-[11px] leading-relaxed text-[var(--faint)]">{hint}</span> : null}
    </label>
  );
}

/** Bark / 邮件 / 短信 / 电话四通道配置：Bark 填 iPhone App 的
 *  Device Key 即可推送；其余通道填自己服务商的配置。密钥只写不
 *  回显。保存、测试发送、发送日志都在这里。 */
function AlertChannelsPanel() {
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: ["alert-config"],
    queryFn: () => api.getAlertConfig({}),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const [drafts, setDrafts] = useState<Record<string, Record<string, string | boolean | number>>>({});
  const [secrets, setSecrets] = useState<Record<ChannelId, string>>({ bark: "", email: "", sms: "", voice: "" });
  const [clearSecrets, setClearSecrets] = useState<Record<ChannelId, boolean>>({
    bark: false,
    email: false,
    sms: false,
    voice: false,
  });
  const [cooldownDraft, setCooldownDraft] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["alert-config"] });
    void queryClient.invalidateQueries({ queryKey: ["workbench"] });
  };
  const saveMut = useMutation({
    mutationFn: (args: Parameters<typeof api.saveAlertChannel>[0]) => api.saveAlertChannel(args),
    onSuccess: (r) => {
      setResults((prev) => ({ ...prev, [r.channel]: r.message }));
      setSecrets((prev) => ({ ...prev, [r.channel]: "" }));
      setClearSecrets((prev) => ({ ...prev, [r.channel]: false }));
      setDrafts((prev) => ({ ...prev, [r.channel]: {} }));
      setCooldownDraft(null);
      invalidate();
    },
    onError: (e, args) =>
      setResults((prev) => ({
        ...prev,
        [args.channel]: e instanceof Error ? e.message : "保存失败，请重试。",
      })),
  });
  const testMut = useMutation({
    mutationFn: (channel: ChannelId) => api.testAlertChannel({ channel }),
    onSuccess: (r) => {
      setResults((prev) => ({
        ...prev,
        [r.channel]: r.ok ? `测试发送成功：${r.detail}` : `测试发送失败：${r.detail}`,
      }));
      invalidate();
    },
    onError: (e, channel) =>
      setResults((prev) => ({
        ...prev,
        [channel]: e instanceof Error ? e.message : "测试发送失败，请重试。",
      })),
  });

  if (q.isPending) return <p className="mt-3 text-sm text-[var(--dim)]">正在读取提醒通道配置…</p>;
  if (q.isError || !q.data) {
    return (
      <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
        提醒通道配置仅所有者可查看与修改。
      </p>
    );
  }
  const cfg: AlertConfig = q.data;
  const val = (channel: ChannelId, field: string): string | boolean | number => {
    const draft = drafts[channel]?.[field];
    if (draft !== undefined) return draft;
    const server = (cfg[channel] as Record<string, unknown>)[field];
    return typeof server === "string" || typeof server === "boolean" || typeof server === "number"
      ? server
      : "";
  };
  const setVal = (channel: ChannelId, field: string, v: string | boolean | number) =>
    setDrafts((prev) => ({ ...prev, [channel]: { ...prev[channel], [field]: v } }));
  const cooldown = cooldownDraft ?? String(cfg.cooldownHours);

  const save = (channel: ChannelId) => {
    const base = {
      channel,
      enabled: Boolean(val(channel, "enabled")),
      cooldownHours: Number(cooldown) || 0,
      secret: secrets[channel] || undefined,
      clearSecret: clearSecrets[channel] || undefined,
    };
    if (channel === "bark") {
      saveMut.mutate({
        ...base,
        barkServer: String(val(channel, "server")),
        barkGroup: String(val(channel, "group")),
        barkLevel: String(val(channel, "level")) as "active" | "timeSensitive" | "critical",
        barkSound: String(val(channel, "sound")),
        barkCall: Boolean(val(channel, "call")),
      });
    } else if (channel === "email") {
      saveMut.mutate({
        ...base,
        host: String(val(channel, "host")),
        port: Number(val(channel, "port")) || 465,
        secure: Boolean(val(channel, "secure")),
        user: String(val(channel, "user")),
        from: String(val(channel, "from")),
        to: String(val(channel, "to")),
      });
    } else if (channel === "sms") {
      saveMut.mutate({
        ...base,
        provider: String(val(channel, "provider")) as "webhook" | "twilio" | "aliyun",
        to: String(val(channel, "to")),
        webhookUrl: String(val(channel, "webhookUrl")),
        accountSid: String(val(channel, "accountSid")),
        from: String(val(channel, "from")),
        accessKeyId: String(val(channel, "accessKeyId")),
        signName: String(val(channel, "signName")),
        templateCode: String(val(channel, "templateCode")),
      });
    } else {
      saveMut.mutate({
        ...base,
        provider: String(val(channel, "provider")) as "webhook" | "twilio",
        to: String(val(channel, "to")),
        webhookUrl: String(val(channel, "webhookUrl")),
        accountSid: String(val(channel, "accountSid")),
        from: String(val(channel, "from")),
      });
    }
  };

  const channelHead = (channel: ChannelId, title: string) => (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm font-semibold text-[var(--text)]">{title}</span>
      <span
        className={`rounded-full px-2.5 py-1 text-[11px] font-medium ${
          cfg[channel].configured && cfg[channel].enabled
            ? "bg-[var(--down)]/14 text-[var(--down)]"
            : cfg[channel].configured
              ? "bg-[var(--gold)]/14 text-[var(--gold)]"
              : "bg-[var(--veil)] text-[var(--dim)]"
        }`}
      >
        {cfg[channel].configured
          ? cfg[channel].enabled
            ? "已启用"
            : "已配置 · 未启用"
          : "未配置"}
      </span>
      <label className="ml-auto flex items-center gap-1.5 text-xs text-[var(--dim)]">
        <input
          type="checkbox"
          aria-label={`${title}启用开关`}
          checked={Boolean(val(channel, "enabled"))}
          onChange={(e) => setVal(channel, "enabled", e.target.checked)}
          className="h-4 w-4"
        />
        启用
      </label>
    </div>
  );

  const channelFoot = (channel: ChannelId) => (
    <div className="mt-3">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={saveMut.isPending}
          onClick={() => save(channel)}
          className="h-[46px] rounded-[13px] bg-[var(--accent)] px-[22px] text-[14.5px] font-semibold text-[var(--on-accent)] shadow-[0_10px_24px_var(--wb1-glow)] transition hover:bg-[var(--accent-strong)] active:scale-[0.97] disabled:opacity-50 disabled:shadow-none"
        >
          保存配置
        </button>
        <button
          type="button"
          disabled={testMut.isPending || !cfg[channel].configured}
          onClick={() => testMut.mutate(channel)}
          className="h-[46px] rounded-[13px] border border-[var(--wb1-line)] px-5 text-[14.5px] font-semibold text-[var(--text)] transition hover:bg-[var(--surface-3)] active:scale-[0.97] disabled:opacity-50"
        >
          {testMut.isPending ? "发送中…" : "发送测试消息"}
        </button>
      </div>
      {results[channel] ? (
        <p role="status" className="mt-3 rounded-xl bg-[var(--veil)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
          {results[channel]}
        </p>
      ) : null}
    </div>
  );

  const secretField = (channel: ChannelId, label: string, hint: string) => (
    <ConfigField label={label} hint={hint}>
      <input
        {...FIELDS.saveAlertChannel.secret}
        aria-label={label}
        type="password"
        autoComplete="new-password"
        value={secrets[channel]}
        onChange={(e) => setSecrets((prev) => ({ ...prev, [channel]: e.target.value }))}
        placeholder={cfg[channel].hasSecret ? "已保存（不回显），留空不修改" : "尚未保存，请输入"}
        className={inputCls}
      />
      {cfg[channel].hasSecret ? (
        <label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--dim)]">
          <input
            type="checkbox"
            aria-label={`清除已保存的${label}`}
            checked={clearSecrets[channel]}
            onChange={(e) => setClearSecrets((prev) => ({ ...prev, [channel]: e.target.checked }))}
            className="h-3.5 w-3.5"
          />
          清除已保存密钥（保存时生效）
        </label>
      ) : null}
    </ConfigField>
  );

  const smsProvider = String(val("sms", "provider"));
  const voiceProvider = String(val("voice", "provider"));

  return (
    <div className="mt-5 border-t border-[var(--border-soft)] pt-5">
      <p className="text-[15px] font-semibold tracking-tight text-[var(--text)]">提醒方式配置（Bark / 邮件 / 短信 / 电话）</p>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        Bark 最省事：iPhone 装 Bark App、填 Device Key 就能收到推送。其余通道平台本身没有发送账号，填你自己的服务商配置即可用。触发时由服务端真实发送，密钥只存服务端、不回显、不进日志。未配置的通道不会发送，页面如实标注。
      </p>
      <div className="mt-3 max-w-xs">
        <ConfigField
          label="防重复冷却（小时）"
          hint="同一指标同一方向在此时间内只发一次（默认 24 小时；最短 30 分钟防重复，填 0 也按 30 分钟）。随任一通道「保存配置」一并保存。"
        >
          <input
            {...FIELDS.saveAlertChannel.cooldownHours}
            aria-label="防重复冷却小时数"
            type="number"
            value={cooldown}
            onChange={(e) => setCooldownDraft(e.target.value)}
            className={inputCls}
          />
        </ConfigField>
      </div>

      {/* Bark */}
      <div className="mt-4 rounded-2xl border border-[var(--border-soft)] bg-[var(--inset)] p-4 sm:p-5">
        {channelHead("bark", "Bark · iPhone 强提醒推送")}
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
          填写指引：iPhone 在 App Store 安装 Bark，打开 App 后首页会显示你的 Device Key，复制后粘贴到下面「Device Key」一栏，保存并打开启用开关，再点「发送测试消息」确认手机收到。Device Key 相当于推送密码，只填在这里，不要发到聊天里。
        </p>
        <div className="mt-2 rounded-xl bg-[var(--gold)]/10 px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--dim)]">
          <span className="font-semibold text-[var(--gold)]">没声音先查这三步（iPhone 端必做）：</span>
          ① 打开 Bark App，允许「重要警告」授权（App 内会弹授权，没弹就到下一步手动开）；
          ② iPhone「设置 → 通知 → Bark」，打开「重要警告」和「声音」；
          ③ 分组不要被静音（在通知中心长按 Bark 通知，可解除该分组静音）。
          未允许「重要警告」时，强提醒会降级成普通通知、最高音量不生效——这是没声音最常见的原因。
          当前选择发送参数：level={String(val("bark", "level"))}
          {String(val("bark", "level")) === "critical" ? " 重要警告 · volume=\"10\" 最高音量" : ""}
          {Boolean(val("bark", "call")) ? " · call=\"1\" 重复响铃约30秒" : " · 不重复响铃"}
          {" · sound="}
          {String(val("bark", "sound")) || (String(val("bark", "level")) === "critical" ? "alarm" : "默认")}
          ，保存后生效；测试结果和发送日志里会逐项显示实际参数。
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {secretField(
            "bark",
            "Device Key（必填）",
            "Bark App 首页复制的那串字符。只存服务端、不回显；留空保存表示不修改已存的 Key。",
          )}
          <ConfigField
            label="服务器地址"
            hint="默认官方服务器 https://api.day.app，一般不用改；自建 Bark 服务器填你的 https 地址"
          >
            <input
              {...FIELDS.saveAlertChannel.barkServer}
              aria-label="Bark 服务器地址"
              value={String(val("bark", "server"))}
              onChange={(e) => setVal("bark", "server", e.target.value)}
              placeholder="https://api.day.app"
              className={inputCls}
            />
          </ConfigField>
          <ConfigField label="分组" hint="推送在 Bark 里归到这个分组，留空用默认「数据分析管控台」">
            <input
              {...FIELDS.saveAlertChannel.barkGroup}
              aria-label="Bark 分组"
              value={String(val("bark", "group"))}
              onChange={(e) => setVal("bark", "group", e.target.value)}
              placeholder="数据分析管控台"
              className={inputCls}
            />
          </ConfigField>
          <ConfigField
            label="提醒级别"
            hint="强提醒（默认）：重要警告突破静音/专注模式 + 重复响铃约30秒 + 最高音量，需先在 iPhone 允许 Bark「重要警告」；时效性：专注模式下也能显示；普通：跟随系统通知设置"
          >
            <select
              aria-label="Bark 提醒级别"
              value={String(val("bark", "level"))}
              onChange={(e) => setVal("bark", "level", e.target.value)}
              className={inputCls}
            >
              <option value="critical">强提醒（突破静音·重复响铃·最高音量）</option>
              <option value="timeSensitive">时效性</option>
              <option value="active">普通</option>
            </select>
          </ConfigField>
          <ConfigField label="铃声" hint="强提醒默认 alarm 警报声；选「默认」时强提醒也用 alarm">
            <select
              aria-label="Bark 铃声"
              value={String(val("bark", "sound"))}
              onChange={(e) => setVal("bark", "sound", e.target.value)}
              className={inputCls}
            >
              <option value="">默认（强提醒用 alarm）</option>
              <option value="alarm">alarm · 警报</option>
              <option value="bell">bell · 铃铛</option>
              <option value="chime">chime · 风铃</option>
              <option value="glass">glass · 玻璃</option>
              <option value="horn">horn · 喇叭</option>
              <option value="newmail">newmail · 新邮件</option>
              <option value="newsflash">newsflash · 快讯</option>
              <option value="shake">shake · 摇晃</option>
              <option value="silence">silence · 静音</option>
            </select>
          </ConfigField>
        </div>
        <label className="mt-3 flex items-center gap-2 text-xs text-[var(--dim)]">
          <input
            type="checkbox"
            aria-label="Bark 重复响铃开关"
            checked={Boolean(val("bark", "call"))}
            onChange={(e) => setVal("bark", "call", e.target.checked)}
            className="h-4 w-4"
          />
          重复响铃约 30 秒（强提醒，默认开；关掉只响一次）
        </label>
        {channelFoot("bark")}
      </div>

      {/* 邮件 */}
      <div className="mt-3 rounded-2xl border border-[var(--border-soft)] bg-[var(--inset)] p-4 sm:p-5">
        {channelHead("email", "邮件 · SMTP")}
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--gold)]">
          注意：SMTP 直连默认被平台出口拦截，需先在 Muse 设置 → 权限 → Direct network protocols 把 email_smtp
          从 Deny 改为 Ask/Allow，否则测试发送会连接失败。Bark、短信与电话通道走 https，不受此限。
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <ConfigField label="SMTP 服务器" hint="QQ 邮箱 smtp.qq.com；163 邮箱 smtp.163.com；Gmail smtp.gmail.com">
            <input
              {...FIELDS.saveAlertChannel.host}
              aria-label="SMTP 服务器"
              value={String(val("email", "host"))}
              onChange={(e) => setVal("email", "host", e.target.value)}
              placeholder="smtp.qq.com"
              className={inputCls}
            />
          </ConfigField>
          <ConfigField label="端口 / 加密" hint="465 = SSL 直连；587 = STARTTLS。QQ/163 常用 465。">
            <div className="flex gap-2">
              <input
                {...FIELDS.saveAlertChannel.port}
                aria-label="SMTP 端口"
                type="number"
                value={String(val("email", "port"))}
                onChange={(e) => setVal("email", "port", Number(e.target.value))}
                className={inputCls}
              />
              <select
                aria-label="SMTP 加密方式"
                value={val("email", "secure") ? "ssl" : "starttls"}
                onChange={(e) => setVal("email", "secure", e.target.value === "ssl")}
                className={inputCls}
              >
                <option value="ssl">SSL（465）</option>
                <option value="starttls">STARTTLS（587）</option>
              </select>
            </div>
          </ConfigField>
          <ConfigField label="邮箱账号" hint="发件邮箱地址，如 you@qq.com">
            <input
              {...FIELDS.saveAlertChannel.user}
              aria-label="邮箱账号"
              value={String(val("email", "user"))}
              onChange={(e) => setVal("email", "user", e.target.value)}
              placeholder="you@qq.com"
              className={inputCls}
            />
          </ConfigField>
          {secretField(
            "email",
            "SMTP 密码 / 授权码",
            "QQ 邮箱：设置 → 账户 → 开启 SMTP 服务生成授权码（不是登录密码）；163：设置 → POP3/SMTP → 客户端授权密码；Gmail：应用专用密码。",
          )}
          <ConfigField label="发件地址（可选）" hint="留空则用邮箱账号作发件人">
            <input
              {...FIELDS.saveAlertChannel.from}
              aria-label="发件地址"
              value={String(val("email", "from"))}
              onChange={(e) => setVal("email", "from", e.target.value)}
              placeholder="与邮箱账号相同可留空"
              className={inputCls}
            />
          </ConfigField>
          <ConfigField label="收件邮箱" hint="提醒发到这个邮箱">
            <input
              {...FIELDS.saveAlertChannel.to}
              aria-label="收件邮箱"
              value={String(val("email", "to"))}
              onChange={(e) => setVal("email", "to", e.target.value)}
              placeholder="you@example.com"
              className={inputCls}
            />
          </ConfigField>
        </div>
        {channelFoot("email")}
      </div>

      {/* 短信 */}
      <div className="mt-3 rounded-2xl border border-[var(--border-soft)] bg-[var(--inset)] p-4 sm:p-5">
        {channelHead("sms", "短信")}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <ConfigField
            label="服务商"
            hint="Webhook：POST JSON {to, text} 到你的 https 地址；Twilio：国际短信；阿里云：国内短信（需签名+模板）"
          >
            <select
              aria-label="短信服务商"
              value={smsProvider}
              onChange={(e) => setVal("sms", "provider", e.target.value)}
              className={inputCls}
            >
              <option value="webhook">通用 Webhook</option>
              <option value="twilio">Twilio</option>
              <option value="aliyun">阿里云短信</option>
            </select>
          </ConfigField>
          <ConfigField label="接收手机号" hint="国内 11 位；Twilio 需带国家码如 +8613800138000">
            <input
              aria-label="短信接收手机号"
              value={String(val("sms", "to"))}
              onChange={(e) => setVal("sms", "to", e.target.value)}
              placeholder="13800138000"
              className={inputCls}
            />
          </ConfigField>
          {smsProvider === "webhook" ? (
            <>
              <ConfigField label="Webhook URL" hint="https 地址，服务端 POST JSON：{channel, to, text, subject}">
                <input
                  aria-label="短信 Webhook URL"
                  value={String(val("sms", "webhookUrl"))}
                  onChange={(e) => setVal("sms", "webhookUrl", e.target.value)}
                  placeholder="https://your-server.example.com/sms"
                  className={inputCls}
                />
              </ConfigField>
              {secretField("sms", "Bearer 令牌（可选）", "填写后请求带 Authorization: Bearer <令牌>")}
            </>
          ) : null}
          {smsProvider === "twilio" ? (
            <>
              <ConfigField label="Account SID" hint="Twilio 控制台首页的 Account SID（AC 开头）">
                <input
                  aria-label="Twilio Account SID（短信）"
                  value={String(val("sms", "accountSid"))}
                  onChange={(e) => setVal("sms", "accountSid", e.target.value)}
                  placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                  className={inputCls}
                />
              </ConfigField>
              <ConfigField label="发送号码" hint="Twilio 购买的号码，带国家码如 +14155550123">
                <input
                  aria-label="Twilio 发送号码（短信）"
                  value={String(val("sms", "from"))}
                  onChange={(e) => setVal("sms", "from", e.target.value)}
                  placeholder="+14155550123"
                  className={inputCls}
                />
              </ConfigField>
              {secretField("sms", "Auth Token", "Twilio 控制台的 Auth Token")}
            </>
          ) : null}
          {smsProvider === "aliyun" ? (
            <>
              <ConfigField label="AccessKey ID" hint="阿里云 RAM 访问密钥 ID（建议子账号，仅短信权限）">
                <input
                  aria-label="阿里云 AccessKey ID"
                  value={String(val("sms", "accessKeyId"))}
                  onChange={(e) => setVal("sms", "accessKeyId", e.target.value)}
                  placeholder="LTAIxxxxxxxxxxxxxxxx"
                  className={inputCls}
                />
              </ConfigField>
              <ConfigField label="短信签名" hint="阿里云短信服务里审核通过的签名名称">
                <input
                  aria-label="阿里云短信签名"
                  value={String(val("sms", "signName"))}
                  onChange={(e) => setVal("sms", "signName", e.target.value)}
                  placeholder="如 数据管控台"
                  className={inputCls}
                />
              </ConfigField>
              <ConfigField
                label="模板 CODE"
                hint="模板需含 ${content} 变量接收提醒全文，如「提醒：${content}」"
              >
                <input
                  aria-label="阿里云短信模板 CODE"
                  value={String(val("sms", "templateCode"))}
                  onChange={(e) => setVal("sms", "templateCode", e.target.value)}
                  placeholder="SMS_xxxxxxxxx"
                  className={inputCls}
                />
              </ConfigField>
              {secretField("sms", "AccessKey Secret", "与 AccessKey ID 配对的密钥")}
            </>
          ) : null}
        </div>
        {channelFoot("sms")}
      </div>

      {/* 电话 */}
      <div className="mt-3 rounded-2xl border border-[var(--border-soft)] bg-[var(--inset)] p-4 sm:p-5">
        {channelHead("voice", "电话 · 语音播报")}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <ConfigField
            label="服务商"
            hint="Webhook：POST JSON {to, text} 由你的服务拨打；Twilio Voice：直接拨号并中文语音播报提醒"
          >
            <select
              aria-label="电话服务商"
              value={voiceProvider}
              onChange={(e) => setVal("voice", "provider", e.target.value)}
              className={inputCls}
            >
              <option value="webhook">通用 Webhook</option>
              <option value="twilio">Twilio Voice</option>
            </select>
          </ConfigField>
          <ConfigField label="接收手机号" hint="国内 11 位；Twilio 需带国家码如 +8613800138000">
            <input
              aria-label="电话接收手机号"
              value={String(val("voice", "to"))}
              onChange={(e) => setVal("voice", "to", e.target.value)}
              placeholder="13800138000"
              className={inputCls}
            />
          </ConfigField>
          {voiceProvider === "webhook" ? (
            <>
              <ConfigField label="Webhook URL" hint="https 地址，服务端 POST JSON：{channel, to, text, subject}">
                <input
                  aria-label="电话 Webhook URL"
                  value={String(val("voice", "webhookUrl"))}
                  onChange={(e) => setVal("voice", "webhookUrl", e.target.value)}
                  placeholder="https://your-server.example.com/voice"
                  className={inputCls}
                />
              </ConfigField>
              {secretField("voice", "Bearer 令牌（可选）", "填写后请求带 Authorization: Bearer <令牌>")}
            </>
          ) : (
            <>
              <ConfigField label="Account SID" hint="Twilio 控制台首页的 Account SID（AC 开头）">
                <input
                  aria-label="Twilio Account SID（电话）"
                  value={String(val("voice", "accountSid"))}
                  onChange={(e) => setVal("voice", "accountSid", e.target.value)}
                  placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                  className={inputCls}
                />
              </ConfigField>
              <ConfigField label="主叫号码" hint="Twilio 购买的号码，带国家码如 +14155550123">
                <input
                  aria-label="Twilio 主叫号码"
                  value={String(val("voice", "from"))}
                  onChange={(e) => setVal("voice", "from", e.target.value)}
                  placeholder="+14155550123"
                  className={inputCls}
                />
              </ConfigField>
              {secretField("voice", "Auth Token", "Twilio 控制台的 Auth Token")}
            </>
          )}
        </div>
        {channelFoot("voice")}
      </div>

      {/* 发送日志 */}
      <p className="mt-4 text-sm font-semibold text-[var(--text)]">最近发送日志</p>
      {cfg.logs.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {cfg.logs.map((log, i) => (
            <li
              key={i}
              className="rounded-xl bg-[var(--veil)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--dim)]"
            >
              <span className={log.status === "ok" ? "font-medium text-[var(--down)]" : "font-medium text-[var(--up)]"}>
                {log.status === "ok" ? "成功" : "失败"}
              </span>{" "}
              {log.timeBj} · {log.label}
              {log.kind === "test" ? " · 测试" : log.metric ? ` · ${log.metric}${log.level ? `/${log.level}` : ""}` : ""} ·{" "}
              {log.targetMasked} — {log.detail}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-[var(--dim)]">暂无发送记录。配置好任一通道后可用「发送测试消息」验证。</p>
      )}
    </div>
  );
}


// ---------------------------------------------------------------------------
// 标的池卡片 + 联动查询 + 收益矩阵 (UI 重做 2026-12-23): pool as
// quote cards (live price/change + 30d mini trend), add bar with
// debounced suggest dropdown （代码/名称/拼音联想，带现价）, matrix as
// a professional heat-shaded quote table with sortable columns.
// ---------------------------------------------------------------------------

type SearchCandidate = ApiResponse<typeof api, "searchWorkbenchSymbols">["candidates"][number];
type SearchEntry = ApiResponse<typeof api, "getWorkbenchSearchIndex">["entries"][number];

// 联想提速 (2026-12-23): the local index (pool + cloud constituents
// + common ETFs/HK leaders) is cached in localStorage and matched
// in-page, so candidates render the instant a key is pressed —
// case-insensitive (Voo = VOO), by code / Chinese name / English
// name / pinyin initials. The remote suggest then merges in behind
// it, and missing prices are topped up afterwards.
const WB_INDEX_KEY = "wb-search-index-v1";
const WB_RECENT_KEY = "wb-recent-v1";
type RecentPick = Pick<SearchEntry, "symbol" | "displayCode" | "name" | "market" | "type">;
function readSearchIndexSeed(): { at: number; entries: SearchEntry[] } | null {
  try {
    const raw = window.localStorage.getItem(WB_INDEX_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; entries?: SearchEntry[] };
    if (typeof parsed.at !== "number" || !Array.isArray(parsed.entries)) return null;
    if (parsed.entries.some((e) => typeof e?.symbol !== "string" || typeof e?.name !== "string")) return null;
    return { at: parsed.at, entries: parsed.entries };
  } catch {
    return null;
  }
}
function writeSearchIndexSeed(at: number, entries: SearchEntry[]): void {
  try {
    window.localStorage.setItem(WB_INDEX_KEY, JSON.stringify({ at, entries }));
  } catch {
    // Storage unavailable: index just refetches next visit.
  }
}
function readRecents(): RecentPick[] {
  try {
    const raw = window.localStorage.getItem(WB_RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentPick[];
    return Array.isArray(parsed) ? parsed.filter((r) => typeof r?.symbol === "string").slice(0, 6) : [];
  } catch {
    return [];
  }
}
function saveRecent(pick: RecentPick): RecentPick[] {
  const next = [pick, ...readRecents().filter((r) => r.symbol !== pick.symbol)].slice(0, 6);
  try {
    window.localStorage.setItem(WB_RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}
/** Same scoring as the server matcher (live.ts searchScore). */
function localSearchScore(e: SearchEntry, rawQuery: string): number {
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
function matchLocalEntries(entries: SearchEntry[], query: string, limit: number): SearchEntry[] {
  const scored: { e: SearchEntry; score: number; i: number }[] = [];
  entries.forEach((e, i) => {
    const score = localSearchScore(e, query);
    if (score > 0) scored.push({ e, score, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, limit).map((x) => x.e);
}

function PoolCard({
  item,
  live,
  intraday,
  onRemove,
  removing,
  dragPlaceholder = false,
  onCardPointerDown,
  onCardKeyDown,
}: {
  item: WbItem;
  live: LiveQuote | undefined;
  intraday: boolean;
  onRemove: (symbol: string) => void;
  removing: boolean;
  dragPlaceholder?: boolean;
  onCardPointerDown?: (item: WbItem, e: ReactPointerEvent<HTMLLIElement>) => void;
  onCardKeyDown?: (item: WbItem, e: ReactKeyboardEvent<HTMLLIElement>) => void;
}) {
  const price = live?.price ?? item.close;
  const chg = live?.changePct ?? item.returns.d1;
  const sparkUp = (chg ?? 0) >= 0;
  // 30日高/低: trailing-30-bar intraday extremes (raw caliber, like
  // 行情软件), with today's live day high/low overlaid so the range
  // rolls intraday. Older payloads fall back to spark extremes.
  const liveFresh =
    live != null && Date.now() - Date.parse(live.quoteTime) < 4 * 24 * 3600_000;
  const range30High = (() => {
    const base =
      item.range30?.high ?? (item.spark.length > 1 ? Math.max(...item.spark) : null);
    return base != null && liveFresh && live?.dayHigh != null && live.dayHigh > 0
      ? Math.max(base, live.dayHigh)
      : base;
  })();
  const range30Low = (() => {
    const base =
      item.range30?.low ?? (item.spark.length > 1 ? Math.min(...item.spark) : null);
    return base != null && liveFresh && live?.dayLow != null && live.dayLow > 0
      ? Math.min(base, live.dayLow)
      : base;
  })();
  return (
    <li
      data-symbol={item.symbol}
      tabIndex={onCardPointerDown ? 0 : undefined}
      onPointerDown={onCardPointerDown ? (e) => onCardPointerDown(item, e) : undefined}
      onKeyDown={onCardKeyDown ? (e) => onCardKeyDown(item, e) : undefined}
      onContextMenu={onCardPointerDown ? (e) => e.preventDefault() : undefined}
      // No touch-action restriction here: `touch-pan-y` handed every
      // vertical move to the browser's scroller (pointercancel), so
      // cards could only swap left/right. With the default, a quick
      // swipe still scrolls the page (and cancels the pending
      // long-press), while after the long-press fires the drag
      // engine preventDefaults touchmove and owns both axes.
      style={{ borderRadius: 16 }}
      className={`wb-card group relative flex h-full select-none flex-col overflow-hidden p-3.5 pb-3 [-webkit-touch-callout:none] max-[400px]:p-[12px_12px_10px] ${
        dragPlaceholder
          ? "border-dashed opacity-35 shadow-none"
          : "wb-card-hover"
      }`}
      aria-label={`${item.name} ${item.displayCode}${onCardPointerDown ? "，长按可拖动排序" : ""}`}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {/* Fixed one-line short-name title + fixed code row:
              every row below lines up across the pool cards
              (2026-12-24 owner screenshot: full names wrapped
              unevenly and knocked the whole card out of line). */}
          <div
            className="line-clamp-2 h-[38px] text-[14.5px] font-[650] leading-[1.3] text-[var(--text)]"
            title={item.name}
          >
            {shortName(item)}
          </div>
          <div className="mt-1 flex h-[18px] items-center gap-1.5">
            <span className="wb1-num truncate text-[11.5px] tracking-[0.04em] text-[var(--faint)]">{item.displayCode}</span>
            <span className="shrink-0 whitespace-nowrap rounded-[5px] border border-[var(--wb1-line)] px-1.5 py-px text-[10px] leading-none tracking-[0.06em] text-[var(--gold)]">
              {item.market}
            </span>
          </div>
        </div>
        <button
          type="button"
          aria-label={`删除 ${item.name}`}
          disabled={removing}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => onRemove(item.symbol)}
          className="-mr-2 -mt-1.5 flex h-9 w-9 min-h-0 shrink-0 items-center justify-center rounded-full text-[16px] leading-none text-[var(--faint)] transition hover:bg-[var(--chip-bg)] hover:text-[var(--up)] disabled:opacity-30"
        >
          ×
        </button>
      </div>
      {/* Fixed-height price row, then a fixed-height 涨跌+状态
          block: the change pill and the live pill share one row
          on wide cards and stack on phones — same total height
          either way, so the sparkline starts at the same y. */}
      <div className="mt-2 flex h-8 items-center">
        <FlashNumber
          value={price}
          text={priceText(price)}
          className={`wb1-num text-[clamp(24px,5.6vw,30px)] font-semibold leading-none ${priceCls(chg)}`}
        />
      </div>
      <div className="mt-1.5 flex h-[50px] flex-wrap content-start items-center gap-x-1.5 gap-y-1.5 min-[1180px]:h-6">
        <span className={`wb1-num shrink-0 rounded-full px-2 py-[2px] text-[11.5px] font-semibold leading-normal ${movePillCls(chg)}`}>
          {chg != null && chg !== 0 ? (chg > 0 ? "▲ " : "▼ ") : ""}
          {pctText(chg)}
        </span>
        <span className="min-[1180px]:ml-auto">
          <LivePill
            on={intraday}
            label={
              live
                ? intraday
                  ? `盘中实时 ${liveTimeText(live.quoteTime)}`
                  : (closedSessionLabel(item) ?? `最近价 ${liveTimeText(live.quoteTime)}`)
                : item.date
                  ? `${item.date.slice(5)} 收盘`
                  : "待刷新"
            }
            title={
              live
                ? intraday
                  ? "盘中实时报价"
                  : `非交易时段，显示最近一笔报价 ${liveTimeText(live.quoteTime, true)}（北京时间）`
                : item.date
                  ? `${item.date} 收盘`
                  : undefined
            }
          />
        </span>
      </div>
      {item.spark.length > 1 ? (
        <div className="mt-2">
          <SparklineMemo values={item.spark} up={sparkUp} ariaLabel={`${item.name} 近30个交易日走势`} className="h-[38px] w-full" />
        </div>
      ) : (
        <div className="mt-2 flex h-[38px] items-center text-[11px] text-[var(--faint)]">走势积累中</div>
      )}
      <div className="mt-2 grid grid-cols-2 gap-2 border-t border-[var(--border-soft)] pt-2">
        <div>
          <span className="block text-[10px] leading-[1.2] tracking-[0.08em] text-[var(--faint)]" title="近30个交易日盘中最高价">30日高</span>
          <span className="wb1-num mt-0.5 block text-[12.5px] font-[550] leading-none text-[var(--dim)]">
            {range30High != null ? priceText(range30High) : "—"}
          </span>
        </div>
        <div className="text-right">
          <span className="block text-[10px] leading-[1.2] tracking-[0.08em] text-[var(--faint)]" title="近30个交易日盘中最低价">30日低</span>
          <span className="wb1-num mt-0.5 block text-[12.5px] font-[550] leading-none text-[var(--dim)]">
            {range30Low != null ? priceText(range30Low) : "—"}
          </span>
        </div>
      </div>
    </li>
  );
}

type MatrixCol = "d1" | "w1" | "m1" | "m3" | "m6" | "y1" | "ytd";
const MATRIX_COLS: { key: MatrixCol; label: string }[] = [
  { key: "d1", label: "昨日" },
  { key: "w1", label: "近一周" },
  { key: "m1", label: "近一月" },
  { key: "m3", label: "近三月" },
  { key: "m6", label: "近半年" },
  { key: "y1", label: "近一年" },
  { key: "ytd", label: "今年" },
];


// 首屏性能 (2026-12-23): stale-while-revalidate seed, same pattern as
// the dashboard — last visit's workbench payload renders instantly
// on open, the query refetches in the background and swaps in.
const WB_SEED_KEY = "wb-seed-v3";
function readWbSeed(): { at: number; data: Workbench } | null {
  try {
    const raw = window.localStorage.getItem(WB_SEED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; data?: Workbench };
    const d = parsed.data;
    if (typeof parsed.at !== "number" || !d) return null;
    if (!Array.isArray(d.items) || !Array.isArray(d.temps) || !d.thresholds) return null;
    // Shape guard for fields added with the live/UI rework: an older
    // seed without them would crash the cards, so drop it.
    if (d.items.some((it) => !Array.isArray(it.spark))) return null;
    if (d.temps.some((t) => typeof t.freq !== "string")) return null;
    if (d.items.some((it) => !it.bases || !it.range30)) return null;
    if (d.temps.some((t) => typeof t.rangeBasis !== "string")) return null;
    if (!Array.isArray(d.indexTemps)) return null;
    return { at: parsed.at, data: d };
  } catch {
    return null;
  }
}
function writeWbSeed(at: number, data: Workbench): void {
  try {
    window.localStorage.setItem(WB_SEED_KEY, JSON.stringify({ at, data }));
  } catch {
    // Storage unavailable: entry just uses the network.
  }
}

/** Drag UI state: changes only on lift / slot change / settle —
 *  per-move finger tracking lives in refs, never in React state. */
type DragUi = {
  symbol: string;
  preview: string[];
  rect: { left: number; top: number; width: number; height: number };
  settling: boolean;
};

/** Temperature overlay from the 15s live poll (2026-12-24): VIX /
 *  VXN / CNN values, status word and print time roll with the live
 *  quote instead of waiting for the minute-cadence getWorkbench.
 *  Status bands mirror the server's vixStatus/vxnStatus/
 *  fgRatingLabel exactly. Dividend has no live leg (official daily
 *  print) and passes through untouched. */
const overlayTempCache = new WeakMap<
  WbTemp,
  { live: LiveQuote | undefined; result: WbTemp }
>();
function overlayTemp(temp: WbTemp, live: LiveQuote | undefined): WbTemp {
  if (!live || temp.key === "dividend") return temp;
  const cached = overlayTempCache.get(temp);
  if (cached && cached.live === live) return cached.result;
  const v = live.price;
  const status =
    temp.key === "vix"
      ? v < 15
        ? "平静 · 过度乐观区"
        : v < 25
          ? "正常震荡区"
          : v < 35
            ? "警觉区"
            : "极端恐慌 · 分批买点"
      : temp.key === "vxn"
        ? v < 20
          ? "平静区"
          : v < 40
            ? "常态区间"
            : "高恐慌 · 买入参考区"
        : v <= 25
          ? "极度恐惧"
          : v <= 45
            ? "恐惧"
            : v <= 55
              ? "中性"
              : v <= 75
                ? "贪婪"
                : "极度贪婪";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(live.quoteTime));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const result: WbTemp = {
    ...temp,
    value: v,
    status,
    date: `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`,
    live: true,
  };
  overlayTempCache.set(temp, { live, result });
  return result;
}


/** 收益全景矩阵 as a memoised module (2026-12-30, owner: 不要再
 *  有页面刷新）: subscribes to nothing itself — it re-renders
 *  only when pool items, their own quotes, markets, or sort
 *  actually change; a tick in any other module (ticker, temps,
 *  ratio) produces zero matrix DOM work. */
function MatrixSection({
  items,
  orderedItems,
  liveMap,
  markets,
  sortCol,
  sortDesc,
  setSortCol,
  setSortDesc,
}: {
  items: WbItem[];
  orderedItems: WbItem[];
  liveMap: Map<string, LiveQuote>;
  markets: LiveData["markets"] | undefined;
  sortCol: MatrixCol | null;
  sortDesc: boolean;
  setSortCol: (col: MatrixCol | null) => void;
  setSortDesc: (desc: boolean) => void;
}) {
  const liveFor = (symbol: string) => liveMap.get(`wb:${symbol}`);
  const intradayFor = (symbol: string) => {
    const q = liveFor(symbol);
    return q ? isIntradayPrint(q, markets) : false;
  };
  return (
    <>
{/* 02 收益全景矩阵 */}
<SectionTitle
  index="02"
  title="收益全景矩阵"
  right={
    sortCol ? (
      <button
        type="button"
        onClick={() => setSortCol(null)}
        className="rounded-full border border-[var(--border-soft)] bg-[var(--veil)] px-2.5 py-1 text-[11px] font-medium text-[var(--dim)] transition hover:text-[var(--text)]"
      >
        恢复标的池顺序
      </button>
    ) : (
      <span>点列头排序</span>
    )
  }
/>
<div className="wb1-gborder wb1-flash -mx-3 mt-4 overflow-hidden px-1.5 pb-2 pt-2 min-[820px]:mx-0">
  {/* CSS grid, not <table>: iOS Safari mis-sizes percentage
      colgroups under table-fixed, which squeezed the return
      columns off the card edge (owner screenshot 2026-12-24).
      fr columns hold on every engine; short names keep the
      first column narrow enough for 现价 + six return
      columns to sit complete on phones, test-build style. */}
  {items.length > 0 ? (
    <div role="table" aria-label="收益全景矩阵" className="tabular-nums">
      <div
        role="row"
        className="grid grid-cols-[minmax(0,1.6fr)_repeat(8,minmax(0,1fr))] items-end border-b border-[var(--wb1-line)] text-xs text-[var(--faint)] sm:grid-cols-[minmax(0,2.2fr)_repeat(8,minmax(0,1fr))]"
      >
        <div role="columnheader" className="pb-2 pl-2.5 pt-2.5 font-medium sm:pb-2.5 sm:pl-3.5 sm:pt-3">
          标的
        </div>
        <div role="columnheader" className="pb-2 pr-1 pt-2.5 text-right font-medium sm:pb-2.5 sm:pt-3">
          现价
        </div>
        {MATRIX_COLS.map((c) => (
          <div
            key={c.key}
            role="columnheader"
            aria-sort={sortCol === c.key ? (sortDesc ? "descending" : "ascending") : undefined}
            className="min-w-0 pr-0.5 last:pr-1.5 sm:pr-2 sm:last:pr-3"
          >
            <button
              type="button"
              aria-label={`按${c.label}排序`}
              onClick={() => {
                if (sortCol === c.key && sortDesc) setSortDesc(false);
                else if (sortCol === c.key) setSortCol(null);
                else {
                  setSortCol(c.key);
                  setSortDesc(true);
                }
              }}
              className={`flex w-full items-center justify-end gap-[3px] whitespace-nowrap px-0 py-1.5 text-[10px] transition-colors hover:text-[var(--text)] sm:text-xs ${sortCol === c.key ? "font-[650] text-[var(--wb1-gold-hi)]" : ""}`}
            >
              {c.label}
              {sortCol === c.key ? (
                <span aria-hidden className="text-[9px] text-[var(--gold)]">
                  {sortDesc ? "▼" : "▲"}
                </span>
              ) : null}
            </button>
          </div>
        ))}
      </div>
        {(() => {
          const valueOf = (item: WbItem, col: MatrixCol): number | null => {
            const q = liveFor(item.symbol);
            if (q && intradayFor(item.symbol)) {
              // 昨日 = source change print when present
              // (futures settle caliber included).
              if (col === "d1" && q.changePct != null) return q.changePct;
              // Every other column rolls too (2026-12-24):
              // live price on the 前复权 caliber against the
              // server-supplied base close for that column.
              const base = item.bases?.[col];
              if (base != null && base > 0 && item.adjRatio != null && item.adjRatio > 0) {
                return Math.round(((q.price * item.adjRatio) / base - 1) * 10000) / 100;
              }
            }
            return item.returns[col] ?? null;
          };
          const rows = [...orderedItems];
          if (sortCol) {
            rows.sort((a, b) => {
              const va = valueOf(a, sortCol) ?? -Infinity;
              const vb = valueOf(b, sortCol) ?? -Infinity;
              return sortDesc ? vb - va : va - vb;
            });
          }
          const extremes = new Map<MatrixCol, { max: number; min: number; maxAbs: number }>();
          for (const c of MATRIX_COLS) {
            const vals = orderedItems
              .map((it) => valueOf(it, c.key))
              .filter((v): v is number => v != null);
            if (vals.length > 1)
              extremes.set(c.key, {
                max: Math.max(...vals),
                min: Math.min(...vals),
                maxAbs: Math.max(...vals.map((v) => Math.abs(v)), 0.01),
              });
          }
          return rows.map((item) => {
            const q = liveFor(item.symbol);
            const intraday = intradayFor(item.symbol);
            return (
              <div
                key={item.symbol}
                role="row"
                className="grid grid-cols-[minmax(0,1.6fr)_repeat(8,minmax(0,1fr))] items-center border-b border-[var(--border-soft)] transition-colors last:border-0 hover:bg-[var(--veil)] sm:grid-cols-[minmax(0,2.2fr)_repeat(8,minmax(0,1fr))]"
              >
                <div role="cell" className="min-w-0 py-[11px] pl-2.5 pr-0.5 sm:py-[13px] sm:pl-3.5 sm:pr-1">
                  <div
                    className="truncate text-[12px] font-[620] leading-[1.3] text-[var(--text)] sm:text-[13.5px]"
                    title={item.name}
                  >
                    {matrixName(item)}
                  </div>
                  <div
                    className="wb1-num mt-0.5 truncate text-[9.5px] text-[var(--faint)] sm:text-[11px]"
                    title={item.date ? `${item.displayCode} · ${item.date}` : undefined}
                  >
                    <span className="sm:hidden">{item.displayCode.split(".")[0]}</span>
                    <span className="hidden sm:inline">
                      {item.displayCode}
                      {item.date ? ` · ${item.date.slice(5)}` : " · 待刷新"}
                    </span>
                  </div>
                </div>
                <div role="cell" className="min-w-0 py-[11px] pr-1 text-right sm:py-[13px]">
                  <FlashNumber
                    value={q?.price ?? item.close}
                    text={priceText(q?.price ?? item.close)}
                    className={`wb1-num block truncate text-[9px] font-semibold tracking-[-0.08em] sm:text-sm sm:tracking-normal ${priceCls(valueOf(item, "d1"))}`}
                  />
                  <span
                    className={`mt-1 flex items-center justify-end gap-1 text-[10px] font-[650] ${intraday ? "wb1-live-text-on" : "text-[var(--faint)]"}`}
                    title={
                      q
                        ? intraday
                          ? `盘中实时 ${liveTimeText(q.quoteTime)}`
                          : `最近价 ${liveTimeText(q.quoteTime)}`
                        : item.date
                          ? `${item.date} 收盘`
                          : undefined
                    }
                  >
                    <span
                      aria-hidden
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${intraday ? "wb1-live-dot-on" : "bg-[var(--faint)]"}`}
                    />
                    <span className="wb1-num">
                      {q ? liveTimeText(q.quoteTime) : item.date ? item.date.slice(5) : "—"}
                    </span>
                  </span>
                </div>
                {MATRIX_COLS.map((c) => {
                  const v = valueOf(item, c.key);
                  const ex = extremes.get(c.key);
                  const isExtreme = v != null && ex != null && (v === ex.max || v === ex.min);
                  return (
                    <div
                      key={c.key}
                      role="cell"
                      className="min-w-0 py-[11px] pr-0.5 text-right last:pr-1.5 sm:py-[13px] sm:pr-2 sm:last:pr-3"
                    >
                      <span
                        className={`wb1-num block truncate text-[9px] tracking-[-0.08em] sm:text-sm sm:tracking-normal ${moveCls(v)} ${
                          isExtreme ? "font-bold" : "font-medium"
                        }`}
                        title={pctText(v)}
                      >
                        <span className="sm:hidden">{pctText1(v)}</span>
                        <span className="hidden sm:inline">{pctText(v)}</span>
                        {intraday ? (
                          <span className="ml-0.5 hidden align-super text-[8px] opacity-70 sm:inline">盘中</span>
                        ) : null}
                      </span>
                      <span
                        aria-hidden
                        className={`mt-[5px] block h-[3px] rounded-sm bg-current ${moveCls(v)} ${isExtreme ? "opacity-80" : "opacity-55"}`}
                        style={{
                          width: `${v != null && ex ? Math.max(6, (Math.abs(v) / ex.maxAbs) * 100) : 0}%`,
                          marginLeft: "auto",
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            );
          });
        })()}
    </div>
  ) : (
    <p className="px-5 py-10 text-center text-sm text-[var(--dim)]">标的池为空，矩阵暂无数据。</p>
  )}
  <div className="px-3.5 pb-1 pt-2.5 text-xs text-[var(--faint)]">
    <p>
      前复权收盘口径 · 红涨绿跌只染数字
      {items.some((it) => intradayFor(it.symbol)) ? " · 全列盘中滚动" : ""}
    </p>
    <details className="mt-1">
      <summary className="min-h-0 cursor-pointer py-0.5 text-[11px] leading-5">口径说明</summary>
      <p className="mt-1 leading-relaxed">
        区间涨跌按前复权收盘价（Yahoo adjclose，分红拆股已调整），期货按主力连续合约拼接价（国内东财主连、国际 Yahoo 连续）；昨日 = 上一交易日，近一周/一月/三月/半年/一年 =
        7/30/91/182/365 天前最近交易日至今，今年 = 上年末最后一个交易日收盘至今。盘中时段现价与全部区间列按实时报价滚动（现价折前复权口径对各列基准收盘）并标注「盘中」，收盘后自动回到收盘口径；每列最优/最差加粗，默认跟随标的池顺序。手机端区间数字显示一位小数，完整值见桌面端。
      </p>
    </details>
  </div>
</div>

    </>
  );
}
const MatrixSectionMemo = memo(MatrixSection);

function WorkbenchViewInner() {
  const queryClient = useQueryClient();
  const [wbSeed] = useState(() => readWbSeed());
  const q = useQuery({
    queryKey: ["workbench"],
    queryFn: () => api.getWorkbench({}),
    // Bases/history/dividend/alerts refresh every minute and on
    // return to the foreground; prices themselves ride the 15s
    // live poll overlay, so this never gates the ticking numbers.
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    notifyOnChangeProps: ["data", "error"],
    initialData: wbSeed?.data,
    initialDataUpdatedAt: wbSeed?.at,
  });
  const wbData = q.data;
  const wbUpdatedAt = q.dataUpdatedAt;
  useEffect(() => {
    if (wbData && wbUpdatedAt > 0) writeWbSeed(wbUpdatedAt, wbData);
  }, [wbData, wbUpdatedAt]);
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState("");
  const [notice, setNotice] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 比值总览打开状态持久化 (2026-12-30, owner: 刷新又回首页):
  // refreshing while the overview is open reopens it (with its
  // saved range + scroll, handled inside StyleRatioOverview).
  // A fresh tap-open starts at its top; closing remembers closed.
  const [ratioOverviewOpen, setRatioOverviewOpen] = useState(
    () => readUiState().ratioOpen === true,
  );
  // The overview renders in flow in the main scroller (owner
  // 2026-12-30: 往下划不动了 — the fixed overlay's own scroller
  // froze on iPhone), so opening/closing swaps page content:
  // remember the workbench scroll on open, put it back on close.
  const wbScrollBeforeRatioRef = useRef<number | null>(null);
  const openRatioOverview = useCallback(() => {
    const scroller = document.querySelector<HTMLElement>("[data-generated-space-root]");
    wbScrollBeforeRatioRef.current = scroller ? scroller.scrollTop : window.scrollY;
    patchUiState({ ratioOpen: true, ratioScroll: 0 });
    setRatioOverviewOpen(true);
  }, []);
  const closeRatioOverview = useCallback(() => {
    patchUiState({ ratioOpen: false });
    setRatioOverviewOpen(false);
    const target =
      wbScrollBeforeRatioRef.current ?? readUiState().scrollByView?.workbench ?? 0;
    wbScrollBeforeRatioRef.current = null;
    if (target > 0) {
      window.requestAnimationFrame(() => {
        restoreScrollPosition(
          target,
          () => document.querySelector<HTMLElement>("[data-generated-space-root]"),
          () => {},
        );
      });
    }
  }, []);
  // Warm the 比值总览 history in idle time so tapping the card
  // paints both 16y charts instantly instead of waiting on the
  // network (seed-first inside prefetchStyleRatioOverview).
  useEffect(() => {
    const id = window.setTimeout(() => prefetchStyleRatioOverview(queryClient), 1200);
    return () => window.clearTimeout(id);
  }, [queryClient]);
  const [draft, setDraft] = useState<Thresholds | null>(null);
  const [divValue, setDivValue] = useState("");
  const [divDate, setDivDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [checkResult, setCheckResult] = useState<string>("");
  // 左滑删除提醒：本地先藏（动画已播完），服务端持久化后以
  // dismissedAlerts 为准并清掉本地副本——这样指标回正常区再触发时
  // 服务端重新武装能让横幅回来，本地旧签名不会永久压住它。
  const [localDismissed, setLocalDismissed] = useState<string[]>([]);
  // Snapshot of the banner being deleted: dismissal persists at the
  // decision instant, and this keeps the card mounted (same key, so
  // no remount) while its slide-out/collapse animation finishes.
  const [leavingAlerts, setLeavingAlerts] = useState<WbAlertItem[] | null>(null);
  // Bumped when a dismissal fails to persist, forcing the banner to
  // remount fresh instead of staying in its slid-out state.
  const [dismissNonce, setDismissNonce] = useState(0);
  // 拖拽 UI 状态（引擎在下方）：只在浮起/换位/落位时变化，手指
  // 移动本身走 ref + rAF 直写 transform，绝不触发整页重渲染。
  // 拖拽期间暂停现价轮询并冻结报价快照，落位后恢复。
  const [dragUi, setDragUi] = useState<DragUi | null>(null);
  const frozenLiveRef = useRef<{
    map: Map<string, LiveQuote>;
    markets: LiveData["markets"] | undefined;
  } | null>(null);
  // 盘中实时层：15 秒轮询（可见时，回前台立即拉），标的池现价/
  // 矩阵全列/RSI预估/温度卡共用同一份报价。
  const liveQ = useLiveQuotes(dragUi != null);
  const liveData = liveQ.data;
  const liveMap = useMemo(() => liveQuoteMap(liveData), [liveData]);
  // Pool-only quote slice with identity preservation: ticks in
  // non-pool quotes (ticker indices, temps, ratio legs) leave
  // this map referentially unchanged, so the memoised matrix
  // and pool/RSI cards skip rendering entirely.
  const poolSymbolsKey = (wbData?.items ?? []).map((it) => it.symbol).join("|");
  const poolLiveCacheRef = useRef<Map<string, LiveQuote>>(new Map());
  const poolLiveMap = useMemo(() => {
    const next = new Map<string, LiveQuote>();
    for (const symbol of poolSymbolsKey ? poolSymbolsKey.split("|") : []) {
      const q = liveMap.get(`wb:${symbol}`);
      if (q) next.set(`wb:${symbol}`, q);
    }
    const prev = poolLiveCacheRef.current;
    if (
      prev.size === next.size &&
      [...next.entries()].every(([k, v]) => prev.get(k) === v)
    ) {
      return prev;
    }
    poolLiveCacheRef.current = next;
    return next;
  }, [liveMap, poolSymbolsKey]);
  const liveSnapshotRef = useRef({ map: liveMap, markets: liveQ.data?.markets });
  liveSnapshotRef.current = { map: liveMap, markets: liveQ.data?.markets };
  const liveFor = (symbol: string) =>
    (dragUi && frozenLiveRef.current ? frozenLiveRef.current.map : liveMap).get(`wb:${symbol}`);
  const intradayFor = (symbol: string) => {
    const q = liveFor(symbol);
    const markets =
      dragUi && frozenLiveRef.current ? frozenLiveRef.current.markets : liveQ.data?.markets;
    return q ? isIntradayPrint(q, markets) : false;
  };
  // 联想提速 (2026-12-23): local index matches in-page the instant a
  // key lands (no debounce, no network); the remote suggest merges
  // in behind it after a short 120ms debounce; missing prices fill
  // in afterwards. Keyboard ↑↓+回车可选.
  const [debouncedInput, setDebouncedInput] = useState("");
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [recents, setRecents] = useState<RecentPick[]>(() => readRecents());
  const [quoteFill, setQuoteFill] = useState<Map<string, { price: number; changePct: number | null }>>(
    () => new Map(),
  );
  const [quotePending, setQuotePending] = useState(false);
  const [remoteSlow, setRemoteSlow] = useState(false);
  const suggestBoxRef = useRef<HTMLDivElement>(null);
  const wbSectionRef = useRef<HTMLElement>(null);
  // 指针微光 (UI 测试版一 gradient-border-flashlight): delegate
  // pointermove over the section, write --mx/--my on the hovered
  // .wb1-flash surface. Fine pointers only; touch never lights it.
  useEffect(() => {
    const root = wbSectionRef.current;
    if (!root || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    let lit: HTMLElement | null = null;
    const onMove = (e: PointerEvent) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>(".wb1-flash");
      if (lit && lit !== el) lit.classList.remove("lit");
      lit = el;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${e.clientX - r.left}px`);
      el.style.setProperty("--my", `${e.clientY - r.top}px`);
      el.classList.add("lit");
    };
    const onLeave = () => {
      lit?.classList.remove("lit");
      lit = null;
    };
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerleave", onLeave);
    return () => {
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerleave", onLeave);
    };
  }, [wbData]);
  const quoteRequestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedInput(input.trim()), 120);
    return () => window.clearTimeout(t);
  }, [input]);
  useEffect(() => {
    setHighlight(0);
  }, [input]);
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (suggestBoxRef.current && !suggestBoxRef.current.contains(e.target as Node)) {
        setSuggestOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);
  // Local index: seeded from localStorage (instant on repeat visits),
  // refreshed in the background, kept 30 minutes.
  const [indexSeed] = useState(() => readSearchIndexSeed());
  const indexQ = useQuery({
    queryKey: ["wb-search-index"],
    queryFn: () => api.getWorkbenchSearchIndex({}),
    staleTime: 30 * 60_000,
    refetchOnWindowFocus: false,
    notifyOnChangeProps: ["data", "error"],
    initialData: indexSeed ? { entries: indexSeed.entries, builtAt: "" } : undefined,
    initialDataUpdatedAt: indexSeed?.at,
  });
  const indexEntries = indexQ.data?.entries;
  const indexUpdatedAt = indexQ.dataUpdatedAt;
  useEffect(() => {
    if (indexEntries && indexUpdatedAt > 0) writeSearchIndexSeed(indexUpdatedAt, indexEntries);
  }, [indexEntries, indexUpdatedAt]);
  const poolSymbols = useMemo(
    () => new Set((wbData?.items ?? []).map((it) => it.symbol)),
    [wbData],
  );
  const trimmedInput = input.trim();
  const localCandidates = useMemo<SearchCandidate[]>(() => {
    if (!trimmedInput || !indexEntries) return [];
    return matchLocalEntries(indexEntries, trimmedInput, 9).map((e) => ({
      ...e,
      inPool: poolSymbols.has(e.symbol),
    }));
  }, [trimmedInput, indexEntries, poolSymbols]);
  const searchQ = useQuery({
    queryKey: ["wb-search", debouncedInput],
    queryFn: () => api.searchWorkbenchSymbols({ query: debouncedInput }),
    enabled: suggestOpen && debouncedInput.length >= 1,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  // >2s remote wait gets an explicit note instead of endless 查询中.
  const remotePending = searchQ.isPending && debouncedInput.length >= 1;
  useEffect(() => {
    if (!remotePending) {
      setRemoteSlow(false);
      return;
    }
    const t = window.setTimeout(() => setRemoteSlow(true), 2000);
    return () => window.clearTimeout(t);
  }, [remotePending, debouncedInput]);
  const candidates = useMemo<SearchCandidate[]>(() => {
    const bySymbol = new Map<string, SearchCandidate>();
    for (const c of localCandidates) bySymbol.set(c.symbol, c);
    if (debouncedInput === trimmedInput) {
      for (const c of searchQ.data?.candidates ?? []) {
        const prev = bySymbol.get(c.symbol);
        if (!prev) bySymbol.set(c.symbol, { ...c, inPool: poolSymbols.has(c.symbol) });
        else if (prev.price == null && c.price != null) {
          bySymbol.set(c.symbol, { ...prev, price: c.price, changePct: c.changePct });
        }
      }
    }
    return [...bySymbol.values()].slice(0, 9).map((c) => {
      const fill = c.price == null ? quoteFill.get(c.symbol) : undefined;
      return fill ? { ...c, price: fill.price, changePct: fill.changePct } : c;
    });
  }, [localCandidates, searchQ.data, debouncedInput, trimmedInput, poolSymbols, quoteFill]);
  // 现价后补： candidates render first; any without a price get one
  // parallel quote call (server races EM/Yahoo), then fill in place.
  useEffect(() => {
    if (!suggestOpen || candidates.length === 0) return;
    const missing = candidates
      .filter((c) => c.price == null && !quoteRequestedRef.current.has(c.symbol))
      .map((c) => c.symbol);
    if (missing.length === 0) return;
    for (const s of missing) quoteRequestedRef.current.add(s);
    setQuotePending(true);
    let alive = true;
    api
      .quoteWorkbenchCandidates({ symbols: missing })
      .then((r) => {
        if (!alive) return;
        setQuoteFill((prev) => {
          const next = new Map(prev);
          for (const q of r.quotes) {
            if (q.price != null) next.set(q.symbol, { price: q.price, changePct: q.changePct });
          }
          return next;
        });
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setQuotePending(false);
      });
    return () => {
      alive = false;
    };
  }, [candidates, suggestOpen]);
  // Empty input + focus: 最近添加 + 常用标的， one tap to add.
  const emptyRows = useMemo<{ group: string; cand: SearchCandidate }[]>(() => {
    if (trimmedInput) return [];
    const rows: { group: string; cand: SearchCandidate }[] = [];
    const seen = new Set<string>();
    for (const r of recents) {
      if (seen.has(r.symbol)) continue;
      seen.add(r.symbol);
      const entry = indexEntries?.find((e) => e.symbol === r.symbol);
      rows.push({
        group: "最近添加",
        cand: {
          symbol: r.symbol,
          displayCode: r.displayCode,
          name: r.name,
          market: r.market,
          type: r.type,
          alt: "",
          py: "",
          price: entry?.price ?? null,
          changePct: entry?.changePct ?? null,
          inPool: poolSymbols.has(r.symbol),
          source: "recent",
        },
      });
    }
    for (const e of indexEntries ?? []) {
      if (rows.length >= 9) break;
      if (e.source !== "common" || seen.has(e.symbol)) continue;
      seen.add(e.symbol);
      rows.push({ group: "常用标的", cand: { ...e, inPool: poolSymbols.has(e.symbol) } });
    }
    return rows;
  }, [trimmedInput, recents, indexEntries, poolSymbols]);
  const displayCandidates: SearchCandidate[] = trimmedInput
    ? candidates
    : emptyRows.map((r) => r.cand);
  // 矩阵排序：点列头按该区间排序，再点反向；默认标的池顺序。
  const [sortCol, setSortCol] = useState<MatrixCol | null>(null);
  const [sortDesc, setSortDesc] = useState(true);
  // 长按拖动排序: 顺序覆盖层 (落位即乐观更新, 服务端持久化
  // sort_order, 矩阵/RSI 跟随); 二维拖拽引擎见下方。
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null);
  const orderedItems = useMemo<WbItem[]>(() => {
    const items = wbData?.items ?? [];
    if (!orderOverride) return items;
    const bySymbol = new Map(items.map((it) => [it.symbol, it]));
    const ordered = orderOverride
      .map((s) => bySymbol.get(s))
      .filter((it): it is WbItem => Boolean(it));
    for (const it of items) if (!orderOverride.includes(it.symbol)) ordered.push(it);
    return ordered;
  }, [wbData, orderOverride]);
  const reorderMut = useMutation({
    mutationFn: (symbols: string[]) => api.reorderWorkbenchPool({ symbols }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["workbench"] });
    },
    onError: (e) => {
      setOrderOverride(null);
      setNotice(e instanceof Error ? `顺序保存失败：${e.message}` : "顺序保存失败，已恢复原顺序。");
    },
  });
  const commitOrder = (symbols: string[]) => {
    setOrderOverride(symbols);
    reorderMut.mutate(symbols);
  };
  // 二维网格拖拽引擎 (2026-12-24 重做): iOS 桌面式拖拽。旧版
  // 不丝滑且只能左右换的根因: 卡片 touch-pan-y 把纵向手势交给
  // 浏览器滚动 (pointercancel), 且每次 pointermove 都 setState
  // 整页重渲染、克隆卡用 left/top 布局定位。新引擎:
  // - 手指位置只写 ref, rAF 循环把克隆卡 transform 直写 DOM
  //   (translate3d, will-change), 移动过程零 React 渲染;
  // - 目标格 = 被拖卡中心最近的格子中心 (文档坐标, 上下/对角
  //   任意格), 带 10px 滞回防边界抖动; 换位才 setState, 其他
  //   卡片按格位 FLIP 让位 (230ms), 与在飞动画的当前偏移合成,
  //   快速连续换位不跳;
  // - 长按 300ms 浮起 (震动+缩放+深影, 原位留虚线占位), 触发
  //   前滑动 = 正常滚页; 浮起后 touchmove preventDefault 锁滚动
  //   与选中, 贴近上下边缘自动滚动 (标的多时); 松手吸附落位
  //   动画后提交服务端顺序, 矩阵/RSI 跟随; 桌面鼠标按住移动
  //   5px 即拖, 同样二维。拖拽期间现价轮询暂停+报价冻结。
  const poolGridRef = useRef<HTMLUListElement>(null);
  const cloneRef = useRef<HTMLDivElement>(null);
  const flipRef = useRef<{
    prev: string[];
    slots: { left: number; top: number }[];
  } | null>(null);
  const orderedItemsRef = useRef<WbItem[]>([]);
  orderedItemsRef.current = orderedItems;
  const commitOrderRef = useRef(commitOrder);
  commitOrderRef.current = commitOrder;

  type Slot = { left: number; top: number; cx: number; cy: number };
  type DragSession = {
    symbol: string;
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    active: boolean;
    settling: boolean;
    rect: DragUi["rect"];
    slots: Slot[]; // document coords, index = grid position
    preview: string[];
    original: string[];
    raf: number;
    timer: number | null;
    cleanup: () => void;
  };
  const sessionRef = useRef<DragSession | null>(null);

  const onCardPointerDown = (item: WbItem) => (e: ReactPointerEvent<HTMLLIElement>) => {
    if (sessionRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const r = e.currentTarget.getBoundingClientRect();
    const original = orderedItemsRef.current.map((it) => it.symbol);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const session: DragSession = {
      symbol: item.symbol,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      curX: e.clientX,
      curY: e.clientY,
      active: false,
      settling: false,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      slots: [],
      preview: original,
      original,
      raf: 0,
      timer: null,
      cleanup: () => {},
    };
    sessionRef.current = session;

    const teardown = () => {
      if (session.timer != null) window.clearTimeout(session.timer);
      cancelAnimationFrame(session.raf);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("wheel", onWheel);
      document.body.style.userSelect = "";
      document.body.style.webkitUserSelect = "";
      if (sessionRef.current === session) sessionRef.current = null;
    };
    session.cleanup = teardown;

    const finish = (commit: boolean) => {
      teardown();
      frozenLiveRef.current = null;
      if (commit && session.preview.join("|") !== session.original.join("|")) {
        commitOrderRef.current(session.preview);
      }
      setDragUi(null);
    };

    // 松手/取消: 克隆卡吸附到当前预览格 (Esc 则先把预览还原到
    // 原顺序再吸附回原格), 动画结束才提交并撤下克隆, 无闪回。
    const settle = (commit: boolean) => {
      if (session.settling) return;
      session.settling = true;
      cancelAnimationFrame(session.raf);
      if (!commit && session.preview.join("|") !== session.original.join("|")) {
        flipRef.current = { prev: session.preview, slots: session.slots };
        session.preview = session.original;
      }
      const idx = session.preview.indexOf(session.symbol);
      const slot = session.slots[idx];
      const clone = cloneRef.current;
      setDragUi({
        symbol: session.symbol,
        preview: session.preview,
        rect: session.rect,
        settling: true,
      });
      if (!clone || !slot || reduced) {
        finish(commit);
        return;
      }
      const dx = slot.left - window.scrollX - session.rect.left;
      const dy = slot.top - window.scrollY - session.rect.top;
      clone.style.transition = "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)";
      clone.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      window.setTimeout(() => finish(commit), 250);
    };

    const tick = () => {
      if (!session.active || session.settling) return;
      session.raf = requestAnimationFrame(tick);
      const dx = session.curX - session.startX;
      const dy = session.curY - session.startY;
      const clone = cloneRef.current;
      if (clone) clone.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      // 边缘自动滚动: 指针贴近视口上下缘时按接近程度滚动,
      // 格位用文档坐标, 滚动后目标格随之更新 (手指不动也换位)。
      const EDGE = 76;
      const vh = window.innerHeight;
      let scrollDelta = 0;
      if (session.curY < EDGE) scrollDelta = -Math.ceil(((EDGE - session.curY) / EDGE) * 16);
      else if (session.curY > vh - EDGE)
        scrollDelta = Math.ceil(((session.curY - (vh - EDGE)) / EDGE) * 16);
      if (scrollDelta !== 0) window.scrollBy(0, scrollDelta);
      // 目标格: 被拖卡中心 (文档坐标) 最近的格子中心, 二维任意格。
      const cx = session.rect.left + dx + session.rect.width / 2 + window.scrollX;
      const cy = session.rect.top + dy + session.rect.height / 2 + window.scrollY;
      const from = session.preview.indexOf(session.symbol);
      let target = from;
      let best = Infinity;
      session.slots.forEach((slot, i) => {
        const dist = Math.hypot(slot.cx - cx, slot.cy - cy);
        if (dist < best) {
          best = dist;
          target = i;
        }
      });
      if (target === from || from < 0) return;
      // 滞回: 新格须比当前格近 10px 以上才换, 防边界来回抖。
      const curSlot = session.slots[from];
      if (curSlot && Math.hypot(curSlot.cx - cx, curSlot.cy - cy) - best < 10) return;
      const prev = session.preview;
      const preview = [...prev];
      preview.splice(from, 1);
      preview.splice(target, 0, session.symbol);
      session.preview = preview;
      flipRef.current = { prev, slots: session.slots };
      setDragUi({
        symbol: session.symbol,
        preview,
        rect: session.rect,
        settling: false,
      });
    };

    const activate = () => {
      if (session.active || session.settling) return;
      const grid = poolGridRef.current;
      if (!grid) {
        teardown();
        return;
      }
      // 格位在浮起瞬间量一次 (文档坐标); 占位卡保持布局, 格位
      // 拖拽全程稳定, FLIP/目标判定都不再读布局。
      session.slots = Array.from(
        grid.querySelectorAll<HTMLElement>("[data-symbol]"),
      ).map((el) => {
        const rect = el.getBoundingClientRect();
        const left = rect.left + window.scrollX;
        const top = rect.top + window.scrollY;
        return { left, top, cx: left + rect.width / 2, cy: top + rect.height / 2 };
      });
      if (session.slots.length !== session.original.length) {
        teardown();
        return;
      }
      session.active = true;
      try {
        navigator.vibrate?.(12);
      } catch {
        // Vibration unsupported: visual lift still signals the mode.
      }
      document.body.style.userSelect = "none";
      document.body.style.webkitUserSelect = "none";
      frozenLiveRef.current = liveSnapshotRef.current;
      setDragUi({
        symbol: session.symbol,
        preview: session.preview,
        rect: session.rect,
        settling: false,
      });
      session.raf = requestAnimationFrame(tick);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== session.pointerId || session.settling) return;
      session.curX = ev.clientX;
      session.curY = ev.clientY;
      if (session.active) {
        ev.preventDefault();
        return;
      }
      const dist = Math.hypot(ev.clientX - session.startX, ev.clientY - session.startY);
      if (session.pointerType === "mouse") {
        if (dist > 5) activate();
      } else if (dist > 10) {
        // 长按触发前滑动: 是滚页, 放弃本次拖拽。
        teardown();
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== session.pointerId) return;
      if (session.active) settle(true);
      else teardown();
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== session.pointerId) return;
      // 浮起后系统中断: 按当前预览落位提交; 未浮起直接放弃。
      if (session.active) settle(true);
      else teardown();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (session.active) settle(false);
      else teardown();
    };
    // 浮起后锁滚动: touchmove 非被动监听 preventDefault (卡片无
    // touch-action 限制, 纵向手势不会被浏览器接管); 鼠标滚轮同理,
    // 边缘自动滚动走程序 scrollBy 不受影响。
    const onTouchMove = (ev: TouchEvent) => {
      if (session.active) ev.preventDefault();
    };
    const onWheel = (ev: WheelEvent) => {
      if (session.active) ev.preventDefault();
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("wheel", onWheel, { passive: false });
    // 长按约 300ms 浮起 (触摸与鼠标一致); 鼠标移动 5px 可提前。
    session.timer = window.setTimeout(activate, 300);
  };

  // FLIP 让位: 预览顺序变化后, 每张卡从旧格位滑到新格位。偏移
  // 由格位坐标差算出 (不读布局), 并与该卡当前在飞动画的偏移
  // 合成, 连续快速换位时从当前位置继续滑, 不跳不顿。
  useLayoutEffect(() => {
    const flip = flipRef.current;
    if (!flip || !dragUi) return;
    flipRef.current = null;
    const grid = poolGridRef.current;
    if (!grid) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;
    grid.querySelectorAll<HTMLElement>("[data-symbol]").forEach((el) => {
      const sym = el.dataset.symbol ?? "";
      const oldIdx = flip.prev.indexOf(sym);
      const newIdx = dragUi.preview.indexOf(sym);
      if (oldIdx < 0 || newIdx < 0 || oldIdx === newIdx) return;
      const fromSlot = flip.slots[oldIdx];
      const toSlot = flip.slots[newIdx];
      if (!fromSlot || !toSlot) return;
      let curX = 0;
      let curY = 0;
      const matrix = getComputedStyle(el).transform;
      if (matrix && matrix !== "none") {
        const parts = matrix
          .replace(/^matrix(3d)?\(|\)$/g, "")
          .split(",")
          .map((v) => Number.parseFloat(v));
        if (parts.length === 6) {
          curX = parts[4] ?? 0;
          curY = parts[5] ?? 0;
        } else if (parts.length === 16) {
          curX = parts[12] ?? 0;
          curY = parts[13] ?? 0;
        }
      }
      const invertX = curX + (fromSlot.left - toSlot.left);
      const invertY = curY + (fromSlot.top - toSlot.top);
      el.style.transition = "none";
      el.style.transform = `translate3d(${invertX}px, ${invertY}px, 0)`;
      void el.offsetWidth; // 提交起始帧, 再过渡到格位
      el.style.transition = "transform 230ms cubic-bezier(0.22, 1, 0.36, 1)";
      el.style.transform = "translate3d(0px, 0px, 0)";
      const clear = () => {
        el.style.transition = "";
        el.style.transform = "";
        el.removeEventListener("transitionend", clear);
      };
      el.addEventListener("transitionend", clear);
      window.setTimeout(clear, 280);
    });
  }, [dragUi]);

  const onCardKeyDown = (item: WbItem) => (e: ReactKeyboardEvent<HTMLLIElement>) => {
    if (!e.altKey || !e.key.startsWith("Arrow")) return;
    e.preventDefault();
    const order = orderedItems.map((it) => it.symbol);
    const from = order.indexOf(item.symbol);
    // 上下按当前列数跳一行 (手机 2 列 / 桌面 4 列, 由首行卡数得出)。
    let cols = 2;
    const grid = poolGridRef.current;
    if (grid) {
      const cards = Array.from(grid.querySelectorAll<HTMLElement>("[data-symbol]"));
      const firstTop = cards[0]?.offsetTop;
      const inFirstRow = cards.filter((c) => c.offsetTop === firstTop).length;
      if (inFirstRow > 0) cols = inFirstRow;
    }
    const delta =
      e.key === "ArrowLeft"
        ? -1
        : e.key === "ArrowRight"
          ? 1
          : e.key === "ArrowUp"
            ? -cols
            : e.key === "ArrowDown"
              ? cols
              : 0;
    const to = from + delta;
    if (from < 0 || delta === 0 || to < 0 || to >= order.length) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, item.symbol);
    commitOrder(next);
  };
  // Stable identities for the memoised PoolCards; refs always
  // point at the latest closure so drag/keyboard logic is current.
  const cardPointerRef = useRef(onCardPointerDown);
  cardPointerRef.current = onCardPointerDown;
  const cardKeyRef = useRef(onCardKeyDown);
  cardKeyRef.current = onCardKeyDown;
  const stableCardPointerDown = useCallback(
    (item: WbItem, e: ReactPointerEvent<HTMLLIElement>) =>
      cardPointerRef.current(item)(e),
    [],
  );
  const stableCardKeyDown = useCallback(
    (item: WbItem, e: ReactKeyboardEvent<HTMLLIElement>) =>
      cardKeyRef.current(item)(e),
    [],
  );
  const displayItems: WbItem[] = dragUi
    ? dragUi.preview
        .map((s) => orderedItems.find((it) => it.symbol === s))
        .filter((it): it is WbItem => Boolean(it))
    : orderedItems;
  const dragItem = dragUi
    ? orderedItems.find((it) => it.symbol === dragUi.symbol)
    : undefined;

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["workbench"] });
  const fail = (e: unknown) => setNotice(e instanceof Error ? e.message : "操作失败，请重试。");

  const addMut = useMutation({
    mutationFn: (query: string) => api.addWorkbenchSymbol({ query }),
    onSuccess: (r) => {
      setNotice(r.message);
      setInput("");
      setSuggestOpen(false);
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ["live"] });
      void queryClient.invalidateQueries({ queryKey: ["wb-search"] });
    },
    onError: fail,
  });
  const removeMut = useMutation({
    mutationFn: (symbol: string) => api.removeWorkbenchSymbol({ symbol }),
    onSuccess: () => {
      setNotice("已从标的池删除。");
      invalidate();
    },
    onError: fail,
  });
  const thresholdsMut = useMutation({
    mutationFn: (t: Thresholds) => api.setWorkbenchThresholds(t),
    onSuccess: () => {
      setNotice("阈值已保存。");
      setSettingsOpen(false);
      invalidate();
    },
    onError: fail,
  });
  const dividendMut = useMutation({
    mutationFn: (args: { value: number | null; date: string }) => api.recordDividendTemp(args),
    onSuccess: (r) => {
      setNotice(
        r.value == null
          ? "已清除手工录入，暂无官方值（下次刷新自动抓取）。"
          : `红利温度计 ${r.value}°（${r.date}）。`,
      );
      setDivValue("");
      invalidate();
    },
    onError: fail,
  });
  const checkMut = useMutation({
    mutationFn: () => api.checkWorkbenchAlerts({}),
    onSuccess: (r) => {
      const dispatchText = r.dispatches
        .map((d) =>
          d.status === "sent"
            ? `${d.label}已发送`
            : d.status === "error"
              ? `${d.label}发送失败（${d.detail}）`
              : `${d.label}${d.detail}`,
        )
        .join("；");
      setCheckResult(
        r.alerts.length > 0
          ? `已检查（${r.checkedAt} 北京时间）：${r.alerts.length} 项触及阈值，见上方标示。${dispatchText ? `通道结果：${dispatchText}。` : ""}`
          : `已检查（${r.checkedAt} 北京时间）：四张温度卡均未触及阈值，未发送提醒。`,
      );
      invalidate();
    },
    onError: fail,
  });

  const dismissMut = useMutation({
    mutationFn: (signatures: string[]) => api.dismissWorkbenchAlerts({ signatures }),
    onSuccess: async (_r, signatures) => {
      await queryClient.invalidateQueries({ queryKey: ["workbench"] });
      setLocalDismissed((prev) => prev.filter((s) => !signatures.includes(s)));
    },
    onError: (e, signatures) => {
      // Persisting failed: bring the banner back rather than pretend
      // it was deleted, and say why.
      setLocalDismissed((prev) => prev.filter((s) => !signatures.includes(s)));
      setLeavingAlerts(null);
      setDismissNonce((n) => n + 1);
      fail(e);
    },
  });
  const dismissAlerts = (signatures: string[], alerts: WbAlertItem[]) => {
    setLeavingAlerts(alerts);
    setLocalDismissed((prev) => [...new Set([...prev, ...signatures])]);
    dismissMut.mutate(signatures);
  };

  const removeSymbol = useCallback(
    (symbol: string) => {
      setNotice("");
      removeMut.mutate(symbol);
    },
    // removeMut identity is stable across renders in React Query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const pickCandidate = (c: SearchCandidate) => {
    if (c.inPool || addMut.isPending) return;
    setRecents(
      saveRecent({ symbol: c.symbol, displayCode: c.displayCode, name: c.name, market: c.market, type: c.type }),
    );
    setNotice("");
    addMut.mutate(c.displayCode);
  };
  const submitAdd = () => {
    const query = input.trim();
    if (!query) {
      setInputError("先输入代码或名称，如 510300 / 沪深300 / VOO / 黄金。");
      return;
    }
    setInputError("");
    setNotice("");
    addMut.mutate(query);
  };

  // 比值总览 replaces the workbench content in flow (see
  // openRatioOverview): same main scroller as every other page,
  // no fixed overlay. Hooks above keep the 15s live poll running
  // underneath, so the two legs stay current while it is open.
  if (ratioOverviewOpen) {
    return (
      <StyleRatioOverview
        chinext={liveMap.get("chinextidx")}
        dividend={liveMap.get("csidividendidx")}
        markets={liveQ.data?.markets}
        onClose={closeRatioOverview}
      />
    );
  }
  if (q.isPending) {
    // Brief skeleton (first visit only — later opens render the
    // local seed instantly): hero + search + pool cards + matrix.
    return (
      <section aria-label="交易工作台" aria-busy="true" className="wb1">
        <div className="wb-skeleton mt-5 h-8 w-56 max-w-full" />
        <div className="wb-skeleton mt-4 h-[58px] w-full rounded-[18px]" />
        <div className="mt-3.5 grid grid-cols-2 gap-3 min-[820px]:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="wb-skeleton h-52" />
          ))}
        </div>
        <div className="wb-skeleton mt-11 h-64 w-full" />
        <p className="mt-4 text-center text-xs text-[var(--faint)]">正在读取交易工作台数据…</p>
      </section>
    );
  }
  if (q.isError || !q.data) {
    return (
      <div className="py-16 text-center">
        <p className="text-sm text-[var(--up)]">交易工作台数据读取失败。</p>
        <button
          type="button"
          onClick={() => void q.refetch()}
          className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[var(--on-accent)] transition hover:bg-[var(--accent-strong)]"
        >
          重新读取
        </button>
      </div>
    );
  }
  const data = q.data;
  const t = data.thresholds;
  const dismissedSet = new Set([...(data.dismissedAlerts ?? []), ...localDismissed]);
  const visibleAlerts = data.alerts.filter((a) => !dismissedSet.has(alertSig(a, t)));
  const draftOrCurrent = draft ?? t;

  // No entrance animation (2026-12-30, owner: 页面还是有刷新）:
  // wb1-reveal replayed its rise+blur on every tab return /
  // remount, reading as a page refresh.
  return (
    <section aria-label="交易工作台" className="wb1" ref={wbSectionRef}>
      {/* No status pill row: the masthead carries 数据更新于 +
          盘中实时/最近报价 and the ticker names the open sessions,
          exactly where the test build puts them. 日线截至 lives on
          each card/matrix row date. */}
      {visibleAlerts.length > 0 || leavingAlerts ? (
        <AlertBanner
          key={`${dismissNonce}:${(visibleAlerts.length > 0 ? visibleAlerts : (leavingAlerts ?? []))
            .map((a) => alertSig(a, t))
            .join("|")}`}
          alerts={visibleAlerts.length > 0 ? visibleAlerts : (leavingAlerts ?? [])}
          thresholds={t}
          onDismiss={dismissAlerts}
          onDone={() => setLeavingAlerts(null)}
        />
      ) : null}

      {/* 01 我的标的池 */}
      <SectionTitle
        first
        index="01"
        title="我的标的池"
        right={<span className="tabular-nums">{data.items.length} 只</span>}
      />
      <div ref={suggestBoxRef} className="relative mt-2.5">
        <div style={{ borderRadius: 15 }} className="wb1-gborder flex items-center gap-2 py-1.5 pl-3.5 pr-1 transition-shadow focus-within:shadow-[var(--shadow-card),0_0_0_1.5px_var(--gold),0_0_0_4px_var(--wb1-glow)]">
          <svg aria-hidden viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-[var(--faint)]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.8-3.8" />
          </svg>
          <input
            {...FIELDS.addWorkbenchSymbol.query}
            aria-label="输入代码或名称添加标的（联动查询）"
            role="combobox"
            aria-expanded={suggestOpen && displayCandidates.length > 0}
            aria-controls="wb-suggest-list"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setSuggestOpen(true);
            }}
            onFocus={() => setSuggestOpen(true)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && displayCandidates.length > 0) {
                e.preventDefault();
                setSuggestOpen(true);
                setHighlight((h) => Math.min(displayCandidates.length - 1, h + 1));
              } else if (e.key === "ArrowUp" && displayCandidates.length > 0) {
                e.preventDefault();
                setHighlight((h) => Math.max(0, h - 1));
              } else if (e.key === "Escape") {
                setSuggestOpen(false);
              } else if (e.key === "Enter") {
                const picked = suggestOpen ? displayCandidates[highlight] : undefined;
                if (picked && !picked.inPool) {
                  pickCandidate(picked);
                } else if (!picked) {
                  submitAdd();
                }
              }
            }}
            placeholder="搜代码、名称或拼音，如沪金"
            style={{ outline: "none" }}
            className="h-10 min-h-0 min-w-0 flex-1 bg-transparent py-0 text-[15px] text-[var(--text)] placeholder:text-[var(--faint)]"
          />
          <button
            type="button"
            onClick={submitAdd}
            disabled={addMut.isPending}
            className="h-10 min-h-0 shrink-0 rounded-[11px] bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)] transition hover:bg-[var(--accent-strong)] active:scale-[0.96] disabled:opacity-50"
          >
            {addMut.isPending ? "添加中…" : "添加"}
          </button>
        </div>
        {suggestOpen && (trimmedInput.length >= 1 || displayCandidates.length > 0) ? (
          <div
            id="wb-suggest-list"
            role="listbox"
            aria-label="联想候选标的"
            className="wb1-gborder wb-rise absolute inset-x-0 top-full z-30 mt-2 overflow-hidden rounded-2xl"
          >
            {displayCandidates.length > 0 ? (
              <>
                <ul className="max-h-80 divide-y divide-[var(--border-soft)] overflow-y-auto">
                  {displayCandidates.map((c, i) => {
                    const group = trimmedInput ? "" : (emptyRows[i]?.group ?? "");
                    const showGroup = group && group !== (emptyRows[i - 1]?.group ?? "");
                    return (
                      <li key={c.symbol}>
                        {showGroup ? (
                          <p className="px-4 pb-1 pt-2.5 text-[11px] font-medium tracking-wide text-[var(--faint)]">
                            {group}
                          </p>
                        ) : null}
                        <button
                          type="button"
                          role="option"
                          aria-selected={i === highlight}
                          aria-label={c.inPool ? `${c.name} ${c.displayCode} 已添加` : `添加 ${c.name} ${c.displayCode}`}
                          disabled={c.inPool || addMut.isPending}
                          onMouseEnter={() => setHighlight(i)}
                          onClick={() => pickCandidate(c)}
                          className={`flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors disabled:cursor-default ${i === highlight ? "bg-[var(--surface-3)]" : ""} ${c.inPool ? "opacity-55" : ""}`}
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-[14.5px] font-semibold text-[var(--text)]" title={c.name}>{c.name}</span>
                            <span className="wb1-num block text-xs text-[var(--faint)]">{c.displayCode}</span>
                          </span>
                          <span className="shrink-0 whitespace-nowrap rounded-[5px] border border-[var(--wb1-line)] px-[7px] py-0.5 text-[10.5px] leading-none tracking-[0.06em] text-[var(--gold)]">
                            {c.type === c.market ? c.market : `${c.market} · ${c.type}`}
                          </span>
                          {c.inPool ? (
                            <span className="ml-auto shrink-0 rounded-full bg-[var(--veil)] px-2.5 py-1 text-[11px] font-medium text-[var(--dim)]">已添加</span>
                          ) : c.price != null ? (
                            <span className="ml-auto shrink-0 text-right">
                              <span className={`wb1-num block text-sm font-semibold ${priceCls(c.changePct)}`}>{priceText(c.price)}</span>
                              <span className={`wb1-num block text-[11.5px] ${moveCls(c.changePct)}`}>{pctText(c.changePct)}</span>
                            </span>
                          ) : (
                            <span className="ml-auto shrink-0 text-[11px] text-[var(--dim)]">
                              {quotePending ? "现价加载中…" : "现价暂无"}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {trimmedInput && remotePending ? (
                  <p className="border-t border-[var(--border-soft)] px-5 py-2 text-[11px] text-[var(--faint)]">
                    {remoteSlow ? "远程联想较慢，本地候选可先点选添加。" : "远程联想补充中…"}
                  </p>
                ) : null}
              </>
            ) : remotePending ? (
              <p className="px-5 py-4 text-sm leading-relaxed text-[var(--dim)]">
                {remoteSlow
                  ? `远程查询「${trimmedInput}」较慢（已超过 2 秒），可继续等待，或直接输入完整代码点「添加」，如 515450.SH / 00700.HK / VOO.US。`
                  : `正在联动查询「${trimmedInput}」…`}
              </p>
            ) : (
              <p className="px-5 py-4 text-sm leading-relaxed text-[var(--dim)]">
                {searchQ.data?.note ||
                  `没有联想到「${trimmedInput}」相关标的，换个关键词试试（中文名/拼音首字母/代码片段）；也可以输入完整代码点「添加」，如 515450.SH / 00700.HK / VOO.US。`}
              </p>
            )}
          </div>
        ) : null}
      </div>
      {inputError ? (
        <p role="alert" className="mt-2 text-xs text-[var(--up)]">
          {inputError}
        </p>
      ) : null}
      {data.items.length > 0 ? (
        <>
          <ul
            ref={poolGridRef}
            className={`mt-2.5 grid grid-cols-2 gap-2.5 min-[820px]:grid-cols-4 ${dragUi ? "wb-dragging cursor-grabbing" : ""}`}
          >
            {displayItems.map((item) => (
              <PoolCardMemo
                key={item.symbol}
                item={item}
                live={liveFor(item.symbol)}
                intraday={intradayFor(item.symbol)}
                removing={removeMut.isPending}
                dragPlaceholder={dragUi?.symbol === item.symbol}
                onCardPointerDown={stableCardPointerDown}
                onCardKeyDown={stableCardKeyDown}
                onRemove={removeSymbol}
              />
            ))}
          </ul>
          {dragUi && dragItem ? (
            // 被拖克隆卡: 外层 fixed 于原格位, transform 由 rAF
            // 直写跟手 (不经 React); 内层负责浮起缩放/微旋/深影,
            // 落位时收回。原位占位卡留在网格里参与让位。
            <div
              ref={(el) => {
                cloneRef.current = el;
                const s = sessionRef.current;
                if (el && s && !s.settling) {
                  el.style.transform = `translate3d(${s.curX - s.startX}px, ${s.curY - s.startY}px, 0)`;
                }
              }}
              aria-hidden
              className="pointer-events-none fixed z-50"
              style={{
                left: dragUi.rect.left,
                top: dragUi.rect.top,
                width: dragUi.rect.width,
                willChange: "transform",
              }}
            >
              <div
                className={`transition-transform duration-200 ease-out ${
                  dragUi.settling
                    ? "scale-100 rotate-0"
                    : "wb-drag-lift scale-[1.045] -rotate-[0.5deg]"
                }`}
                style={{ borderRadius: 16, filter: "drop-shadow(0 28px 44px rgb(0 0 0 / 0.45))" }}
              >
                <ul>
                  <PoolCardMemo
                    item={dragItem}
                    live={liveFor(dragItem.symbol)}
                    intraday={intradayFor(dragItem.symbol)}
                    removing={false}
                    onRemove={removeSymbol}
                  />
                </ul>
              </div>
            </div>
          ) : null}
          <p className="mt-2 flex items-center gap-[7px] text-[11.5px] text-[var(--faint)]">
            <span aria-hidden className="h-px w-3.5 shrink-0 bg-[var(--wb1-line)]" />
            长按卡片拖动排序，任意格落位；桌面可直接拖拽
          </p>
        </>
      ) : (
        <div className="wb-card mt-3 px-5 py-7 text-center">
          <p className="text-sm font-medium text-[var(--text)]">标的池是空的</p>
          <p className="mx-auto mt-1.5 max-w-sm text-[13px] leading-relaxed text-[var(--dim)]">
            在上方输入代码或名称，联想候选点选即可添加，下方矩阵与周K RSI 会随即生成。
          </p>
        </div>
      )}
      {notice ? (
        <p role="status" className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
          {notice}
        </p>
      ) : null}

      <MatrixSectionMemo
        items={data.items}
        orderedItems={orderedItems}
        liveMap={poolLiveMap}
        markets={liveData?.markets}
        sortCol={sortCol}
        sortDesc={sortDesc}
        setSortCol={setSortCol}
        setSortDesc={setSortDesc}
      />
      {/* 03 市场温度 */}
      <SectionTitle index="03" title="市场温度" right={<span>情绪与波动</span>} />
      {/* Four symmetric cards: 2x2 on phones, 4 equal columns
          from 820px (test-build breakpoint). */}
      <div className="mt-4 grid grid-cols-2 gap-3 min-[820px]:grid-cols-4">
        {data.temps.map((temp) => {
          const live = liveMap.get(temp.key);
          return (
            <TempCardMemo
              key={temp.key}
              temp={overlayTemp(temp, live)}
              thresholds={t}
              live={live}
            />
          );
        })}
      </div>
      {/* 创业板/中证红利比值 (2026-12-29, preview A): full-row
          style-rotation observation under the four cards, riding
          the same 15s live poll — no extra refresh control. */}
      <StyleRatioCardMemo
        chinext={liveMap.get("chinextidx")}
        dividend={liveMap.get("csidividendidx")}
        markets={liveQ.data?.markets}
        onOpen={openRatioOverview}
      />
      {/* 04 指数温度 (2026-12-25, synced from the daily-market
          email): four cards, single column on phones, two across
          on desktop. Daily snapshot from getWorkbench — no manual
          fetch button, the background refresh keeps it current. */}
      <SectionTitle index="04" title="指数温度" right={<span>每日收盘更新 · 伯克希尔B盘中折算</span>} />
      <div className="mt-4 grid grid-cols-1 gap-3 min-[820px]:grid-cols-2">
        {(data.indexTemps ?? []).map((card) => (
          <IndexTempCardMemo
            key={card.key}
            card={card}
            live={card.key === "brkb" ? liveMap.get("brkb") : undefined}
            markets={liveData?.markets}
          />
        ))}
      </div>

      {/* 05 周K RSI */}
      <SectionTitle index="05" title="周K RSI" right={<span>14 周 · 收盘 + 盘中预估</span>} />
      {data.items.length > 0 ? (
        <div className="mt-4 grid grid-cols-2 gap-3 min-[820px]:grid-cols-4">
          {orderedItems.map((item) => (
            <RsiCardMemo
              key={item.symbol}
              item={item}
              live={liveFor(item.symbol)}
              intraday={intradayFor(item.symbol)}
            />
          ))}
        </div>
      ) : (
        <div className="wb-card mt-4 px-5 py-8 text-center text-sm text-[var(--dim)]">标的池为空，暂无周K RSI。</div>
      )}

      {/* 06 阈值提醒 */}
      <SectionTitle index="06" title="阈值提醒" right={<span>盘中每 2 分钟检查</span>} />
      <div className="wb1-gborder wb1-flash mt-4 p-5" aria-label="阈值提醒">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              ["红利", `≤${t.dividendLow}° / ≥${t.dividendHigh}°`],
              ["VIX", `≤${t.vixLow} / ≥${t.vixHigh}`],
              ["VXN", `≤${t.vxnLow} / ≥${t.vxnHigh}`],
              ["CNN", `≤${t.cnnLow} / ≥${t.cnnHigh}`],
            ] as const
          ).map(([label, range]) => (
            <span
              key={label}
              className="whitespace-nowrap rounded-full border border-[var(--border-soft)] bg-[var(--surface-2)] px-3.5 py-2 text-[13px] text-[var(--dim)]"
            >
              {label} <span className="wb1-num font-semibold text-[var(--text)]">{range}</span>
            </span>
          ))}
          {data.channels.map((ch) => (
            <span
              key={ch.channel}
              className={
                ch.configured && ch.enabled
                  ? "whitespace-nowrap rounded-full border border-[var(--down)]/50 px-3.5 py-2 text-[13px] text-[var(--down)]"
                  : ch.configured
                    ? "whitespace-nowrap rounded-full border border-[var(--wb1-line)] px-3.5 py-2 text-[13px] text-[var(--wb1-gold-hi)]"
                    : "whitespace-nowrap rounded-full border border-dashed border-[var(--border-soft)] px-3.5 py-2 text-[13px] text-[var(--faint)]"
              }
            >
              <b className="font-semibold">{ch.label}</b> ·{" "}
              {ch.configured ? (ch.enabled ? "已启用" : "已配置未启用") : "未配置"}
            </span>
          ))}
        </div>
        <div className="mt-[18px] flex flex-wrap items-center gap-3 border-t border-[var(--border-soft)] pt-4">
          <span className={`mr-auto flex items-center gap-2 text-[13.5px] ${data.alerts.length > 0 ? "font-semibold text-[var(--up)]" : "text-[var(--dim)]"}`}>
            <span
              aria-hidden
              className={`h-2 w-2 shrink-0 rounded-full shadow-[0_0_0_3px_var(--wb1-glow)] ${data.alerts.length > 0 ? "bg-[var(--up)]" : "bg-[var(--down)]"}`}
            />
            {data.alerts.length > 0
              ? visibleAlerts.length > 0
                ? `当前 ${data.alerts.length} 项已触及阈值（见上方标示）`
                : `当前 ${data.alerts.length} 项已触及阈值（提醒已忽略）`
              : "当前未触及阈值"}
          </span>
          <button
            type="button"
            onClick={() => checkMut.mutate()}
            disabled={checkMut.isPending}
            className="h-[46px] rounded-[13px] border border-[var(--wb1-line)] px-5 text-[14.5px] font-semibold text-[var(--text)] transition hover:bg-[var(--surface-3)] active:scale-[0.97] disabled:opacity-50"
          >
            {checkMut.isPending ? "检查中…" : "立即检查"}
          </button>
          <button
            type="button"
            aria-expanded={settingsOpen}
            onClick={() => {
              setDraft(t);
              setSettingsOpen((v) => !v);
            }}
            className="h-[46px] rounded-[13px] bg-[var(--accent)] px-[22px] text-[14.5px] font-semibold text-[var(--on-accent)] shadow-[0_10px_24px_var(--wb1-glow)] transition hover:bg-[var(--accent-strong)] active:scale-[0.97]"
          >
            设置阈值与方式
          </button>
        </div>
        {checkResult ? (
          <p role="status" className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            {checkResult}
          </p>
        ) : null}
        {settingsOpen ? (
          <div className="mt-5 border-t border-[var(--border-soft)] pt-5">
            <div className="grid gap-3 sm:grid-cols-2">
              {THRESHOLD_ROWS.map((row) => (
                <div key={row.label} className="flex items-center gap-2.5 rounded-2xl border border-[var(--border-soft)] bg-[var(--surface-2)] px-4 py-3">
                  <span className="w-24 shrink-0 text-sm font-medium text-[var(--text)]">{row.label}</span>
                  <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                    ≤
                    <input
                      {...FIELDS.setWorkbenchThresholds[row.low]}
                      aria-label={`${row.label}下限阈值`}
                      type="number"
                      value={draftOrCurrent[row.low]}
                      onChange={(e) =>
                        setDraft({ ...draftOrCurrent, [row.low]: Number(e.target.value) })
                      }
                      className="wb1-num h-12 w-[64px] shrink-0 rounded-xl border border-[var(--border-soft)] bg-[var(--input-bg)] px-2.5 text-center text-[15px] font-semibold text-[var(--text)] outline-none transition focus:border-[var(--gold)] focus:ring-4 focus:ring-[var(--wb1-glow)]"
                    />
                    {row.unit}
                  </label>
                  <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                    ≥
                    <input
                      {...FIELDS.setWorkbenchThresholds[row.high]}
                      aria-label={`${row.label}上限阈值`}
                      type="number"
                      value={draftOrCurrent[row.high]}
                      onChange={(e) =>
                        setDraft({ ...draftOrCurrent, [row.high]: Number(e.target.value) })
                      }
                      className="wb1-num h-12 w-[64px] shrink-0 rounded-xl border border-[var(--border-soft)] bg-[var(--input-bg)] px-2.5 text-center text-[15px] font-semibold text-[var(--text)] outline-none transition focus:border-[var(--gold)] focus:ring-4 focus:ring-[var(--wb1-glow)]"
                    />
                    {row.unit}
                  </label>
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-[var(--faint)]">
              提醒方式：页面内标示（本页顶部）始终启用；Bark 填 Device Key、邮件 / 短信 / 电话填自己的服务商配置并启用后，触发时自动发送。阈值随后台每 2 分钟实时刷新（页面打开时随 15 秒轮询）与「立即检查」一同判定，盘中触发接近实时发送。
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={thresholdsMut.isPending}
                onClick={() => thresholdsMut.mutate(draftOrCurrent)}
                className="h-[46px] rounded-[13px] bg-[var(--accent)] px-[22px] text-[14.5px] font-semibold text-[var(--on-accent)] shadow-[0_10px_24px_var(--wb1-glow)] transition hover:bg-[var(--accent-strong)] active:scale-[0.97] disabled:opacity-50 disabled:shadow-none"
              >
                {thresholdsMut.isPending ? "保存中…" : "保存阈值"}
              </button>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="h-[46px] rounded-[13px] border border-[var(--wb1-line)] px-5 text-[14.5px] font-semibold text-[var(--text)] transition hover:bg-[var(--surface-3)] active:scale-[0.97]"
              >
                取消
              </button>
            </div>
            <AlertChannelsPanel />
            <div className="mt-5 border-t border-[var(--border-soft)] pt-5">
              <p className="text-[15px] font-semibold tracking-tight text-[var(--text)]">红利温度计手工录入（覆盖官方值）</p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                温度计已接南方基金官方接口（NQ078 当前值 + OC065 历史，双源校验），每日自动更新，一般无需手工录入。如 App 读数与接口不一致，可在此录入覆盖显示（卡片如实标注手工录入）；清除录入即恢复官方接口值。
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  温度
                  <input
                    {...FIELDS.recordDividendTemp.value}
                    aria-label="红利温度计温度"
                    type="number"
                    value={divValue}
                    onChange={(e) => setDivValue(e.target.value)}
                    placeholder="如 65"
                    className="wb1-num h-12 w-24 rounded-xl border border-[var(--border-soft)] bg-[var(--input-bg)] px-3 text-center text-[15px] font-semibold text-[var(--text)] outline-none transition focus:border-[var(--gold)] focus:ring-4 focus:ring-[var(--wb1-glow)]"
                  />
                  °
                </label>
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  日期
                  <input
                    {...FIELDS.recordDividendTemp.date}
                    aria-label="红利温度计日期"
                    type="date"
                    value={divDate}
                    onChange={(e) => setDivDate(e.target.value)}
                    className="h-12 rounded-xl border border-[var(--border-soft)] bg-[var(--input-bg)] px-3 text-[15px] text-[var(--text)] outline-none transition focus:border-[var(--gold)] focus:ring-4 focus:ring-[var(--wb1-glow)]"
                  />
                </label>
                <button
                  type="button"
                  disabled={dividendMut.isPending || divValue.trim() === ""}
                  onClick={() =>
                    dividendMut.mutate({ value: Number(divValue), date: divDate })
                  }
                  className="h-[46px] rounded-[13px] bg-[var(--accent)] px-[22px] text-[14.5px] font-semibold text-[var(--on-accent)] shadow-[0_10px_24px_var(--wb1-glow)] transition hover:bg-[var(--accent-strong)] active:scale-[0.97] disabled:opacity-50 disabled:shadow-none"
                >
                  录入
                </button>
                <button
                  type="button"
                  disabled={dividendMut.isPending}
                  onClick={() => dividendMut.mutate({ value: null, date: divDate })}
                  className="h-[46px] rounded-[13px] border border-[var(--wb1-line)] px-5 text-[14.5px] font-semibold text-[var(--text)] transition hover:bg-[var(--surface-3)] active:scale-[0.97] disabled:opacity-50"
                >
                  清除录入
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <p className="mt-[52px] border-t border-[var(--border-soft)] pt-5 text-[12.5px] leading-[1.8] text-[var(--faint)]">
        <span className="font-[650] text-[var(--gold)]">数据来源与频率</span>：盘中现价来自东方财富 push2、Yahoo Finance 与新浪财经（COMEX 金/银、WTI 原油国际期货实时价，Yahoo 该类报价延时约 10 分钟故以新浪为准）实时报价（页面打开时 15 秒轮询、回前台立即拉，后台每 2 分钟刷新并检查阈值，非交易时段降频并标注休市与下次开盘）；
        标的池日线来自 Yahoo Finance（前复权 adjclose），国内期货主力连续来自东方财富、国际期货为 Yahoo 连续合约，名称联想经东方财富搜索；VIX 为 CBOE 波动率指数新浪实时报价（Yahoo 该指数延时约 15 分钟故以新浪为准）、VXN 为 Yahoo 报价（延时约 15 分钟，卡面标报价时刻），90日高低按日线盘中极值（行情软件口径）；CNN 恐惧贪婪来自 CNN Business
        官方数据端点盘中更新（源站节奏，90日高低为收盘口径）；南方基金红利温度计为官方小程序接口值（NQ078 当前温度与估值/拥挤/情绪分项 + OC065 历史序列，双源一致性校验），官方每日收盘后更新（收盘后加密检查直至当日值落地）、不做盘中伪装。
        矩阵区间基准为收盘价、盘中全列随现价滚动；周K RSI 主值按完整周收盘，盘中预估单独标注。指数温度四卡与每日邮件同口径：标普500/纳斯达克100 以 12 月 24
        日图数据为基准、按指数最新收盘折算 PE/远期PE/当前回撤（分位与参考本轮回撤为基准值），红利低波取蛋卷 CSIH30269 每日估值与周频 PE
        历史分位、回撤按 515450 收盘价，伯克希尔B 按 BRK.B 价格与 TTM EPS 35.82 计算（盘中随 BRK.B 实时价折算，卡面标盘中时刻）；四卡每日后台自动更新，页面打开直接显示最近一次结果。本页是数据分析工具，不构成投资建议。
      </p>
    </section>
  );
}

// Memoised: App-level re-renders (masthead clock, tab shell) never
// cascade into the workbench; only its own query data moves it.
export const WorkbenchView = memo(WorkbenchViewInner);
