// 备用数据源层 (2026-12-26, owner: 结合 public-apis/public-apis 对
// 管控台数据源做扩展、备用和优化）。
//
// 口径纪律（与既有数据源一致）：
// - 主源口径不换。备用源只在主源本次拉取失败时兜底，且只补
//   「比已存最新日期更新」的新日期点，绝不覆盖主源历史——
//   下一轮主源恢复后，尾部重叠窗口会把备用点覆写回主源口径。
// - 只接实测测通的源。2026-12-26 从本机出口逐个实测（见
//   DATA-PLAN 同日条目）：Frankfurter / Currency-api / CBOE
//   官方 CSV / FiscalData / Coinpaprika / CoinGecko / Kraken /
//   Coinbase / BLS / World Bank 均返回真实数据；Stooq 被 JS
//   验证拦截、Binance 返回 451、Econdb 返回 401、GDELT 超时、
//   Alpha Vantage / Twelve Data / FMP / Finnhub / Marketstack
//   无 key 一律拒绝。测通但口径不合或本台无对应模块的，登记
//   为「已评估未接入」并写明原因，不假装接入。
// - 每次备用抓取（成功/失败）与后台手动实测都写入
//   chronicle_data KV「_backup_source_status」，管理后台据此
//   显示最近成功时间与失败原因；从未触发过的如实显示未触发。

import type { Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";

export type BackupPt = { date: string; value: number; volume: number | null };

export type BackupSourceMeta = {
  id: string;
  name: string;
  category: string; // 金融 | 汇率 | 加密货币 | 宏观 | 新闻 | 情绪
  role: string; // 备用（已接入）| 已评估未接入 | 需免费 key 未接入
  covers: string; // 覆盖的本台序列/模块
  primary: string; // 主源
  auth: string; // 免 key | 需免费 key …
  rateLimit: string;
  caliber: string; // 口径差异说明
  tested: string; // 2026-12-26 实测结果
  integrated: boolean;
};

export const BACKUP_SOURCES: BackupSourceMeta[] = [
  {
    id: "frankfurter",
    name: "Frankfurter（ECB 参考汇率）",
    category: "汇率",
    role: "备用（已接入）",
    covers: "美元/人民币（usdcny）日线",
    primary: "Yahoo Finance CNY=X",
    auth: "免 key（public-apis 清单标注 No auth）",
    rateLimit: "无公开硬限流；只在主源失败时调用，频率极低",
    caliber: "欧洲央行每日参考汇率（欧元基准交叉），与 Yahoo 离岸收盘价口径不同、数值可差千分之几；只补新日期，主源恢复后覆写",
    tested: "2026-12-26 实测通过：latest 与区间历史均返回 JSON（2026-12-24 USD/CNY 6.6791）",
    integrated: true,
  },
  {
    id: "currency-api",
    name: "Currency-api（fawazahmed0）",
    category: "汇率",
    role: "备用（已接入，第二顺位）",
    covers: "美元/人民币（usdcny）日线，Frankfurter 也失败时",
    primary: "Yahoo Finance CNY=X → Frankfurter",
    auth: "免 key（public-apis 清单标注 No auth）",
    rateLimit: "清单标注无速率限制；只在前两源都失败时调用",
    caliber: "聚合汇率日更快照，来源口径与 Yahoo/ECB 均不同；只补新日期，主源恢复后覆写",
    tested: "2026-12-26 实测通过：pages.dev 镜像返回当日 JSON（USD/CNY 6.7060）；jsDelivr 镜像同日超时，故只用 pages.dev",
    integrated: true,
  },
  {
    id: "cboe-vol-csv",
    name: "CBOE 官方波动率历史 CSV",
    category: "金融",
    role: "备用（已接入）",
    covers: "VIX / VXN / VIX9D / VIX3M 日线收盘",
    primary: "Yahoo Finance ^VIX / ^VXN / ^VIX9D / ^VIX3M",
    auth: "免 key（CBOE 官方 CDN 公开文件；本台 CBOE Put/Call 已用同一官方渠道）",
    rateLimit: "无公开硬限流；整表 CSV 约 200KB，只在对应序列主源失败时拉取",
    caliber: "CBOE 指数官方收盘，与 Yahoo 转引的同一指数收盘同口径；只补新日期",
    tested: "2026-12-26 实测通过：VIX/VXN/VIX9D/VIX3M 四份 CSV 均返回完整历史（末点 2026-12-24）",
    integrated: true,
  },
  {
    id: "fiscaldata",
    name: "Fed Treasury FiscalData",
    category: "宏观",
    role: "已评估未接入",
    covers: "—（评估对象：美债收益率/联邦债务）",
    primary: "东财收益率曲线 + 美国财政部 par yield 曲线 CSV",
    auth: "免 key（public-apis 清单 Fed Treasury，No auth）",
    rateLimit: "官方 API，常规限流",
    caliber: "FiscalData 的平均利率是存量债务月均利率，不是 10Y par yield 日线，口径不合不能替代；联邦债务本台无对应卡片",
    tested: "2026-12-26 实测通过（debt_to_penny、avg_interest_rates 均返回 JSON），因口径不合未接入",
    integrated: false,
  },
  {
    id: "coinpaprika",
    name: "Coinpaprika",
    category: "加密货币",
    role: "已评估未接入",
    covers: "—（本台无加密货币价格模块；云图菜单「加密」为暂不可选）",
    primary: "—",
    auth: "免 key（public-apis 清单标注 No auth）",
    rateLimit: "免费层有速率限制（官方文档）",
    caliber: "全市场聚合价；接入需新增展示模块，超出本次「只动数据源层+后台页」范围",
    tested: "2026-12-26 实测通过：BTC ticker 与 global 均返回 JSON",
    integrated: false,
  },
  {
    id: "coingecko",
    name: "CoinGecko",
    category: "加密货币",
    role: "已评估未接入",
    covers: "—（本台无加密货币价格模块）",
    primary: "—",
    auth: "免 key 可调 simple/price（public-apis 清单标注 No auth，官方现行政策以 demo key 为主）",
    rateLimit: "免 key 调用限流较严（429 常见）",
    caliber: "聚合价；同 Coinpaprika，缺展示模块未接入",
    tested: "2026-12-26 实测通过：BTC/ETH simple price 返回 JSON",
    integrated: false,
  },
  {
    id: "kraken-coinbase",
    name: "Kraken / Coinbase 公开行情",
    category: "加密货币",
    role: "已评估未接入",
    covers: "—（本台无加密货币价格模块）",
    primary: "—",
    auth: "公开行情免 key（清单标注 apiKey 指交易接口）",
    rateLimit: "公开接口有 IP 限流",
    caliber: "单交易所成交价，与聚合价口径不同；缺展示模块未接入",
    tested: "2026-12-26 实测通过：Kraken XBTUSD、Coinbase BTC-USD ticker 均返回 JSON；Binance 同日返回 451（地区限制），CoinCap 连接被重置",
    integrated: false,
  },
  {
    id: "alternative-fng",
    name: "Alternative.me 加密恐惧贪婪",
    category: "情绪",
    role: "已评估未接入",
    covers: "—（评估对象：CNN 恐惧贪婪备用）",
    primary: "CNN Fear & Greed（单点源）",
    auth: "免 key",
    rateLimit: "常规限流",
    caliber: "加密市场情绪指数，与 CNN 美股恐惧贪婪是两个不同指标，绝不能互替；CNN 仍为单点源，失败时保留旧值并标注",
    tested: "2026-12-26 实测通过（返回 value/classification），因口径不同未接入",
    integrated: false,
  },
  {
    id: "worldbank",
    name: "World Bank Open Data",
    category: "宏观",
    role: "已评估未接入",
    covers: "—（评估对象：宏观年频指标）",
    primary: "BLS / BEA / FRED / 财政部 / 纽约联储官方源",
    auth: "免 key（public-apis 清单标注 No auth）",
    rateLimit: "官方 API，常规限流",
    caliber: "年频为主、发布滞后大，与本台月/日频宏观卡口径不合；现有宏观已有官方主源+互备",
    tested: "2026-12-26 实测通过：中国 GDP 年频序列返回 JSON",
    integrated: false,
  },
  {
    id: "alpha-twelve-fmp-finnhub",
    name: "Alpha Vantage / Twelve Data / FMP / Finnhub / Marketstack",
    category: "金融",
    role: "需免费 key 未接入",
    covers: "—（评估对象：美股日线/财报日历备用）",
    primary: "Yahoo Finance 日线；财报日历 Nasdaq 主源 + Yahoo 备用（已有）",
    auth: "均需注册免费 key（public-apis 清单标注 apiKey）",
    rateLimit: "免费层普遍 25–800 次/日量级（各家官方文档）",
    caliber: "美股日线与 Yahoo 同为交易所收盘口径；无 key 时全部拒绝，未擅自注册账号，故未接入——如需接入，在后台密钥区同口径加 key 后再接",
    tested: "2026-12-26 实测：无 key 调用分别返回 apikey 缺失提示 / HTTP 401，如实标注未接入",
    integrated: false,
  },
  {
    id: "stooq",
    name: "Stooq 日线 CSV",
    category: "金融",
    role: "已评估未接入",
    covers: "—（评估对象：美股 ETF/指数日线备用）",
    primary: "Yahoo Finance 日线 + 东财缺日补齐（已有）",
    auth: "免 key（不在 public-apis 清单内，顺带评估）",
    rateLimit: "—",
    caliber: "交易所收盘口径本可作备用，但源站对本出口返回 JS 浏览器验证页，程序化不可达",
    tested: "2026-12-26 实测未通：daily CSV 返回 JS 验证页、quote 接口 404（与 2026-11-19 旧测一致）",
    integrated: false,
  },
  {
    id: "gdelt-newsapi",
    name: "GDELT / NewsAPI",
    category: "新闻",
    role: "已评估未接入",
    covers: "—（本台新闻仅云图个股 Yahoo 新闻标题，无独立新闻模块）",
    primary: "Yahoo Finance 新闻（个股详情内）",
    auth: "GDELT 免 key；NewsAPI 需 key（清单标注 apiKey）",
    rateLimit: "GDELT 有查询限流",
    caliber: "全球新闻聚合与个股新闻标题口径不同；缺展示模块未接入",
    tested: "2026-12-26 实测：GDELT 查询超时未返回；NewsAPI 无 key 不可调",
    integrated: false,
  },
  {
    id: "econdb",
    name: "Econdb",
    category: "宏观",
    role: "已评估未接入",
    covers: "—（评估对象：全球宏观序列）",
    primary: "BLS / BEA / FRED 等官方源",
    auth: "清单标注 No auth，实测需授权",
    rateLimit: "—",
    caliber: "聚合转引口径，不如官方发布源",
    tested: "2026-12-26 实测未通：series 接口返回 HTTP 401 Unauthorized",
    integrated: false,
  },
];

export type BackupSourceStatus = {
  lastOkAt: string; // ISO instant, "" = 从未成功/未触发
  lastFailAt: string;
  lastDetail: string; // 最近一次结果说明（中文）
  lastUsedFor: string; // 最近一次实际兜底的序列/用途
};

const STATUS_KEY = "_backup_source_status";

export async function readBackupStatus(
  ctx: Ctx,
): Promise<Record<string, BackupSourceStatus>> {
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.chronicleData)
      .where(eq(schema.chronicleData.key, STATUS_KEY));
    const parsed = JSON.parse(rows[0]?.payload ?? "{}") as Record<
      string,
      Partial<BackupSourceStatus>
    >;
    const out: Record<string, BackupSourceStatus> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = {
        lastOkAt: typeof v.lastOkAt === "string" ? v.lastOkAt : "",
        lastFailAt: typeof v.lastFailAt === "string" ? v.lastFailAt : "",
        lastDetail: typeof v.lastDetail === "string" ? v.lastDetail : "",
        lastUsedFor: typeof v.lastUsedFor === "string" ? v.lastUsedFor : "",
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function recordBackupStatus(
  ctx: Ctx,
  id: string,
  ok: boolean,
  detail: string,
  usedFor = "",
): Promise<void> {
  try {
    const all = await readBackupStatus(ctx);
    const prev = all[id] ?? { lastOkAt: "", lastFailAt: "", lastDetail: "", lastUsedFor: "" };
    const now = new Date().toISOString();
    all[id] = {
      lastOkAt: ok ? now : prev.lastOkAt,
      lastFailAt: ok ? prev.lastFailAt : now,
      lastDetail: detail.slice(0, 300),
      lastUsedFor: usedFor || prev.lastUsedFor,
    };
    const db = ctx.db<typeof schema>();
    await db
      .insert(schema.chronicleData)
      .values({ key: STATUS_KEY, payload: JSON.stringify(all), updatedAt: now })
      .onConflictDoUpdate({
        target: schema.chronicleData.key,
        set: { payload: JSON.stringify(all), updatedAt: now },
      });
  } catch {
    // Status bookkeeping must never break a refresh.
  }
}

const UA = { "User-Agent": "Mozilla/5.0" };

/** Frankfurter USD/CNY history from `fromDate` (ECB reference dates). */
export async function fetchFrankfurterUsdCny(fromDate: string): Promise<BackupPt[]> {
  const today = new Date().toISOString().slice(0, 10);
  const url = `https://api.frankfurter.app/${fromDate}..${today}?from=USD&to=CNY`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Frankfurter HTTP ${res.status}`);
  const json = (await res.json()) as { rates?: Record<string, { CNY?: number }> };
  const pts: BackupPt[] = [];
  for (const [date, r] of Object.entries(json.rates ?? {})) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && typeof r.CNY === "number" && r.CNY > 0) {
      pts.push({ date, value: r.CNY, volume: null });
    }
  }
  pts.sort((a, b) => (a.date < b.date ? -1 : 1));
  if (pts.length === 0) throw new Error("Frankfurter 未返回 USD/CNY 数据");
  return pts;
}

/** Currency-api latest USD/CNY snapshot (single dated point). */
export async function fetchCurrencyApiUsdCny(): Promise<BackupPt[]> {
  const res = await fetch("https://latest.currency-api.pages.dev/v1/currencies/usd.json", {
    headers: UA,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Currency-api HTTP ${res.status}`);
  const json = (await res.json()) as { date?: string; usd?: { cny?: number } };
  const v = json.usd?.cny;
  if (!json.date || !/^\d{4}-\d{2}-\d{2}$/.test(json.date) || typeof v !== "number" || !(v > 0)) {
    throw new Error("Currency-api 返回结构异常（缺 date/usd.cny）");
  }
  return [{ date: json.date, value: v, volume: null }];
}

const CBOE_VOL_FILES: Record<string, string> = {
  vix: "VIX_History.csv",
  vxn: "VXN_History.csv",
  vix9d: "VIX9D_History.csv",
  vix3m: "VIX3M_History.csv",
};

export function cboeVolKeys(): string[] {
  return Object.keys(CBOE_VOL_FILES);
}

/** CBOE official daily close history for a volatility index key. */
export async function fetchCboeVolClose(key: string): Promise<BackupPt[]> {
  const file = CBOE_VOL_FILES[key];
  if (!file) throw new Error(`CBOE 无 ${key} 历史文件`);
  const res = await fetch(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`, {
    headers: UA,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`CBOE ${file} HTTP ${res.status}`);
  const text = await res.text();
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const header = (lines[0] ?? "").toUpperCase();
  if (!header.startsWith("DATE")) throw new Error(`CBOE ${file} 结构变化（表头异常）`);
  const pts: BackupPt[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const m = (cells[0] ?? "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) continue;
    // CLOSE is the last column in every vol file (OHLC or date+close).
    const close = Number.parseFloat(cells[cells.length - 1] ?? "");
    if (!Number.isFinite(close) || close <= 0) continue;
    const date = `${m[3]}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
    pts.push({ date, value: close, volume: null });
  }
  pts.sort((a, b) => (a.date < b.date ? -1 : 1));
  if (pts.length < 20) throw new Error(`CBOE ${file} 数据点不足（${pts.length}）`);
  return pts;
}

/** Live probe of one integrated backup source (admin 手动实测）.
 *  Returns a Chinese detail line with the real value/date seen. */
export async function probeBackupSource(id: string): Promise<string> {
  if (id === "frankfurter") {
    const from = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const pts = await fetchFrankfurterUsdCny(from);
    const last = pts[pts.length - 1];
    return `实测成功：USD/CNY ${last?.value}（ECB 参考日 ${last?.date}）`;
  }
  if (id === "currency-api") {
    const pts = await fetchCurrencyApiUsdCny();
    const last = pts[0];
    return `实测成功：USD/CNY ${last?.value}（快照日 ${last?.date}）`;
  }
  if (id === "cboe-vol-csv") {
    const pts = await fetchCboeVolClose("vix");
    const last = pts[pts.length - 1];
    return `实测成功：VIX 官方收盘 ${last?.value}（${last?.date}，全历史 ${pts.length} 点）`;
  }
  throw new Error("该数据源未接入，无实测接口");
}
