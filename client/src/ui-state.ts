// UI 状态持久化 (2026-12-30, owner: 怎么又刷新回首页了):
// 当前标签页 / 比值总览打开状态 / 图表时间范围 / 各页滚动位置
// 全部记在 localStorage，手动刷新或重开后恢复到刷新前那一页
// 那一处；首次打开无记录才默认交易工作台。只存界面位置，不存
// 任何行情数据（数据种子各自有自己的 key）。
export type RatioRange = "5y" | "10y" | "all";

export interface ConsoleUiState {
  view?: string;
  ratioOpen?: boolean;
  ratioRange?: RatioRange;
  scrollByView?: Record<string, number>;
  ratioScroll?: number;
}

const UI_STATE_KEY = "console-ui-state-v1";

let cache: ConsoleUiState | null = null;

function validScroll(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function readUiState(): ConsoleUiState {
  if (cache) return cache;
  let parsed: ConsoleUiState = {};
  try {
    const raw = window.localStorage.getItem(UI_STATE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Record<string, unknown>;
      if (typeof p.view === "string") parsed.view = p.view;
      if (typeof p.ratioOpen === "boolean") parsed.ratioOpen = p.ratioOpen;
      if (p.ratioRange === "5y" || p.ratioRange === "10y" || p.ratioRange === "all") {
        parsed.ratioRange = p.ratioRange;
      }
      if (validScroll(p.ratioScroll)) parsed.ratioScroll = p.ratioScroll;
      if (p.scrollByView && typeof p.scrollByView === "object") {
        const byView: Record<string, number> = {};
        for (const [k, v] of Object.entries(p.scrollByView as Record<string, unknown>)) {
          if (validScroll(v)) byView[k] = v;
        }
        parsed.scrollByView = byView;
      }
    }
  } catch {
    parsed = {};
  }
  cache = parsed;
  return cache;
}

export function patchUiState(patch: ConsoleUiState): void {
  cache = { ...readUiState(), ...patch };
  try {
    window.localStorage.setItem(UI_STATE_KEY, JSON.stringify(cache));
  } catch {
    // Storage unavailable/full: position just won't survive a reload.
  }
}

export function saveViewScroll(view: string, y: number): void {
  const rounded = Math.round(y);
  const prev = readUiState().scrollByView ?? {};
  if (prev[view] === rounded) return;
  patchUiState({ scrollByView: { ...prev, [view]: rounded } });
}

export function saveRatioScroll(y: number): void {
  const rounded = Math.round(y);
  if (readUiState().ratioScroll === rounded) return;
  patchUiState({ ratioScroll: rounded });
}

/** Restore a saved scroll position once the (async-loaded) content
 *  is tall enough to hold it. Retries while the page grows, stops
 *  as soon as the position is reached and stable, and cancels the
 *  moment the user grabs the page (pointer/wheel/touch/key) so it
 *  never fights a real scroll. Returns a cancel function;
 *  onSettled fires exactly once (reached, cancelled, or timed out)
 *  so callers can suppress scroll-saving while restoring — the
 *  clamped intermediate positions must not overwrite the saved one. */
export function restoreScrollPosition(
  target: number,
  getScroller: () => HTMLElement | null,
  onSettled: () => void,
): () => void {
  if (target <= 0) {
    onSettled();
    return () => {};
  }
  let done = false;
  let reachedSince: number | null = null;
  // Short leash (2026-12-30, owner: 页面还是有刷新）: the old
  // 8s-stable / 25s-deadline loop kept yanking scrollTop back
  // while late data changed page height — a visible jump every
  // 120ms. Settle fast once reached; late height changes after
  // that are the page's own, not a restore fight.
  const deadline = Date.now() + 10_000;
  const onKey = (e: KeyboardEvent) => {
    // Only scroll keys cancel: Tab focus traversal after a reload
    // lands on the first button and scrolls it into view — the
    // retry loop must survive that and pull the position back.
    if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End", " "].includes(e.key)) {
      finish();
    }
  };
  const finish = () => {
    if (done) return;
    done = true;
    window.clearInterval(timer);
    for (const ev of ["pointerdown", "wheel", "touchmove"] as const) {
      window.removeEventListener(ev, finish, true);
    }
    window.removeEventListener("keydown", onKey, true);
    onSettled();
  };
  const apply = () => {
    if (done) return;
    const el = getScroller();
    if (el) {
      if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
      const max = el.scrollHeight - el.clientHeight;
      if (max >= target - 2 && Math.abs(el.scrollTop - target) <= 2) {
        if (reachedSince == null) reachedSince = Date.now();
        else if (Date.now() - reachedSince >= 600) finish();
      } else {
        reachedSince = null;
      }
    } else {
      window.scrollTo(0, target);
      if (Math.abs(window.scrollY - target) <= 2) {
        if (reachedSince == null) reachedSince = Date.now();
        else if (Date.now() - reachedSince >= 600) finish();
      } else {
        reachedSince = null;
      }
    }
    if (Date.now() > deadline) finish();
  };
  const timer = window.setInterval(apply, 120);
  for (const ev of ["pointerdown", "wheel", "touchmove"] as const) {
    window.addEventListener(ev, finish, { capture: true, passive: true });
  }
  window.addEventListener("keydown", onKey, { capture: true, passive: true });
  apply();
  return finish;
}
