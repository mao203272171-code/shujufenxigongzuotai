// 数据源总览 (2026-12-26, owner 纠正管理台定位）：一眼看清整个
// 管控台一共有多少个数据项、分成几类、每项主源是谁、备用源有
// 哪些（没有就明说无备用）、现在健康不健康、实际正在用哪个源。
// 数据来自 getAdminStatus.sources（服务端目录 × 刷新日志实时
// 健康 × 实际使用源实证），不另造主备关系。单点风险单独成清单；
// public-apis 评估结果保留在下方；密钥/刷新/提醒/日志降为
// 页面下方折叠区，不占首屏。配色用管控台语义 token，经典/深色
// 双配色自动跟随；其余页面不动。
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { SectionHead } from "./shared";

const FIELDS = actionFields<typeof Actions>();

type AdminStatus = ApiResponse<typeof api, "getAdminStatus">;
type AlertConfig = ApiResponse<typeof api, "getAlertConfig">;
type SourceItem = AdminStatus["sources"][number];
type ChannelId = "bark" | "email" | "sms" | "voice";
type StageId = Parameters<typeof api.refreshStage>[0]["stage"];
type BackupFilter = "all" | "full" | "partial" | "none" | "abnormal";

const CHANNELS: { id: ChannelId; label: string }[] = [
  { id: "bark", label: "Bark 推送" },
  { id: "email", label: "邮件" },
  { id: "sms", label: "短信" },
  { id: "voice", label: "电话" },
];

function bjTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function bjShort(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusPill(status: string): { text: string; cls: string } {
  switch (status) {
    case "ok":
      return { text: "正常", cls: "bg-[var(--down)]/15 text-[var(--down)]" };
    case "partial":
      return { text: "部分异常", cls: "bg-[var(--gold)]/15 text-[var(--gold)]" };
    case "error":
      return { text: "异常", cls: "bg-[var(--up)]/15 text-[var(--up)]" };
    case "manual":
      return { text: "手工录入", cls: "bg-[var(--border)]/50 text-[var(--dim)]" };
    case "never":
      return { text: "尚无记录", cls: "bg-[var(--border)]/50 text-[var(--dim)]" };
    default:
      return { text: status, cls: "bg-[var(--border)]/50 text-[var(--dim)]" };
  }
}

function backupPill(level: SourceItem["backupLevel"]): { text: string; cls: string } {
  switch (level) {
    case "full":
      return { text: "有备用", cls: "bg-[var(--down)]/15 text-[var(--down)]" };
    case "partial":
      return { text: "部分备用", cls: "bg-[var(--gold)]/15 text-[var(--gold)]" };
    case "none":
      return { text: "无备用 · 单点", cls: "bg-[var(--up)]/15 text-[var(--up)]" };
  }
}

function Pill({ text, cls }: { text: string; cls: string }) {
  return (
    <span className={`inline-block shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight ${cls}`}>
      {text}
    </span>
  );
}

function Card({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-8">
      <SectionHead title={title} desc={desc} />
      <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
        {children}
      </div>
    </section>
  );
}

/** 次要管理区折叠：密钥/刷新/提醒/日志不占首屏，点开才展开。 */
function Fold({ title, desc, children }: { title: string; desc: string; children: ReactNode }) {
  return (
    <details className="group mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
      <summary
        aria-label={`展开${title}`}
        className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden"
      >
        <span aria-hidden className="text-xs text-[var(--dim)] transition-transform group-open:rotate-90">
          ▶
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-[var(--text)]">{title}</span>
          <span className="block break-words text-xs leading-relaxed text-[var(--dim)]">{desc}</span>
        </span>
      </summary>
      <div className="border-t border-[var(--border-soft)] px-4 py-4">{children}</div>
    </details>
  );
}

const btnCls =
  "shrink-0 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text)] transition hover:border-[var(--accent)] disabled:opacity-40";
const btnPrimaryCls =
  "shrink-0 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] transition hover:bg-[var(--accent-strong)] disabled:opacity-40";
const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]";

function SourceCard({ source }: { source: SourceItem }) {
  const status = statusPill(source.status);
  const backup = backupPill(source.backupLevel);
  const backupBoxCls =
    source.backupLevel === "full"
      ? "border-[var(--down)]/30 bg-[var(--down)]/8"
      : source.backupLevel === "partial"
        ? "border-[var(--gold)]/35 bg-[var(--gold)]/8"
        : "border-[var(--up)]/30 bg-[var(--up)]/8";
  return (
    <article className="flex min-w-0 flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
      <div className="flex flex-wrap items-start gap-2">
        <h4 className="min-w-0 flex-1 break-words text-[15px] font-semibold leading-snug text-[var(--text)]">
          {source.name}
        </h4>
        <Pill text={status.text} cls={status.cls} />
        <Pill text={backup.text} cls={backup.cls} />
      </div>
      <p className="mt-1 break-words text-xs leading-relaxed text-[var(--dim)]">{source.covers}</p>

      <div className="mt-3 space-y-1.5">
        <div className="rounded-lg border border-[var(--border-soft)] bg-[var(--veil)] px-3 py-2">
          <span className="text-[11px] font-semibold tracking-wide text-[var(--dim)]">主源</span>
          <p className="break-words text-[13px] leading-relaxed text-[var(--text)]">{source.primary}</p>
        </div>
        <div aria-hidden className="pl-3 text-[11px] leading-none text-[var(--faint)]">
          {source.backupLevel === "none" ? "↓ 主源挂了无处可切" : "↓ 主源失败时切"}
        </div>
        <div className={`rounded-lg border px-3 py-2 ${backupBoxCls}`}>
          <span className="text-[11px] font-semibold tracking-wide text-[var(--dim)]">备用源</span>
          <p className="break-words text-[13px] leading-relaxed text-[var(--text)]">{source.backup}</p>
        </div>
      </div>

      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 text-xs leading-relaxed text-[var(--dim)] sm:grid-cols-2">
        <div className="break-words">
          <dt className="inline font-medium text-[var(--text)]">更新频率：</dt>
          <dd className="inline">{source.frequency}</dd>
        </div>
        <div className="break-words">
          <dt className="inline font-medium text-[var(--text)]">最近成功：</dt>
          <dd className="inline">
            {source.stage === "manual" ? source.detail : bjShort(source.lastOkAt)}
          </dd>
        </div>
        <div className="break-words sm:col-span-2">
          <dt className="inline font-medium text-[var(--text)]">正在用：</dt>
          <dd className="inline">{source.activeSource}</dd>
        </div>
      </dl>

      {source.risk ? (
        <p className="mt-2 break-words rounded-lg bg-[var(--gold)]/10 px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
          <span className="font-medium text-[var(--text)]">主源挂了会缺：</span>
          {source.risk}
        </p>
      ) : null}
      {source.status !== "ok" && source.status !== "manual" && source.detail ? (
        <p className="mt-2 break-words text-xs leading-relaxed text-[var(--up)] [overflow-wrap:anywhere]">
          最近一轮（{source.stageLabel}）：{source.detail}
        </p>
      ) : null}
    </article>
  );
}

export function AdminView() {
  const queryClient = useQueryClient();
  const statusQ = useQuery({
    queryKey: ["admin-status"],
    queryFn: () => api.getAdminStatus({}),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const alertQ = useQuery({
    queryKey: ["alert-config"],
    queryFn: () => api.getAlertConfig({}),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const [sourceQuery, setSourceQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [backupFilter, setBackupFilter] = useState<BackupFilter>("all");
  const [stageResults, setStageResults] = useState<Record<string, string>>({});
  const [busyStage, setBusyStage] = useState<string>("");
  const [fullResult, setFullResult] = useState("");
  const [fullBusy, setFullBusy] = useState(false);
  const [probeResults, setProbeResults] = useState<Record<string, string>>({});
  const [coverageQuery, setCoverageQuery] = useState("");
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [logTab, setLogTab] = useState<"refresh" | "alert">("refresh");
  const [logQuery, setLogQuery] = useState("");

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["admin-status"] });
    void queryClient.invalidateQueries({ queryKey: ["alert-config"] });
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    void queryClient.invalidateQueries({ queryKey: ["workbench"] });
    void queryClient.invalidateQueries({ queryKey: ["live"] });
    void queryClient.invalidateQueries({ queryKey: ["cloud"] });
  };

  const runStage = async (stage: string, label: string) => {
    setBusyStage(stage);
    setStageResults((p) => ({ ...p, [stage]: "刷新中…" }));
    const t0 = Date.now();
    try {
      const r = await api.refreshStage({ stage: stage as StageId, mode: "retry" });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setStageResults((p) => ({
        ...p,
        [stage]: r.skipped
          ? `已跳过（${secs} 秒）：${r.summary}`
          : `${r.errors.length ? "部分/失败" : "成功"} · 耗时 ${secs} 秒（服务端 ${(r.elapsedMs / 1000).toFixed(1)} 秒）· ${r.summary}${r.errors.length ? `；错误：${r.errors.join("；")}` : ""}`,
      }));
    } catch (e) {
      setStageResults((p) => ({
        ...p,
        [stage]: `${label}刷新失败：${e instanceof Error ? e.message : String(e)}（旧数据保留）`,
      }));
    } finally {
      setBusyStage("");
      invalidateAll();
    }
  };

  const runFull = async () => {
    setFullBusy(true);
    setFullResult("全量刷新中（18 个分块并行拉取，可能需要几十秒）…");
    const t0 = Date.now();
    try {
      const r = await api.refreshData({});
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setFullResult(
        r.skipped
          ? `已有刷新在进行，本次跳过（${secs} 秒）`
          : `全量刷新${r.ok ? "完成" : "未完全成功"} · 耗时 ${secs} 秒 · 成功更新 ${r.fetchedSeries} 条序列${r.errors.length ? `；未成功项：${r.errors.join("；")}` : ""}`,
      );
    } catch (e) {
      setFullResult(`全量刷新失败：${e instanceof Error ? e.message : String(e)}（旧数据保留）`);
    } finally {
      setFullBusy(false);
      invalidateAll();
    }
  };

  const probeMut = useMutation({
    mutationFn: (id: "frankfurter" | "currency-api" | "cboe-vol-csv") => api.probeBackupSource({ id }),
    onSuccess: (r) => {
      setProbeResults((p) => ({ ...p, [r.id]: `${r.detail}（耗时 ${(r.elapsedMs / 1000).toFixed(1)} 秒）` }));
      invalidateAll();
    },
    onError: (e, id) =>
      setProbeResults((p) => ({ ...p, [id]: `实测失败：${e instanceof Error ? e.message : String(e)}` })),
  });

  if (statusQ.isPending) {
    return <p className="py-16 text-center text-sm text-[var(--dim)]">正在读取数据源总览…</p>;
  }
  if (statusQ.isError || !statusQ.data) {
    return (
      <div className="py-16 text-center">
        <h2 className="font-serif-sc text-xl font-bold text-[var(--text)]">数据源总览仅所有者可查看</h2>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[var(--dim)]">
          数据源主备关系、密钥、提醒与日志属于敏感管理信息，服务端只对所有者返回。
          {statusQ.error instanceof Error ? `（${statusQ.error.message}）` : ""}
        </p>
        <button type="button" className={`${btnCls} mt-4`} onClick={() => void statusQ.refetch()}>
          重新读取
        </button>
      </div>
    );
  }

  const data: AdminStatus = statusQ.data;
  const sources = data.sources;
  const categories = [...new Set(sources.map((s) => s.category))];
  const fullCount = sources.filter((s) => s.backupLevel === "full").length;
  const partialCount = sources.filter((s) => s.backupLevel === "partial").length;
  const noneSources = sources.filter((s) => s.backupLevel === "none");
  const abnormalStages = data.stages.filter((s) => s.status === "partial" || s.status === "error" || s.status === "never");
  const liveSource = sources.find((s) => s.id === "live-quotes");
  const liveAbnormal = liveSource != null && liveSource.status !== "ok";
  const abnormalCount = abnormalStages.length + (liveAbnormal ? 1 : 0);
  const abnormalNames = [
    ...abnormalStages.map((s) => s.label),
    ...(liveAbnormal ? ["实时报价层"] : []),
  ];

  const query = sourceQuery.trim().toLowerCase();
  const visibleSources = sources.filter((s) => {
    if (categoryFilter && s.category !== categoryFilter) return false;
    if (backupFilter === "abnormal") {
      if (s.status === "ok" || s.status === "manual") return false;
    } else if (backupFilter !== "all" && s.backupLevel !== backupFilter) {
      return false;
    }
    if (!query) return true;
    return [s.name, s.covers, s.primary, s.backup, s.activeSource, s.category]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });

  const coverageFiltered = data.coverage.filter(
    (c) =>
      !coverageQuery.trim() ||
      c.key.toLowerCase().includes(coverageQuery.trim().toLowerCase()) ||
      c.name.includes(coverageQuery.trim()),
  );
  const refreshLogsFiltered = data.refreshLogs.filter(
    (l) => !logQuery.trim() || l.label.includes(logQuery.trim()) || l.detail.includes(logQuery.trim()) || l.status.includes(logQuery.trim()),
  );
  const alertLogsFiltered = data.alertLogs.filter(
    (l) => !logQuery.trim() || l.label.includes(logQuery.trim()) || l.detail.includes(logQuery.trim()) || l.status.includes(logQuery.trim()),
  );

  const heroStats: { label: string; value: string; sub: string; tone?: string }[] = [
    { label: "数据项总数", value: `${sources.length}`, sub: "按数据块计，非序列条数" },
    { label: "类别", value: `${categories.length} 类`, sub: categories.join(" · ") },
    {
      label: "有备用源",
      value: `${fullCount + partialCount}`,
      sub: `完整备用 ${fullCount} · 部分备用 ${partialCount}`,
      tone: "text-[var(--down)]",
    },
    {
      label: "无备用（单点）",
      value: `${noneSources.length}`,
      sub: "主源挂了只能保留旧值",
      tone: "text-[var(--up)]",
    },
    {
      label: "当前异常",
      value: `${abnormalCount}`,
      sub: abnormalNames.length ? abnormalNames.join("、") : "全部刷新块最近一轮正常",
      tone: abnormalCount > 0 ? "text-[var(--up)]" : "text-[var(--down)]",
    },
    {
      label: "覆盖序列",
      value: `${data.totals.seriesCount} 条`,
      sub: `共 ${data.totals.totalPoints.toLocaleString()} 点 · 最新 ${data.totals.latestDataDate || "—"}`,
    },
  ];

  return (
    <div>
      <SectionHead
        title="数据源总览"
        desc={`整个管控台的数据从哪来、备用是谁、现在健不健康，一页看清 · 状态生成于 ${bjTime(data.generatedAt)}（北京时间）· 仅所有者可见`}
      />

      {/* 顶部总览大卡：手机一屏先看到六个数字 */}
      <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
        <div className="grid grid-cols-3 gap-x-3 gap-y-4 lg:grid-cols-6">
          {heroStats.map((c) => (
            <div key={c.label} className="min-w-0">
              <div className="text-xs text-[var(--dim)]">{c.label}</div>
              <div className={`mt-0.5 break-words font-serif-sc text-[26px] font-bold leading-tight ${c.tone ?? "text-[var(--text)]"}`}>
                {c.value}
              </div>
              <div className="mt-0.5 break-words text-[11px] leading-snug text-[var(--dim)]">{c.sub}</div>
            </div>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--border-soft)] pt-3">
          {categories.map((cat) => {
            const inCat = sources.filter((s) => s.category === cat);
            const noneInCat = inCat.filter((s) => s.backupLevel === "none").length;
            const active = categoryFilter === cat;
            return (
              <button
                key={cat}
                type="button"
                aria-pressed={active}
                aria-label={`只看${cat}类数据源`}
                onClick={() => setCategoryFilter(active ? "" : cat)}
                className={
                  active
                    ? "rounded-full bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--on-accent)]"
                    : "rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text)]"
                }
              >
                {cat} {inCat.length} 项{noneInCat > 0 ? ` · 单点 ${noneInCat}` : " · 全有备用"}
              </button>
            );
          })}
          <button type="button" className={btnCls} onClick={() => void statusQ.refetch()}>
            重新读取状态
          </button>
        </div>
      </div>

      {/* 筛选 */}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="按备用情况筛选">
          {(
            [
              ["all", "全部"],
              ["full", "有备用"],
              ["partial", "部分备用"],
              ["none", "无备用"],
              ["abnormal", "当前异常"],
            ] as [BackupFilter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={backupFilter === id}
              onClick={() => setBackupFilter(id)}
              className={
                backupFilter === id
                  ? "rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--on-accent)]"
                  : "rounded-full border border-[var(--border)] px-3.5 py-1.5 text-xs font-medium text-[var(--dim)]"
              }
            >
              {label}
            </button>
          ))}
        </div>
        <input
          aria-label="搜索数据源"
          value={sourceQuery}
          onChange={(e) => setSourceQuery(e.target.value)}
          placeholder="搜索数据名或来源，如 Yahoo / 温度计 / 汇率"
          className={`${inputCls} min-w-0 flex-1 sm:max-w-xs`}
        />
        {(categoryFilter || backupFilter !== "all" || query) && (
          <span role="status" className="text-xs text-[var(--dim)]">
            显示 {visibleSources.length} / {sources.length} 项
          </span>
        )}
      </div>

      {/* 数据源全景：按类别分组 */}
      {visibleSources.length === 0 ? (
        <p className="mt-6 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
          没有符合筛选的数据项，换个关键词或清除筛选再看。
        </p>
      ) : (
        categories
          .filter((cat) => visibleSources.some((s) => s.category === cat))
          .map((cat) => {
            const inCat = visibleSources.filter((s) => s.category === cat);
            const allInCat = sources.filter((s) => s.category === cat);
            const noneInCat = allInCat.filter((s) => s.backupLevel === "none").length;
            return (
              <section key={cat} aria-label={`${cat}数据源`} className="mt-7">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h3 className="font-serif-sc text-lg font-bold text-[var(--text)]">{cat}</h3>
                  <span className="text-xs text-[var(--dim)]">
                    {allInCat.length} 项 · 有备用 {allInCat.length - noneInCat} · 无备用 {noneInCat}
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
                  {inCat.map((s) => (
                    <SourceCard key={s.id} source={s} />
                  ))}
                </div>
              </section>
            );
          })
      )}

      {/* 单点风险清单 */}
      <Card
        title={`单点风险清单（无备用 ${noneSources.length} 项）`}
        desc="这些数据只有一个来源：主源挂了不会有第二源顶上，只能保留旧值等恢复。下面写清每项挂了会缺什么。"
      >
        <ul className="grid grid-cols-1 gap-x-6 lg:grid-cols-2">
          {noneSources.map((s) => {
            const status = statusPill(s.status);
            return (
              <li key={s.id} className="border-b border-[var(--border-soft)] py-3 last:border-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-words text-sm font-medium text-[var(--text)]">{s.name}</span>
                  <span className="text-[11px] text-[var(--faint)]">{s.category}</span>
                  <Pill text={status.text} cls={status.cls} />
                </div>
                <p className="mt-1 break-words text-xs leading-relaxed text-[var(--dim)]">
                  唯一来源：{s.primary}
                </p>
                <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)]">
                  挂了会缺：{s.risk || s.covers}
                </p>
              </li>
            );
          })}
        </ul>
      </Card>

      {/* public-apis 评估结果 */}
      <Card
        title="备用源评估（public-apis 清单）"
        desc="从 public-apis 免费 API 大全里筛金融/汇率/宏观类逐个实测：测通且口径合的已接入自动兜底；未接入的写明原因，不硬凑。"
      >
        <ul className="divide-y divide-[var(--border-soft)]">
          {data.backupSources.map((s) => (
            <li key={s.id} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-words text-sm font-medium text-[var(--text)]">
                  {s.name} <span className="text-[11px] font-normal text-[var(--faint)]">{s.category}</span>
                </span>
                <Pill
                  text={s.role}
                  cls={s.integrated ? "bg-[var(--down)]/15 text-[var(--down)]" : "bg-[var(--border)]/50 text-[var(--dim)]"}
                />
                {s.integrated ? (
                  <button
                    type="button"
                    className={btnCls}
                    disabled={probeMut.isPending}
                    aria-label={`实测${s.name}`}
                    onClick={() => probeMut.mutate(s.id as "frankfurter" | "currency-api" | "cboe-vol-csv")}
                  >
                    {probeMut.isPending && probeMut.variables === s.id ? "实测中…" : "实测"}
                  </button>
                ) : null}
              </div>
              <dl className="mt-1.5 space-y-0.5 text-xs leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
                <div>覆盖：{s.covers}；主源：{s.primary}</div>
                <div>鉴权：{s.auth}；限流：{s.rateLimit}</div>
                <div>口径：{s.caliber}</div>
                <div>{s.tested}</div>
                {s.integrated ? (
                  <div>
                    最近成功 {bjTime(s.lastOkAt)}
                    {s.lastFailAt ? ` · 最近失败 ${bjTime(s.lastFailAt)}` : ""}
                    {s.lastUsedFor ? ` · 最近用途 ${s.lastUsedFor}` : " · 尚未触发兜底/实测"}
                    {s.lastDetail ? ` · ${s.lastDetail}` : ""}
                  </div>
                ) : null}
              </dl>
              {probeResults[s.id] ? (
                <p role="status" className="mt-1 break-words text-xs leading-relaxed text-[var(--text)] [overflow-wrap:anywhere]">
                  {probeResults[s.id]}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </Card>

      {/* 次要管理区：折叠，不占首屏 */}
      <section aria-label="管理操作" className="mt-8">
        <SectionHead title="管理操作" desc="刷新、密钥、提醒与日志收在这里，需要时点开。" />

        <Fold
          title="刷新与阶段操作"
          desc="每小时全量 · 每 2 分钟实时层 · 页面 15 秒轮询；可手动全量或单块刷新，失败保留旧数据。"
        >
          <ul className="space-y-1.5 text-sm leading-relaxed text-[var(--dim)]">
            <li><span className="font-medium text-[var(--text)]">每小时全量</span>：18 个分块并行拉取（行情/收益率/资金面/云图/工作台等），低频块在新鲜期内跳过并标注「已是最新」。</li>
            <li><span className="font-medium text-[var(--text)]">每 2 分钟轻量</span>：后台更新盘中实时报价层，并检查阈值提醒是否触发发送。</li>
            <li><span className="font-medium text-[var(--text)]">页面 15 秒轮询</span>：页面打开且可见时读实时报价，切后台暂停、回前台立即补拉。</li>
            <li><span className="font-medium text-[var(--text)]">备用兜底</span>：美元/人民币与 VIX 系主源失败时自动切备用源补新日期点，实际使用源写进刷新摘要与上方总览。</li>
          </ul>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button type="button" className={btnPrimaryCls} disabled={fullBusy || busyStage !== ""} onClick={() => void runFull()}>
              {fullBusy ? "全量刷新中…" : "全量刷新（18 块）"}
            </button>
            <button type="button" className={btnCls} onClick={() => void statusQ.refetch()}>
              重新读取状态
            </button>
            {fullResult ? (
              <p role="status" className="w-full break-words text-sm leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
                {fullResult}
              </p>
            ) : null}
          </div>
          <ul className="mt-3 divide-y divide-[var(--border-soft)]">
            {data.stages.map((s) => {
              const pill = statusPill(s.status);
              return (
                <li key={s.stage} className="py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-[9rem] flex-1 break-words text-sm font-medium text-[var(--text)]">{s.label}</span>
                    <Pill text={pill.text} cls={pill.cls} />
                    <button
                      type="button"
                      className={btnCls}
                      disabled={busyStage !== "" || fullBusy}
                      aria-label={`刷新${s.label}`}
                      onClick={() => void runStage(s.stage, s.label)}
                    >
                      {busyStage === s.stage ? "刷新中…" : "刷新此块"}
                    </button>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] leading-relaxed text-[var(--dim)]">
                    <span>最近完成 {bjTime(s.finishedAt)}</span>
                    <span>最近成功 {bjTime(s.lastOkAt)}</span>
                    {s.lastFailAt ? <span>最近失败 {bjTime(s.lastFailAt)}</span> : null}
                  </div>
                  {s.detail ? (
                    <p className="mt-1 break-words text-xs leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">{s.detail}</p>
                  ) : null}
                  {s.status !== "ok" && s.lastFailDetail && s.lastFailDetail !== s.detail ? (
                    <p className="mt-1 break-words text-xs leading-relaxed text-[var(--up)] [overflow-wrap:anywhere]">
                      失败原因：{s.lastFailDetail}
                    </p>
                  ) : null}
                  {stageResults[s.stage] ? (
                    <p role="status" className="mt-1 break-words text-xs leading-relaxed text-[var(--text)] [overflow-wrap:anywhere]">
                      {stageResults[s.stage]}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <div className="mt-4 border-t border-[var(--border-soft)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={btnCls}
                aria-expanded={coverageOpen}
                onClick={() => setCoverageOpen((v) => !v)}
              >
                {coverageOpen ? "收起覆盖明细" : `展开覆盖明细（${data.coverage.length} 条序列）`}
              </button>
              {coverageOpen ? (
                <input
                  aria-label="搜索覆盖序列"
                  value={coverageQuery}
                  onChange={(e) => setCoverageQuery(e.target.value)}
                  placeholder="搜索序列名或代码，如 vix / 黄金"
                  className={`${inputCls} min-w-0 flex-1 sm:max-w-xs`}
                />
              ) : null}
            </div>
            {coverageOpen ? (
              <ul className="mt-2 divide-y divide-[var(--border-soft)]">
                {coverageFiltered.map((c) => (
                  <li key={c.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-xs">
                    <span className="min-w-0 flex-1 break-words text-sm text-[var(--text)]">
                      {c.name} <span className="text-[11px] text-[var(--faint)]">{c.key}</span>
                    </span>
                    <span className="text-[var(--dim)]">{c.from} → {c.to}</span>
                    <span className="font-medium text-[var(--text)]">{c.points.toLocaleString()} 点</span>
                  </li>
                ))}
                {coverageFiltered.length === 0 ? (
                  <li className="py-3 text-sm text-[var(--dim)]">没有匹配的序列。</li>
                ) : null}
              </ul>
            ) : null}
          </div>
        </Fold>

        <Fold
          title="密钥管理"
          desc="FRED / BEA key 只显示已配置/未配置，绝不回显；更换与清除仅所有者可操作。"
        >
          <KeysCard secrets={data.secrets} onDone={invalidateAll} />
        </Fold>

        <Fold
          title="提醒管理"
          desc="阈值区间、四通道配置/启用状态、发送测试与最近发送日志（目标打码）。"
        >
          <AlertsCard
            thresholds={data.thresholds}
            alertConfig={alertQ.data}
            alertConfigError={alertQ.isError}
            alertLogs={data.alertLogs}
            onDone={invalidateAll}
          />
        </Fold>

        <Fold
          title="日志"
          desc="刷新日志（最近 60 条）与提醒发送日志（最近 40 条，目标已打码）。"
        >
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="日志类型">
            {(
              [
                ["refresh", "刷新日志"],
                ["alert", "提醒发送日志"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={logTab === id}
                onClick={() => setLogTab(id)}
                className={
                  logTab === id
                    ? "rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--on-accent)]"
                    : "rounded-full border border-[var(--border)] px-3.5 py-1.5 text-xs font-medium text-[var(--dim)]"
                }
              >
                {label}
              </button>
            ))}
            <input
              aria-label="搜索日志"
              value={logQuery}
              onChange={(e) => setLogQuery(e.target.value)}
              placeholder="搜索日志内容"
              className={`${inputCls} min-w-0 flex-1 sm:max-w-xs`}
            />
          </div>
          {logTab === "refresh" ? (
            refreshLogsFiltered.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--dim)]">没有匹配的刷新日志。</p>
            ) : (
              <ul className="mt-2 divide-y divide-[var(--border-soft)]">
                {refreshLogsFiltered.map((l) => {
                  const pill = statusPill(l.status);
                  return (
                    <li key={l.id} className="py-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-[var(--dim)]">{bjTime(l.finishedAt)}</span>
                        <span className="min-w-0 flex-1 break-words font-medium text-[var(--text)]">{l.label}</span>
                        <Pill text={pill.text} cls={pill.cls} />
                      </div>
                      <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">{l.detail}</p>
                    </li>
                  );
                })}
              </ul>
            )
          ) : alertLogsFiltered.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--dim)]">尚无提醒发送记录（触发或发送测试后出现在这里）。</p>
          ) : (
            <ul className="mt-2 divide-y divide-[var(--border-soft)]">
              {alertLogsFiltered.map((l) => (
                <AlertLogRow key={l.id} log={l} />
              ))}
            </ul>
          )}
        </Fold>
      </section>
    </div>
  );
}

function AlertLogRow({ log }: { log: AdminStatus["alertLogs"][number] }) {
  const pill = statusPill(log.status === "ok" ? "ok" : "error");
  const kindText = log.kind === "test" ? "测试" : "触发提醒";
  const metricText = log.metric ? `${log.metric}${log.level === "high" ? " 触上限" : log.level === "low" ? " 触下限" : ""}` : "";
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--dim)]">{bjTime(log.createdAt)}</span>
        <span className="min-w-0 flex-1 break-words font-medium text-[var(--text)]">
          {log.label} · {kindText}
          {metricText ? ` · ${metricText}` : ""}
          {log.targetMasked ? ` · 目标 ${log.targetMasked}` : ""}
        </span>
        <Pill text={log.status === "ok" ? "发送成功" : "发送失败"} cls={pill.cls} />
      </div>
      {log.detail ? (
        <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">{log.detail}</p>
      ) : null}
    </li>
  );
}

function KeysCard({
  secrets,
  onDone,
}: {
  secrets: AdminStatus["secrets"];
  onDone: () => void;
}) {
  const [fredKey, setFredKey] = useState("");
  const [beaKey, setBeaKey] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmClear, setConfirmClear] = useState<"" | "fred" | "bea">("");

  const saveMut = useMutation({
    mutationFn: async (which: "fred" | "bea") =>
      which === "fred"
        ? await api.setFredApiKey({ key: fredKey.trim() })
        : await api.setBeaApiKey({ key: beaKey.trim() }),
    onSuccess: (r, which) => {
      setNotice(
        `${which === "fred" ? "FRED" : "BEA"} key 已保存并刷新华尔街分块（${r.fetched} 条）${r.errors.length ? `：${r.errors.join("；")}` : ""}`,
      );
      if (which === "fred") setFredKey("");
      else setBeaKey("");
      onDone();
    },
    onError: (e, which) =>
      setNotice(`${which === "fred" ? "FRED" : "BEA"} key 保存失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const clearMut = useMutation({
    mutationFn: (which: "fred" | "bea") => api.clearApiKey({ which }),
    onSuccess: (r) => {
      setNotice(
        r.cleared
          ? `${r.which === "fred" ? "FRED" : "BEA"} key 已清除，相关序列下次刷新起回退官方备用源/标注未配置。`
          : `${r.which === "fred" ? "FRED" : "BEA"} 本来就没有已保存的 key。`,
      );
      setConfirmClear("");
      onDone();
    },
    onError: (e) => setNotice(`清除失败：${e instanceof Error ? e.message : String(e)}`),
  });

  const rows: {
    id: "fred" | "bea";
    label: string;
    value: string;
    setValue: (v: string) => void;
    field: typeof FIELDS.setFredApiKey.key;
    hint: string;
  }[] = [
    {
      id: "fred",
      label: "FRED API key",
      value: fredKey,
      setValue: setFredKey,
      field: FIELDS.setFredApiKey.key,
      hint: "实际利率/信用利差/期限溢价等官方 API；不填时走财政部/纽约联储等官方备用源，HY/IG 利差与广义美元等专属序列标注未配置。",
    },
    {
      id: "bea",
      label: "BEA API key",
      value: beaKey,
      setValue: setBeaKey,
      field: FIELDS.setBeaApiKey.key,
      hint: "企业利润走 BEA 直连；不填时回退 FRED 镜像并在卡片标注实际来源。",
    },
  ];

  return (
    <div>
      <p className="mb-3 text-xs leading-relaxed text-[var(--dim)]">
        只显示已配置/未配置，绝不回显密钥值；key 只存服务端密钥表，不要发在聊天里。
      </p>
      <div className="space-y-4">
        {rows.map((row) => {
          const secret = secrets.find((s) => s.id === row.id);
          const configured = secret?.configured ?? false;
          return (
            <div key={row.id} className="rounded-lg border border-[var(--border-soft)] bg-[var(--veil)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-[7rem] flex-1 text-sm font-medium text-[var(--text)]">{row.label}</span>
                <Pill
                  text={configured ? "已配置" : "未配置"}
                  cls={configured ? "bg-[var(--down)]/15 text-[var(--down)]" : "bg-[var(--border)]/50 text-[var(--dim)]"}
                />
                {configured && secret?.updatedAt ? (
                  <span className="text-[11px] text-[var(--dim)]">更新于 {bjTime(secret.updatedAt)}</span>
                ) : null}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{row.hint}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  {...row.field}
                  type="password"
                  autoComplete="off"
                  aria-label={`${row.label}（粘贴新 key 更换）`}
                  value={row.value}
                  onChange={(e) => row.setValue(e.target.value)}
                  placeholder={configured ? "粘贴新 key 更换" : "粘贴 key 保存"}
                  className={`${inputCls} min-w-0 flex-1 sm:max-w-sm`}
                />
                <button
                  type="button"
                  className={btnPrimaryCls}
                  disabled={saveMut.isPending || !row.value.trim()}
                  onClick={() => {
                    setNotice("");
                    saveMut.mutate(row.id);
                  }}
                >
                  {saveMut.isPending && saveMut.variables === row.id ? "保存并刷新中…" : configured ? "更换 key" : "保存 key"}
                </button>
                {configured ? (
                  confirmClear === row.id ? (
                    <>
                      <button
                        type="button"
                        className="shrink-0 rounded-full bg-[var(--up)] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
                        disabled={clearMut.isPending}
                        onClick={() => clearMut.mutate(row.id)}
                      >
                        {clearMut.isPending ? "清除中…" : `确认清除 ${row.label}`}
                      </button>
                      <button type="button" className={btnCls} onClick={() => setConfirmClear("")}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button type="button" className={btnCls} onClick={() => setConfirmClear(row.id)}>
                      清除 key
                    </button>
                  )
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
        免费申请：
        <a className="underline" target="_blank" rel="noreferrer" href="https://fred.stlouisfed.org/docs/api/api_key.html">FRED</a>
        {" · "}
        <a className="underline" target="_blank" rel="noreferrer" href="https://apps.bea.gov/api/signup/">BEA</a>
        。提醒通道密钥（Bark Device Key / SMTP 授权码等）在下方提醒管理与交易工作台阈值提醒区同口径管理，同样只写不回显。
      </p>
      {notice ? (
        <p role="status" className="mt-2 break-words text-sm leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

function AlertsCard({
  thresholds,
  alertConfig,
  alertConfigError,
  alertLogs,
  onDone,
}: {
  thresholds: AdminStatus["thresholds"];
  alertConfig: AlertConfig | undefined;
  alertConfigError: boolean;
  alertLogs: AdminStatus["alertLogs"];
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [channelResults, setChannelResults] = useState<Record<string, string>>({});

  const thresholdRows: { label: string; low: keyof AdminStatus["thresholds"]; high: keyof AdminStatus["thresholds"]; unit: string }[] = [
    { label: "红利温度计", low: "dividendLow", high: "dividendHigh", unit: "°" },
    { label: "VIX", low: "vixLow", high: "vixHigh", unit: "" },
    { label: "VXN", low: "vxnLow", high: "vxnHigh", unit: "" },
    { label: "CNN 恐惧贪婪", low: "cnnLow", high: "cnnHigh", unit: "" },
  ];
  const valOf = (k: keyof AdminStatus["thresholds"]) => draft[k] ?? String(thresholds[k]);

  const saveThresholds = useMutation({
    mutationFn: () =>
      api.setWorkbenchThresholds({
        dividendLow: Number(valOf("dividendLow")),
        dividendHigh: Number(valOf("dividendHigh")),
        vixLow: Number(valOf("vixLow")),
        vixHigh: Number(valOf("vixHigh")),
        vxnLow: Number(valOf("vxnLow")),
        vxnHigh: Number(valOf("vxnHigh")),
        cnnLow: Number(valOf("cnnLow")),
        cnnHigh: Number(valOf("cnnHigh")),
      }),
    onSuccess: () => {
      setDraft({});
      setNotice("阈值已保存，触发判断与发送冷却按新区间执行。");
      onDone();
    },
    onError: (e) => setNotice(`阈值保存失败：${e instanceof Error ? e.message : String(e)}`),
  });

  const checkMut = useMutation({
    mutationFn: () => api.checkWorkbenchAlerts({}),
    onSuccess: (r) => {
      setNotice(
        r.alerts.length === 0
          ? `立即检查完成（${r.checkedAt} 北京时间）：四项均未触及阈值，未发送。`
          : `立即检查完成（${r.checkedAt} 北京时间）：触发 ${r.alerts.map((a) => a.message).join("；")}；发送结果：${
              r.dispatches.length
                ? r.dispatches.map((d) => `${d.label} ${d.status}（${d.detail}）`).join("；")
                : "无已启用通道，未发送"
            }`,
      );
      onDone();
    },
    onError: (e) => setNotice(`立即检查失败：${e instanceof Error ? e.message : String(e)}`),
  });

  const testMut = useMutation({
    mutationFn: (channel: ChannelId) => api.testAlertChannel({ channel }),
    onSuccess: (r) => {
      setChannelResults((p) => ({ ...p, [r.channel]: r.ok ? `测试发送成功：${r.detail}` : `测试发送失败：${r.detail}` }));
      onDone();
    },
    onError: (e, channel) =>
      setChannelResults((p) => ({ ...p, [channel]: `测试发送失败：${e instanceof Error ? e.message : String(e)}` })),
  });

  const toggleMut = useMutation({
    mutationFn: (args: Parameters<typeof api.saveAlertChannel>[0]) => api.saveAlertChannel(args),
    onSuccess: (r) => {
      setChannelResults((p) => ({ ...p, [r.channel]: r.message }));
      onDone();
    },
    onError: (e, args) =>
      setChannelResults((p) => ({ ...p, [args.channel]: e instanceof Error ? e.message : "保存失败，请重试。" })),
  });

  const toggleChannel = (channel: ChannelId, enabled: boolean) => {
    if (!alertConfig) return;
    const base = { channel, enabled, cooldownHours: alertConfig.cooldownHours };
    if (channel === "bark") {
      const c = alertConfig.bark;
      toggleMut.mutate({ ...base, barkServer: c.server, barkGroup: c.group, barkLevel: c.level as "active" | "timeSensitive" | "critical", barkSound: c.sound, barkCall: c.call });
    } else if (channel === "email") {
      const c = alertConfig.email;
      toggleMut.mutate({ ...base, host: c.host, port: c.port, secure: c.secure, user: c.user, from: c.from, to: c.to });
    } else if (channel === "sms") {
      const c = alertConfig.sms;
      toggleMut.mutate({ ...base, provider: c.provider as "webhook" | "twilio" | "aliyun", to: c.to, webhookUrl: c.webhookUrl, accountSid: c.accountSid, from: c.from, accessKeyId: c.accessKeyId, signName: c.signName, templateCode: c.templateCode });
    } else {
      const c = alertConfig.voice;
      toggleMut.mutate({ ...base, provider: c.provider as "webhook" | "twilio", to: c.to, webhookUrl: c.webhookUrl, accountSid: c.accountSid, from: c.from });
    }
  };

  return (
    <div>
      <p className="mb-3 text-xs leading-relaxed text-[var(--dim)]">
        阈值区间现状可直接修改保存；通道详细字段在交易工作台「阈值提醒」区配置，这里不擅自启用任何通道。
      </p>
      <h3 className="text-sm font-semibold text-[var(--text)]">阈值设置现状</h3>
      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {thresholdRows.map((row) => (
          <div key={row.label} className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-soft)] bg-[var(--veil)] px-3 py-2">
            <span className="min-w-20 flex-1 text-sm text-[var(--text)]">
              {row.label}
              <span className="ml-1 text-[11px] text-[var(--dim)]">
                现 {thresholds[row.low]}{row.unit} – {thresholds[row.high]}{row.unit}
              </span>
            </span>
            <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
              下限
              <input
                {...FIELDS.setWorkbenchThresholds[row.low]}
                aria-label={`${row.label}提醒下限`}
                value={valOf(row.low)}
                onChange={(e) => setDraft((p) => ({ ...p, [row.low]: e.target.value }))}
                className="w-16 rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
            </label>
            <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
              上限
              <input
                {...FIELDS.setWorkbenchThresholds[row.high]}
                aria-label={`${row.label}提醒上限`}
                value={valOf(row.high)}
                onChange={(e) => setDraft((p) => ({ ...p, [row.high]: e.target.value }))}
                className="w-16 rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
            </label>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimaryCls}
          disabled={saveThresholds.isPending || Object.keys(draft).length === 0}
          onClick={() => {
            setNotice("");
            saveThresholds.mutate();
          }}
        >
          {saveThresholds.isPending ? "保存中…" : "保存阈值"}
        </button>
        <button
          type="button"
          className={btnCls}
          disabled={checkMut.isPending}
          onClick={() => {
            setNotice("");
            checkMut.mutate();
          }}
        >
          {checkMut.isPending ? "检查中…" : "立即检查是否触发"}
        </button>
        {alertConfig ? (
          <span className="self-center text-xs text-[var(--dim)]">同指标同方向冷却 {alertConfig.cooldownHours} 小时不重复发送</span>
        ) : null}
      </div>
      {notice ? (
        <p role="status" className="mt-2 break-words text-sm leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
          {notice}
        </p>
      ) : null}

      <h3 className="mt-5 text-sm font-semibold text-[var(--text)]">四通道配置与启用状态</h3>
      {alertConfigError || !alertConfig ? (
        <p className="mt-2 text-sm text-[var(--dim)]">提醒通道配置仅所有者可查看与修改。</p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border-soft)]">
          {CHANNELS.map(({ id, label }) => {
            const c = alertConfig[id];
            const stateText = !c.configured ? "未配置" : c.enabled ? "已配置 · 已启用" : "已配置 · 未启用";
            return (
              <li key={id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-[6.5rem] flex-1 text-sm font-medium text-[var(--text)]">{label}</span>
                  <Pill
                    text={stateText}
                    cls={
                      c.configured && c.enabled
                        ? "bg-[var(--down)]/15 text-[var(--down)]"
                        : c.configured
                          ? "bg-[var(--gold)]/15 text-[var(--gold)]"
                          : "bg-[var(--border)]/50 text-[var(--dim)]"
                    }
                  />
                  <Pill
                    text={c.hasSecret ? "密钥已存" : "无密钥"}
                    cls="bg-[var(--border)]/50 text-[var(--dim)]"
                  />
                  <button
                    type="button"
                    className={btnCls}
                    disabled={toggleMut.isPending}
                    aria-label={`${c.enabled ? "停用" : "启用"}${label}通道`}
                    onClick={() => toggleChannel(id, !c.enabled)}
                  >
                    {toggleMut.isPending && toggleMut.variables?.channel === id
                      ? "保存中…"
                      : c.enabled
                        ? "停用"
                        : "启用"}
                  </button>
                  <button
                    type="button"
                    className={btnCls}
                    disabled={!c.configured || testMut.isPending}
                    aria-label={`发送${label}测试消息`}
                    onClick={() => testMut.mutate(id)}
                  >
                    {testMut.isPending && testMut.variables === id ? "发送中…" : "发送测试"}
                  </button>
                </div>
                {id === "bark" && c.configured && !c.enabled ? (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    Bark 当前已配置未启用（强提醒参数已就绪），不会自动发送；点「启用」后才开始推送，建议启用后先发一条测试并在 iPhone 上确认重要警告权限。
                  </p>
                ) : null}
                {!c.configured ? (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    配置不完整，先到交易工作台「阈值提醒」区补齐字段与密钥并保存，再回来启用/测试。
                  </p>
                ) : null}
                {channelResults[id] ? (
                  <p role="status" className="mt-1 break-words text-xs leading-relaxed text-[var(--text)] [overflow-wrap:anywhere]">
                    {channelResults[id]}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <h3 className="mt-5 text-sm font-semibold text-[var(--text)]">最近发送日志</h3>
      {alertLogs.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">尚无发送记录。</p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border-soft)]">
          {alertLogs.slice(0, 8).map((l) => (
            <AlertLogRow key={l.id} log={l} />
          ))}
        </ul>
      )}
    </div>
  );
}
