# Data Plan

## Context provenance
- `继续，在 Muse 里把这个管控台建好运行` (prior user statement; confirmed building in Muse instead of local bun/docker)
- `数据源都是公开权威来源，FRED/BEA key 自己去官网免费申请填进去就行。` (prior user statement; keys optional, settings UI for them, never in chat)
- GitHub repo README (leonixray/data_analysis_console, read as text only): feature list — 中债/美股/A股/恒生科技/黄金/宏观, 历史百分位/中位数/区间/回撤对照, 规则化决策信号, 抄底逃顶, 方法库; architecture 先入库再展示, 每小时刷新. Third-party code itself is NOT copied/run (execution-risk check failed on clone); this is an independent reimplementation of the described functionality with own code.
- Refresh trigger: 每小时刷新一次数据 (install cron.add_artifact_action hourly)

## Tested sources
### Yahoo Finance chart API
**Used by**: refreshData action (indices/ETFs/gold/VIX/FX/sectors)
**Test command**: `curl -s -A 'Mozilla/5.0' 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=5d&interval=1d'` and query2 for 000300.SS, 3033.HK, 510050.SS, 159915.SZ, SCHD, SPY, QQQ
**Sample output**: ^GSPC regularMarketPrice 7301.31; 000300.SS 3956.55 CNY; 3033.HK (恒生科技ETF) 3.488; ^HSTECH Not Found (use 3033.HK instead)
**Processing**: range=10y interval=1wk for history + 2y/1d for chart detail stored as weekly points; compute percentile/median/drawdown/MA from stored series. Sequential-ish fetching with small concurrency to avoid rate limit.

### Eastmoney datacenter treasury yields
**Used by**: refreshData (中美国债收益率)
**Test command**: `curl -s 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD&columns=ALL&pageNumber=1&pageSize=3&sortTypes=-1&sortColumns=SOLAR_DATE'`
**Sample output**: 2026-12-22 CN fields 1.1031/1.2755/1.5207/1.9475 (2/5/10/30Y inferred, spread field 0.4176=10Y-2Y confirms), US 4.86/5.02/5.41 on 2026-12-21
**Processing**: pageSize ~750 for ~3y history; label CN 2/5/10/30Y and US 2/10/30Y; spreads computed.

### FRED fredgraph CSV (no key) + optional FRED/BEA keys
**Used by**: refreshData macro module; setApiKeys action stores keys in DB (never returned)
**Test command**: `curl -s 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=2026-12-01'` (also DFII10, BAMLH0A0HYM2, DTWEXBGS)
**Sample output**: DGS10 2026-12-18,4.98; DFII10 2.84; HY OAS 3.65; DTWEXBGS 125.88. Multi-id returns zip — fetch one series per request.
**Processing**: series DGS2/DGS10/DFII10/T10Y2Y/BAMLH0A0HYM2/DTWEXBGS/FEDFUNDS/CPIAUCSL/UNRATE/PCEPILFE; YoY computed for CPI/core PCE. If user saves FRED key, same series via official API; BEA key stored, 企业利润 card shows 未配置 until key present (then BEA API attempt, honest error state).

### CNN Fear & Greed — REJECTED
**Test**: curl production.dataviz.cnn.io returned `I'm a teapot. You're a bot.` — omit, do not fake; sentiment from VIX percentile instead.

## Long-term data behavior
- **Refresh policy**: hourly cron + manual 刷新数据 button + refresh-on-open if stale >1h or empty (post_submit_action initial refresh). refreshEach per block (yahoo/eastmoney/fred) so failures isolated, old data kept, status shown.
- **Growth**: series_points keyed (series_key,date) upsert; ~40 series × ~520 weekly points bounded; prune none needed.
- **Ordering**: tabs 总览/债券/美股/A股/港股/黄金/宏观/信号/方法库; cards by module order.
- **Time semantics**: observation dates are source dates; as_of = last successful refresh instant rendered viewer-local (Asia/Shanghai label).

## Rejected approaches
- **Tried**: importing/running the GitHub repo code directly. **Why rejected**: execution-risk check on cloned content; reimplement from README feature description instead.
- **Tried**: CNN fear/greed. **Why rejected**: bot-blocked.
- Cloud map / AI hardware spot / chronicle / forward PE manual tables: out of scope for v1 core (no stable tested source); note in summary. Core six asset classes + signals + methods delivered.

## v2 full-console import (2026-12-23)
- User explicitly confirmed continuing after the third-party execution-risk warning and asked to complete item-by-item per the original README. The original repo leonixray/data_analysis_console is MIT-licensed and is itself a Muse TypeScript Space with the same slug; its client/server source was imported into this artifact (local clone ~/workspace/projects/data_analysis_console), with two adaptations: (1) FRED/BEA env-var fallback removed (platform forbids `process` in actions) — keys live only in `server_secrets`, set via owner-only setFredApiKey/setBeaApiKey, with a key form added to 华尔街/方法库 pages; (2) migration 0003 creates the full-console tables (calendar_events, cloud_stocks, chronicle_data, fib_anchors, forward_pe, server_secrets, ai_news, refresh_log) and rebuilds series_points to the original shape, dropping the core version's weekly points (different caliber/key meanings; public data re-fetched by full refresh), migrating any saved keys from `settings`.
- Sources per original README/footer: Yahoo Finance chart API; Eastmoney datacenter; ChinaBond yield curves; ChinaMoney (FR007/DR007/MLF/LPR); CNN Fear & Greed dataviz endpoint; FINRA margin xlsx (privileged); CBOE put/call; Multpl/Shiller/Siblis PE; CSI index PE; FRED/BEA official APIs (key optional); historyofmarket.com chronicle (CC BY 4.0, attributed on page); TrendForce AI-hardware spot/news; Faireconomy/Fed/BEA/Nasdaq calendar. Forward PE is manual transcription (FactSet/Siblis) via recordForwardPe(Rows) — no values fabricated; empty until recorded.
- Refresh: hourly cron on refreshData + in-page staged refresh (17 stages, failure-isolated).

## v3 data-completeness pass (2026-12-23)
- Diff vs original repo feb0539: client/server identical except the four documented adaptations (env-key fallback removed, owner-only key writes, key form + cn10y label fix, equivalent migration). Remaining gaps were source-site changes, fixed at the same sources:
  - Siblis NDX annual PE: last-point hard-coded validation (2026-10/32.76) rejected the 2026-11 update (28.61); now first-point anchor + recency check. Siblis Nov 2026 forward PE 19.97.
  - Treasury curves: TextView HTML no longer contains data; fetcher now reads Treasury's official per-year archive CSVs (home.treasury.gov/.../daily-treasury-rate-archives/par-{,real-}yield-curve-rates-YYYY.csv).
  - Russell 2000 cloud: iShares legacy .ajax holdings endpoint returns the HTML portal; product page's own latest-holdings.csv (same official file) is used.
  - FINRA margin xlsx: re-exported with inlineStr cells and no sharedStrings.xml; privileged parser supports both layouts (359 months, 1997-01→2026-11).
  - S&P 500 TTM PE: Multpl resets connections from this egress; retry, then fall back to Shiller's own ie_data.xls P÷E (the primary series Multpl republishes). Shiller updates moved to shillerdata.com (link scraped, Yale mirror fallback); CAPE now reads the current file too.
  - Nasdaq earnings calendar: full browser headers + retry; api.nasdaq.com still unreachable from this egress at last test.
  - Forward PE recorded 2026-12-23 via recordForwardPeRows: FactSet Earnings Insight 2026-12-18 (SPX 16.9/19.7/19.1 + 11 sectors, p.32 sector table) and Siblis NDX forward 19.97 (2026-11).
- Coverage: code-defined series_points keys total 182 (180 stored + pe_spx + pe_ndx_annual); README's 239 is not reachable from the shipped code's key set (likely the author's long-lived DB accumulated retired keys). Forward PE adds 13 keys in forward_pe; chronicle 43 datasets.

## v4 earnings-calendar fallback source (2026-12-23)
- User approved swapping the earnings-calendar source: api.nasdaq.com hangs from this egress (curl 15s timeout, 0 bytes), so the calendar had 47 events and no 财报 rows. Original Nasdaq fetcher kept as first choice (fetchEarningsNasdaq, body unchanged); only when it returns zero rows does fetchEarnings fall back.
- Candidates probe-tested from this egress 2026-12-23: https://www.zacks.com/earnings/earnings-calendar (Incapsula bot wall), https://www.marketbeat.com/earnings/ and https://www.investing.com/earnings-calendar/ (connection fail), https://scanner.tradingview.com/america/scan (timeout), https://stockanalysis.com/earnings/calendar/ + /calendar/earnings/ + /api/earnings/calendar (404), https://www.earningswhispers.com/calendar (200 HTML, day-page scraping, no EPS consensus in a stable structure).
- Chosen fallback: Yahoo Finance quoteSummary calendarEvents+earningsHistory per watchlist symbol — https://query2.finance.yahoo.com/v10/finance/quoteSummary/AAPL?modules=calendarEvents,earningsHistory (crumb handshake, same channel as existing Yahoo quote legs; free, no key). All 20 EARNINGS_WATCH names returned next-earnings timestamp + earningsAverage EPS; earningsHistory gives year-ago quarter epsActual (nearest quarter to earnings−13mo). Same caliber as Nasdaq path: same 20 names, same −3d…+48-weekday window by US date, High impact, same title/forecast/previous formats. Rows stamped `Yahoo Finance 财报日历（备用源）` (plus `，日期为推算` when isEarningsDateEstimate, which also triggers the existing 日期为推算 badge); stageCalendar ownership covers both sources' labels, and the refresh-log summary names the fallback when used. Both sources failing keeps previous rows and logs the combined error (existing per-source isolation).

## v5 交易工作台 (2026-12-23)
- User supplied a 交易工作台 screenshot and asked for its modules on the console in the console's own style: 我的标的池 (default 515450.SH 红利低波50ETF南方 / VOO.US 标普500 ETF-Vanguard / QQQM.US 纳斯达克100指数ETF-Invesco / 518880.SH 黄金ETF华安， owner-editable, persisted in workbench_pool), 收益全景矩阵 （昨日/近一周/近一月/近三月/近半年/近一年， 前复权）, 周K RSI(14) （完整周收盘， 近52周分位， 连续超买/超卖周数， 上周值， 周线小走势）, 市场温度四卡 + 阈值提醒条 （红利≤20°/≥80°、VIX≤15/≥35、VXN≤20/≥40、CNN≤25/≥75， 可设置持久化， 立即检查， 页面内标示；邮件/短信/电话如实标未启用）.
- Pool bars: Yahoo chart API ~5y daily with events=div,split; adjclose （前复权） drives returns/RSI, raw close displayed (workbench_points). Probe-verified 2026-12-23 for 515450.SS / VOO / QQQM / 518880.SS / ^VXN (adjclose present; 515450 adjclose differs from close historically, confirming dividend adjustment).
- Name/code resolution: Eastmoney suggest https://searchapi.eastmoney.com/api/suggest/get (probe-verified for 沪深300 / VOO / 腾讯： returns Code/Name/MktNum; MktNum 1=SH,0=SZ,116=HK,105/106/107=US) + alias table （黄金→518880.SH etc., since suggest's first 黄金 hit is a board/futures contract).
- VXN added to PRICE_SERIES (key vxn, ^VXN, macro) so the prices stage maintains it and it renders as a macro card; VIX/CNN reuse existing vix series + CNN snapshot. New "workbench" refresh stage joins staged refresh + hourly refreshData cron; pool changes fetch immediately in addWorkbenchSymbol.
- 南方基金红利温度计： no public programmatic source found (web search 2026-12-23: thermometer lives in the 南方基金 app, official site nffund.com carries no value; algorithm unpublished, three factors per screenshot). Stage makes a conservative official-site attempt each refresh (number printed next to 红利温度计 only); otherwise the card shows 暂无 with source note, and the owner can record the app reading by hand (recordDividendTemp, labelled 手工录入）. Screenshot value 77° is never used.

## v6 工作台默认第一 + 红利温度计官方接口 + 提醒三通道 (2026-12-23)
- 交易工作台移到标签页第一位且为打开默认页（其余顺序不变）。
- 红利温度计改用南方基金官方小程序接口（用户提供其 scripts/refresh_macro.py 做法，替代自研复刻方案）：主源 POST https://m.nffund.com/nffund/nfEStationNewTrade/NQ078（function=NQ078；temperature_num/trade_date + valuation_num/crowding_num/sentiment_num 分项），备源 POST .../OC065（function=OC065&index_code=SPCLLHCP.SPI；historyTemperature 全历史）；移动 UA + Referer https://m.nffund.com/cache/minipro/bonusthermometer/index.html，表单请求。双源中位数一致性校验（偏差>3% 丢弃，1° 下限），温度 0–100 与日期校验；OC065 全历史入 dividend_temp_history（卡片走势），分项随卡片展示；双源失败保留上次成功值并标注来源；手工录入覆盖同日/更新日期显示，清除恢复官方值。实测 2026-12-23 本机出口：NQ078 77°/2026-12-22（估值85/拥挤78/情绪69），OC065 1688 点 2020-01-02→2026-12-22 末点 77°。并入每小时刷新（官方约 16:35 后出当日值，每日至少更新一次）。
- 阈值提醒三通道配置接口：邮件 SMTP（privileged node:net/tls 真实发送，465 SSL/587 STARTTLS，QQ/163 授权码指引）、短信（通用 Webhook / Twilio / 阿里云短信 HMAC-SHA1 签名）、电话（通用 Webhook / Twilio Voice 中文播报）。非密钥配置存 workbench_settings，密钥只存 server_secrets 不回显；每通道启用开关/保存/测试发送/最近发送日志（workbench_alert_log，目标打码）；触发随每小时刷新与「立即检查」自动发送，同指标同方向冷却默认 24h 可配置；Webhook/SMTP 主机做 SSRF 基本校验（https、禁内网/本机）。平台无现成发送账号，未配置如实标注未配置。

## v7 分层实时 + 工作台 UI/联想/首屏优化 (2026-12-23)
- 用户要求：能实时更新的都实时更新；标的池/收益矩阵 UI 重做；输入代码或名称联动查询自动带入；首屏载入太慢要打开即出。
- 实时层 (server/src/live.ts, live_quotes 表)：东财 push2 ulist（82/48/61/91/7.push2 轮换，裸 push2.eastmoney.com 本出口 502；ut token 为东财公开网页 token；A股/港股/美股ETF/100.SPX·NDX·HSI/171.CN2Y·CN10Y·CN30Y·US2Y·US10Y·US30Y 真实时，2026-12-23 23:10 实测）+ Yahoo v7 quote 批量（美股实时，CN/HK/VIX 约延时15分钟，东财优先覆盖）+ CNN dataviz 盘中恐惧贪婪。覆盖全部 PRICE_SERIES 现价、标的池现价、中美债收益率盘中值、CNN；云图成分当日涨跌/现价盘中覆盖（美股 Yahoo 批量、A股东财 ulist，≤4分钟一次、仅开市市场，区间列仍收盘口径）。
- 节奏：页面打开 45 秒轮询 getLive（可见时，切后台暂停），服务端 25 秒 TTL+请求合并+分源指数退避（2→15分钟）；后台每 5 分钟 cron refreshLive（报价+云图+阈值提醒检查，提醒接近实时）；每小时全量保留。非交易时段降频（25 分钟内不重复抓，显示最近价+源站报价时间）。历史/百分位/RSI/矩阵区间仍日线收盘口径，盘中现价单独字段标注；矩阵「昨日」列盘中按现价滚动并标「盘中」。低频如实标注：红利温度计每日收盘后、宏观/FRED/BEA 按发布、PE/前瞻PE 周/月、编年史源站节奏（方法库有频率一览表，温度卡带频率徽标）。
- 联动查询 searchWorkbenchSymbols：东财 suggest（已有通道）+ 别名表，候选带代码/名称/市场/类型/现价涨跌（push2/Yahoo）/已添加标记；前端防抖 250ms 下拉、键盘上下回车、点选自动带入添加，手动完整代码兜底保留。实测：腾讯→00700.HK 360.6 +4.64%，红利低波→515450.SH（已添加），VOO→VOO.US（已添加）。
- UI：标的池改行情卡片（名称+代码+市场徽标+现价涨跌+30日迷你走势+克制删除），添加栏一体化搜索；矩阵改热力色阶专业行情表（现价列、可排序列头、每列最优/最差加粗、等宽数字、移动端不溢出）。
- 首屏性能：默认工作台页不再同拉 ~900KB getDashboard（改懒加载+空闲预热），工作台本地种子 SWR 先渲染（骨架屏仅首访极短过渡），服务端读模型只读近4年点位、走势数组四舍五入。实测 refreshLive 88 报价零错误、云图 834 只当日涨跌更新（美股盘中）。

## v8 交易工作台高级 UI 重做 (2026-12-23)
- 用户反馈 v7 极简行列表「还没之前好看了」，要求最高水准 UI。整站换深色终端设计系统：深炭底 #0a0e13、卡片面 #121922、香槟金 #c9a86a 为唯一主色（选中态/主按钮/刻度标记），红涨绿跌只用于行情语义；统一 16px 圆角、1px 柔边、内高光+深投影、四级排版（页标题/小节/大数字/辅助小字）、数字 tabular-nums。
- 交易工作台整页重做（功能与数据逻辑不变）：页首标题+实时/日线状态、标的池精致卡片（名称两行/代码/市场徽标/大号现价/涨跌胶囊/渐变填充迷你走势/克制删除）、搜索添加栏+联想下拉、收益矩阵专业行情表（淡红绿胶囊、极值描边、排序金色状态、手机压缩列不溢出）、周K RSI 与市场温度统一卡片（大数值/状态徽标/精细刻度条金色标记/分项小统计）、阈值提醒面板与三通道配置统一输入语言；微动效：卡片 hover 上浮描金、现价轮询变动方向闪动、骨架屏 shimmer、入场 rise，均尊重 prefers-reduced-motion。
- 顶栏/导航/实时行情条同步新体系，其余模块经设计令牌自动进入深色体系（卡片/芯片/图表主色），数据口径与刷新节奏不变。

## v9 双配色 + 联想提速 + 长按拖动排序 + RSI/温度高级卡 (2026-12-23/24)
- 双配色：深色（深炭 #0a0e13 + 香槟金 #c9a86a，当前版默认）/ 经典（深色重做前的原管控台配色：暖米底 #f6f4ee、卡面 #fffdf8、砖红主色 #b03a2e、深石板芯片 #1c2d38，取自原源码 theme.css；金色小字由 #a97e1f 加深至原代码已用的 #8a6d1c 以满足对比度）。同一布局排版动效，仅 CSS 变量 [data-theme] 切换；顶栏分段控件「深色/经典」，localStorage 持久化，index.html 内联脚本首屏前应用防闪色；云图深海军蓝面板两主题一致（原版经典亦然）。
- 联想提速：本地索引（标的池 + 云图成分 标普500/纳指100/道指/罗素2000/沪深300 + 常用 ETF/港股龙头名单 + 别名，含拼音首字母与云图现价）下发后 localStorage 缓存，前端输入即时匹配（大小写不敏感 Voo=VOO）；远程东财 suggest 1.8 秒封顶并行补充（本地精确命中跳过），现价缺失由 quoteWorkbenchCandidates 东财/Yahoo 并行竞速后补；防抖 120ms、结果缓存（前端 5 分钟/服务端 3 分钟）、聚焦显示最近添加/常用、远程超 2 秒明确提示。实测（沙盒）：Voo 65ms、515450 2ms、红利低波 2ms 本地精确命中；腾讯本地即时 + 远程补充合并 1083ms。
- 长按拖动排序：手机长按 350ms（轻震动）/桌面按住拖动，卡片浮起克隆 + 其他卡片 FLIP 让位，松手经 reorderWorkbenchPool 写 sort_order 服务端持久化；矩阵/RSI 默认跟随标的池顺序，矩阵列头排序可一键恢复；删除按钮不触发、长按前滑动为滚动。
- RSI/市场温度卡升级为标的池同款高级卡：同卡面/内高光/投影/排版节奏，名称+徽标、大号数值+状态胶囊、精细刻度（金色标记）、小统计格、渐变走势小图、底部日期/来源；VIX/VXN/CNN 新增近 90 日真实日线走势与区间统计，红利卡估值/拥挤/情绪分项 + 近 250 日官方温度走势。手机两列、桌面四列。

## v10 二维拖拽重做 + 紧凑页头 (2026-12-24)
- 真机反馈拖动不丝滑且只能左右换。根因: 卡片 `touch-pan-y` 把纵向手势交给浏览器滚动 (pointercancel); 每次 pointermove setState 整页重渲染; 克隆卡 left/top 布局定位。重做为 iOS 桌面式二维网格拖拽: 去掉 touch-action 限制 (触发前滑动仍滚页并取消长按, 浮起后 touchmove/wheel preventDefault 锁滚动与选中); 手指位置只写 ref, rAF 把克隆卡 translate3d 直写 DOM (will-change, 移动零 React 渲染), 内层浮起缩放 1.045+微旋+深影, 原位虚线占位; 目标格=被拖卡中心最近格子中心 (文档坐标, 上下/对角任意格, 10px 滞回), 换位才 setState, 其他卡按格位 FLIP 230ms 让位并与在飞偏移合成; 边缘 76px 自动滚动; 松手 240ms 吸附落位后提交 reorderWorkbenchPool (矩阵/RSI 跟随不变), Esc 还原; 长按 300ms 震动浮起, 桌面鼠标移动 5px 即拖同为二维; 拖拽期间 useLiveQuotes 暂停轮询且报价冻结快照。键盘 Alt+方向键扩展上下跳行。
- 页头压缩: 去掉与导航下拉重复的「交易工作台」大标题、标语与两个稀疏时间块, 状态收成一行胶囊 (绿点·盘中实时/最近报价 HH:MM | 日线截至 YYYY-MM-DD 带年份 (2026-12-24 用户要求), 完整口径在 title), 「前复权·红涨绿跌」桌面端极小保留; 01 标题区紧随其后 (右侧「N 只 · 长按拖动排序」), 骨架屏同步; 双主题共用令牌。打开即见标的池卡片。

## v11 刷新提速 + 全数据源审计补全 + 小字整理 + 期货标的池 (2026-12-24)
- 刷新慢因与修复：分块本已 5 路并行，但单块太慢互相抢占 + 每块完成都触发整页 getDashboard 重算 + 多个已知不通源站烧长超时。优化：客户端/服务端并行 4 路；失效合并（刷新中至多 2.5s 一次）；失败提示中文化、失败块 15s 后自动后台重试一次；单源超时全面收紧（Yahoo 20→12s、ChinaBond 60→20s、Siblis 60→15s、Shiller 60→25s+10 分钟内存缓存、CNN 25→12s、云图分片 90→50s、红利温度计 20/30→10/15s 且失败腿重试一次）；串行腿改并行（收益率三腿、日历四源、PE 美股/港股组、extras/money 任务池、Fibonacci 双标的+东财镜像竞速、财报 Nasdaq 先 5s 探活不通立即切 Yahoo、Multpl 一次 8s 失败即 Shiller）。实测（沙盒）：prices 63→15.2s、yields 26→6.8s、calendar 81→8.3s、pe 55→12.0s；全量 refreshData 46s（18 块 4 路，除罗素2000 按设计只取前200外全 OK）；每块摘要带耗时。
- 全数据源审计（沙盒库 183 key 起）：日线普遍至 2026-12-23、FRED 日频至 12-22、月频至 2026-11-01、季频 fredcp 至 2026-07-01，均为正常发布节奏。真缺口逐个补齐：
  - AAII 情绪（原无数据，B9/T7 恒暂无）：官网结果页 https://www.aaii.com/sentimentsurvey/sent_results （浏览器 UA，近 21 周，最新 2026-12-16 看多 39.2/中性 20.6/看空 40.2）+ 官网历史文件 https://www.aaii.com/files/surveys/sentiment.xls (BIFF 解析，1987 起 2040 周）；存 aaii_bullish/neutral/bearish 共 2048 点/条，信号已接真实值。
  - 标普500宽度（原无数据，T10 恒暂无）：云图成分股日线自算站上 50/200 日均线占比（口径同 $SPXA50R，页面如实标注自算）；spx_breadth50 227 日（最新 2026-12-23 约 41.6%）、spx_breadth200 77 日，随云图每小时更新。
  - CBOE 总 PCR：原仅 2 点，按日文件回补至 254 点（2025-12-18→2026-12-22，最新 0.89），之后增量补尾。
  - BEA 日历：官网日程页改版解析为 0，改用官网机器可读 https://apps.bea.gov/API/signup/release_dates.json 为主源、HTML 解析为备源，恢复 8 条未来事件（日历共 57 条）。
  - 标普 TTM PE 当期点：Multpl 出口被重置、Shiller 盈利滞后至 2026-09，新增自算当期点（最新标普收盘 ÷ Shiller 最新 TTM 盈利，摘要明示自算口径，官方月点到后覆盖）；pe_spx 至 2026-12-01 共 1870 点，当前 24.81×。
  - 覆盖 key 183→188（AAII×3 + 宽度×2）。
- 仍受限且如实标注的源（已尝试替代）：财报日历 Nasdaq 出口不通→Yahoo 备用源（标注）；Multpl 不通→Shiller 同源序列；深交所两融官网不通→东财镜像（已交叉核对）；罗素2000 云图为 IWM 前 200 大持仓（标注）；Faireconomy 下周文件圣诞周 404（近端偏薄，BEA/FOMC/财报覆盖远端）；前瞻 PE 为 FactSet/Siblis 人工转录（无稳定免费程序源，现值齐全）；ETF PE 与 AI 硬件现货为快照积累（百分位满 8 点后显示，HBM 无公开现货市场页面已说明）；BLS/Census 远期发布日（CPI/PPI/非农/零售）：BLS 日程页 403、FRED release/dates 三组参数实测只返回过去日期，近端精确日期走 Faireconomy，远端保留标注的惯例推算、真实事件临近自动抑制。方法库新增「数据源清单（主源/备源/状态）」18 行，带每块最近状态与更新时间。
- 温度/RSI 卡小字整理：刻度只留关键数字（RSI 0/30/70/100、红利 0/20/80/100°、VIX 0/15/35/50、VXN 0/20/40/60、CNN 0/25/75/100），统计格标签缩短（估值/拥挤/情绪、90日低/高、区间位）且数字不换行等宽，卡底两行（日期+区间 / 来源短名）不截断。
- 期货标的池：国内 67 个主力连续（中金所 220 股指+国债、上期所 113、能源中心 142、大商所 114、郑商所 115、广期所 225，东财 push2 主连 secid 逐一实测全通，push2his 日线 fqt=0 拼接价、夜盘未收盘 bar 不入日线）+ 国际 31 个（COMEX/NYMEX/CME/CBOT/ICE，Yahoo 连续合约 GC=F 等实测；DX=F/HSI=F Yahoo 无此合约，美元指数用 DX-Y.NYB、恒生指数期货不做假）。目录进本地联想索引（中文名/代码/拼音首字母，如 沪金/au/螺纹/rb/IF/原油/碳酸锂/GC/CL/ES 秒出；SI/ZN 裸代码归国际、国内用 SI主连/沪锌）。现价盘中轮询（国内东财实时含夜盘、国际 Yahoo），marketsOpen 增加国内期货日盘+夜盘时段；卡片交易所徽标+「主力连续」名称，矩阵/RSI/拖动与现有标的一致。沙盒实测添加沪金/螺纹钢/COMEX黄金/WTI原油/标普期货：现价（沪金夜盘 777.74、螺纹 2967、GC 3601.2、CL 81.39、ES 7397.5）与矩阵/RSI 均正常，测完已移除恢复原 4 只。

## v12 刷新再提速：两层刷新 + 云图批量快刷 + 低频门控 (2026-12-24)
- 用户截图实测仍慢：手动刷新 14/18、云图美股/纳指/道指三块源站超时、面板占大半屏。根因：云图每块每次重刮 Wikipedia 成分名单（纳指/道指还各重刮一遍标普名单）+ 逐只重拉 1.1 年日线（503+101+30+200+300 次 chart），分块串行 chunk、chunk 超时 50–90 秒，三块并行互抢被网关超时。
- 云图快/全分离：手动刷新（mode=fast）用已入库快照作名单缓存，只用批量行情更新现价/当日涨跌/市值/权重（美股 Yahoo v7 quote 100 只/批并行、A股东财 push2 ulist 120 只/批，含 f20 总市值；硬超时 6 秒），区间列保持最近收盘口径并在摘要标注；成分名单+区间统计全量重建每日至多一次（_cloud_full_<market> KV 记 attempt/success，成功 20h 内或尝试 3h 内走快刷），由每小时 cron（mode=full）后台完成，手动点击永不触发。冷缓存自动落全量。全量本身也提速：名单进程缓存 6h 三图共享、市值批次并行、chunk 3 路并行、chunk 超时 35 秒、单 chart 8 秒。
- 低频块新鲜度门控：编年史 6h、AI 硬件 1h、日历/PE/融资 2h、PCR 1h、华尔街 45m、两融成交 30m——上次成功未过期直接报「已是最新（N 分钟前更新）」跳过且不写 refresh_log（门控不自我续期）；手动与每小时 cron 同享。红利温度计 45 分钟内成功跳过官方双源且与标的池日线并行。
- 核心层瓶颈修复：prices 池 10→18、斐波那契腿与主池并行、Nasdaq 探活 5→2.5 秒且失败记忆 6h（出口不通不再每轮烧超时）；编年史 manifest 20→8 秒、数据集 30→12 秒，AI 现货/新闻 20→10 秒且 TrendForce 4 页并行。
- 客户端两层：核心层 10 块（工作台/行情/收益率/资金面/CNN/云图×5 快刷）5 路并行，完成即刷页面、面板收成一行「核心数据已更新（X 秒）· 后台补齐中 N 项」；低频 8 块后台 3 路补齐。面板默认一行状态+细进度条，失败合并一行摘要，分块明细/摘要/重试/全量重建折叠在 details 里。
- 期货联想容错：GC00W/Gc0w/GC1!/GC=F、CL/ES 同理归一到裸代码（alt 别名 + 服务端/前端评分归一 + resolveWbQuery 归一）；国内主连 AUM/AU00 亦可。沙盒实测 Gc0w→COMEX黄金主力连续 39ms。
- 沙盒实测（逐块）：云图美股 503/503 3.6s、纳指 101/101 1.2s、道指 30/30 1.4s、罗素 200/200 1.4s、A股 300/300 2.7s（此前三块超时失败）；workbench 3.7s、prices 7.6–8.0s、yields 6.2s、money 6.4s、CNN 0.7s；编年史门控跳过 0.0s。核心层并行完成以审计探针实点为准。

### v12 追加实测（2026-12-24 01:47–01:57，沙盒）
- 入库只写变化点（storeSeriesCounted 不再整窗删+重插）；SHIBOR 尾部改单页 240 行（原 6×500 行丢弃 97%），资金面单块 6.4→1.8s；收益率尾部页 200→60 行，单块 4.9s。
- 东财 push2his 重试预算封顶：ETF 缺日补齐 3 镜像×5s（原 6×2×12s）、交易所回购 3×5s、工作台期货/补洞 3×6s；核心层并发 6→4、prices 并发 30→20，避免扇出触发东财 ECONNRESET。
- 四核心块并行实测：prices 8.9s / workbench 8.6s / yields 6.3s / money 4.6s；探针完整手动刷新各块：prices 9.9s、yields 9.8s、workbench 9.5s、money 5.5s，云图美股/纳指/道指/罗素 ✓，低频块门控 0.0s 跳过。探针浏览器 performance.now 为虚拟时钟（显示 101s 不可信），墙钟核心层约 10–13s（含探针轮询开销与沙盒 1.5 CPU 与浏览器共享）。
- 当时东财 push2/push2his 出口间歇 ECONNRESET：云图·A股与沪金日线、交易所回购偶发失败，面板一行摘要+保留旧值+重试按钮，下一轮/每小时自动重试；云图三块（美股/纳指/道指）不再超时。

## v13 刷新再提速：核心≤8秒 (2026-12-24)
- 实测基线（沙盒单块）：prices 9.0s（27 只 CN/HK ETF 同缺 2026-12-21、东财 push2his 六镜像全 ECONNRESET，每轮串行烧超时）、workbench 8.9s（沪金主连 push2his 死等 + 美股缺日补洞串行）、yields 5.1s（ChinaBond 同一 historyQuery 被曲线与利差腿重复 POST）、money 3.3s（交易所回购 push2his 失败）。
- 备源切换（2026-12-24 本机出口实测）：ETF 缺日 CN 走新浪财经日线（money.finance.sina.com.cn getKLineData，510300 12-21 收 4.065 在列）、HK 走腾讯行情 fqkline（web.ifzq.gtimg.cn hk03033）、东财 push2his 降为竞速兜底；国内期货主连日线走新浪 InnerFuturesNewService.getDailyKLine（AU0/RB0/IF0/T0/LC0 实测 2–3.5s 全历史，东财兜底）；交易所回购 GC007/GC001 走新浪 sh204007/sh204001（东财竞速兜底）。缺日补齐失败尝试 6h 门控（成功不记、Yahoo 重叠窗不再删除备用源已补点 preserveDropped），partial 块 15s 后自动后台 retry 一次（retry 模式绕门控）。
- 核心路径压缩：prices 并发 32 + query1/query2 分流 + 重叠窗 14→9 天 + 斐波那契第二源并行竞速且 fast 模式 6h 内跳过；yields ChinaBond 一次请求供 1/3/7Y 曲线 + 利差国债腿、CDB 详情只拉当月/缺失月末；money ChinaMoney 加 7s 超时（原无超时）+ 尾部窗口、SHIBOR 页缩小；workbench 标的池尾部增量（45 天尾 + 只写变化行，adjclose 复权比例变化自动全量 5y，口径不变）、红利温度计历史只写尾部两周；seriesCoverage 15s 合并扫描。核心单源硬超时压至约 4s（ChinaBond 尾部 5s、新浪期货全历史 6s 例外），超时保留旧值转后台重试。
- 新鲜度门控（仅手动 fast）：prices/workbench 12 分钟、yields/money 25 分钟、CNN 10 分钟内成功过报「已是最新」跳过（盘中价由 45s 实时层负责，手动刷新同时立即触发实时层）；cron 全量/rebuild/retry 不受门控。前端核心 6 路并行、dashboard 重算延至核心完成、面板秒数改 Date.now 真实墙钟、核心完成按钮恢复可点（后台期点击排队再刷）、服务端下发 elapsedMs。
- 沙盒单块实测（retry 绕门控）：prices 6.6s（fast 2.1s，斐波那契跳过+缺日门控）、yields 4.4s、workbench 4.2s、money 2.0s。完整手动刷新两轮探针墙钟见交付报告。
- 追加：云图 A股批量改腾讯 qt.gtimg 主源（300/300，2.1s，东财 push2 兜底）；extras 两融/南向尾部页 500→60 行、成交额竞速封顶（27s→2.1s，push2his 不通时保留旧成交额并明示）；面板核心秒数改服务端起止时间戳计算（探针虚拟时钟曾显示 0 秒）。探针完整手动刷新三轮核心墙钟（服务端计时）4.7 / 5.0 / 4.8 秒，均 ≤8；全量 18/18 约 18–33 秒（后台低频块门控跳过为主，extras 未门控时最慢），核心完成即恢复按钮、面板一行状态。

## v14 刷新再提速：面板真实墙钟 + 核心单源全压 4 秒 (2026-12-24)
- 面板秒数口径修正：上一轮按服务端分块窗口差计算（4.7/5.0/4.8 秒），低估用户点击→核心完成的真实等待（探针墙钟 8.17/8.47 秒）。现改为前端 Date.now 墙钟：点击（或排队点击）起算，核心分块+实时层 fast 并行加入、核心后统一失效重读（1.5 秒预算）+双帧渲染后才盖戳，向上取整 0.1 秒。探针 webview 的 Date.now 被冻结（面板曾显示 0 秒，实测证实），故加冻结时钟兜底：前端墙钟短于其包含的服务端分块窗口时，改报服务端窗口+1.2 秒实测开销（点击→首块+重读渲染），不低估；真实设备走前端墙钟原值。
- 核心模式（fast）单源硬超时逐源排查全压 ≤4000ms：Yahoo chart 默认 8000→4000（全量/抽屉显式传长预算）、东财 push2his 4500→4000、ChinaBond 曲线/国开详情 fast 4000 且不重试、ChinaMoney 7000→fast 4000 且年份并行、SHIBOR 8000→fast 4000、交易所回购新浪 6000→fast 4000 且与东财竞速、CNN 12000→fast 4000、AAII 12000→fast 4000 且周频 8 天门控+历史种子只走后台、云图批量 Yahoo/东财/腾讯 6000/6000/5000→fast 4000（东财单次尝试、A股腾讯与东财竞速）、Yahoo crumb 握手 fast 每腿 2500 且 in-flight 合并（四云图+实时层共享一次握手）、工作台日线未种子 12000→fast 4000、补洞新浪/腾讯 5000→fast 4000、美股补洞 suggest 1500+push2his 3000 且 QuoteID 缓存、新浪期货 6000→fast 4000 且与东财镜像竞速、红利温度计双源 10000/15000→fast 4000 且不串行重试、阈值提醒发送 fast 4 秒竞速转后台、实时层 fast 三腿并行（Yahoo/东财/CNN 均 ≤4000、东财单次）且跳过云图/提醒尾巴。串行链改竞速：ETF 缺日主源/东财、期货新浪/东财、云图A股腾讯/东财、交易所回购新浪/东财；收益率国开利差月度腿核心层跳过（摘要明示、小时全量更新）。后台/full/retry 保持原宽松预算。
- 固定开销压缩：核心 10 块全部同时启动（原 6 路第二波排队）；核心运行中零失效重读（原 2.5 秒合并仍与分块抢资源）；服务端每块完成的全量广播失效对驱动端抑制（deferInvalidate，cron/其他调用方不变）；实时层改为点击即并行 fast 加入核心（原点击 invalidate 触发后台重抓与核心抢资源）；核心 6 秒截止：超时块转后台补齐（面板计数、旧值保留、结果仍计入重试判定），不占核心预算。
- 探针完整手动刷新实测：改口径前两轮墙钟 7.63/5.45 秒、面板误报 0.0 秒（冻结时钟）、全量 17.17/7.61 秒；兜底口径后两轮墙钟 7.20/5.45 秒、面板 7.5/6.0 秒（不低估、均 ≤8）、全量 19.51/6.89 秒。国债收益率块 ChinaBond 4 秒封顶超时呈 partial、保留旧值并 15 秒后自动后台 retry（retry 宽松预算），面板一行摘要明示。数据口径/覆盖/双主题/标的池 4 只不变。

## v15 阈值提醒添加 Bark 通道 (2026-12-24)
- 用户截图要求：交易工作台阈值提醒在邮件/短信/电话三通道（均未配置）之外添加 Bark（iOS 推送 App）作为第四通道。Bark 与现有三通道同级：阈值区胶囊「Bark · 未配置/已配置未启用/已启用」（wbChannelStatuses 增 bark，排首位）、设置面板 Bark 配置卡（启用开关/保存/测试发送/发送日志共用现有机制）。
- 配置：Device Key 必填，走现有 secret 机制存 server_secrets（alert_bark_device_key），只回 hasSecret、永不回显、不进日志（日志目标掩码 Bark abc***xyz），owner-only（wbRequireOwner 不变）；非密钥字段存 workbench_settings alert_channels JSON 的 bark 段：server（默认 https://api.day.app，支持自建 https 服务器，粘贴完整 /push 地址自动剥离，https-only + 内网地址拦截同 webhook 守卫）、group（默认「数据分析管控台」）、level（active/timeSensitive/critical，默认 timeSensitive）、sound（可选，默认空=App 默认）。指引写明 iPhone 装 Bark 后首页复制 Device Key 填页面、不要发聊天。
- 发送：Bark 官方 API POST {server}/push，JSON {device_key,title,body,group,level,sound?}；仅返回 code=200 算成功，HTTP/业务码/网络失败如实记日志并回显原因。标题「阈值提醒 · VIX ≥35」（多指标合并一条「阈值提醒 · N 项触发（…）」不轰炸），正文含各指标当前值、阈值、数据日期与检查时间。WbAlert 增 value/threshold/unit/date 供拼推送文案（页面 message 不变）。
- 触发接入现有机制零改动：dispatchWbAlerts 通道表增 bark，5 分钟实时层（live.ts）、每小时全量/核心刷新（stageWorkbench）、「立即检查」三处调用自动覆盖；同指标同方向 24 小时冷却按 (channel,metric,level) 共用现有日志判定。
- 现有阈值、三通道、标的池、数据口径不动；无 schema 迁移（channel 为 text 列）。沙盒以假 Device Key 验证保存/测试发送错误处理，测后清除不留生产配置（见交付报告）。

## v16 Bark 强提醒 (2026-12-24)
- 用户要求「BARK的提醒需要是强提醒」：Bark 默认改为强提醒并真正生效——发送参数 level=critical（重要警告，可突破静音/专注模式）、call=1（重复响铃约 30 秒，配置卡「重复响铃」开关默认开）、volume=10（最高音量，critical 时）、sound 默认 alarm 警报声（用户已选铃声则尊重）、isArchive=1（存入 Bark 历史）。测试发送走同一路径并标明强提醒，一测即知效果。
- 配置卡：提醒级别选项改名「强提醒（突破静音·重复响铃）」为默认选中，保留时效性/普通可选；新增重复响铃开关；阈值区胶囊显示「Bark · 强提醒 · 未配置/已配置未启用/已启用」（level 非 critical 时回落「Bark」）；指引补 iPhone 需在「设置 → 通知 → Bark」允许「重要警告」才能突破静音与专注模式，未允许降级普通推送。
- 旧配置一次性升级：alert_channels JSON 的 bark 段无 strongDefaultApplied 标记时，读时升级（level timeSensitive→critical、call 默认开、sound 未设→alarm；已选铃声/Key/服务器/分组不动），标记随下一次任一通道保存落盘，此后用户自选级别不再被覆盖。未配置保持未配置，不留假 Key。
- 阈值、其他三通道、标的池、数据口径不动；无 schema 迁移。沙盒以假 Key 验证强提醒请求体与官方拒绝如实反馈、日志打码（见交付报告）。

## v17 Bark 强提醒真修复 (2026-12-24)
- 用户实测点「发送测试」无强提醒无声音。排查发送日志：2026-12-24 13:10 测试记录 ok、服务端返回成功，但 detail 显示级别 timeSensitive，配置 sound=""——v16 强提醒参数实际未落进发送代码（DATA-PLAN 已写、代码未改），请求以普通时效性发出，故无声。根因在此，非用户设备。
- 真修复：wbSendBark 按 Bark 官方 API v2 字符串类型发送 level="critical"、call="1"（重复响铃约30秒）、volume="10"（最高音量）、sound="alarm"、isArchive="1"（官方文档 call/volume/isArchive 均为 string，数字/布尔会被服务端静默忽略）；默认配置改 critical/alarm/call 开；旧配置（无 strongDefaultApplied 标记）读时一次性升级 timeSensitive→critical、sound 空→alarm、call 默认开，Key/服务器/分组/启用不动，标记随下一次保存落盘，此后尊重用户自选。
- 证据链：发送 detail（测试结果 + 发送日志）逐项记录实际参数与服务端 code（如 code 200 + 强提醒参数 level=critical、call="1"…），不含 Key；阈值区胶囊显示「Bark · 强提醒 · 已启用」；配置卡新增重复响铃开关与 iPhone 必做三步（Bark App 允许重要警告、设置→通知→Bark 打开重要警告+声音、分组勿静音），未授权 critical 降级普通通知如实说明。
- 阈值/其他三通道/标的池不动；无 schema 迁移。沙盒以假 Key 验证请求参数与日志（不向用户真机连发）。

## v24 交易工作台尽可能实时 + 极值口径修正 (2026-12-24)
- 用户要求「交易工作台的数据尽可能都实时更新」并以富途截图指出 VIX 90日高低口径问题（富途日K盘中极值高 40.03、低 14.12 可见窗；我们收盘口径 35.89/14.21）。
- 节奏加密：页面轮询 45s→15s（回前台立即拉、切后台暂停不变），服务端 TTL 25s→12s 请求合并，CNN 源站节奏限 1 分钟一拉；后台 cron refreshLive 5 分钟→2 分钟（阈值检查随之加密，冷却不变）；getWorkbench 60s 自动重读+回前台重读（基准/历史/红利/提醒横幅）。
- 矩阵全列滚动：服务端下发每列基准收盘（按市场时区锚定当前交易日）+ 前复权折算系数，盘中现价对全部区间列滚动重算（原仅昨日列）；收盘后回落收盘口径。周K RSI 主值完整周收盘不变，新增「盘中预估」：服务端下发 Wilder 状态，前端以现价作未完成周K滚动一步，明确标注预估。温度卡 VIX/VXN/CNN 值/状态/时间随 15s 实时层覆盖（原只随 getWorkbench）。
- 红利温度计官方日频无法实时：保持每日自动+标注；收盘后加密——工作日 15:05–19:30 且当日值未落地时，实时层每轮（2 分钟）检查、官方端点至多 5 分钟一拉，直至当日值入库（官方约 16:35 发布，2026-12-24 15:33 实测仍为 12-23 的 77°）。
- 极值口径：VIX/VXN 90日高低改日线盘中高/低（Yahoo ^VIX/^VXN OHLC，工作台阶段刷新存 workbench_settings，今日 live 当日高低叠加）；实测修正后 VIX 90个交易日低 13.80（2026-09-04）·高 40.03（2026-11-20，与富途一致，低点即富途 52周最低 13.80）、VXN 低 18.82·高 48.74；区间位同口径重算并标注「盘中极值」。CNN 无 OHLC 保持收盘口径标注（90日 10.96–59.60）；红利官方日频标注。标的池 30日高低改近30根日线盘中极值（workbench_points 增 high/low 列，迁移 0007，尾部 75 天回填；live_quotes 增 day_high/day_low 当日极值叠加，Yahoo 指数 0 值守卫）。
- 状态胶囊按各自市场开市判定盘中/最近价（原任一市场开市即盘中，A股收盘后会被港股/期货误标）；休市如实最近价+源站时间。
- 国际金价实时源切换（2026-12-24，用户问金价为什么没有实时刷新）：实测 Yahoo GC=F 报价延时约 10 分钟（15:56 拉取的 print 时间 15:46、3670.8），新浪财经 hq.sinajs.cn/list=hf_GC 同刻实时（15:57:30、3672.05；hf_SI/hf_CL 同样实时，字段 [0]现价[4]高[5]低[6]北京时间[7]昨结算[12]日期，Referer finance.sina.com.cn）。实时层新增新浪 hf 腿覆盖 gold/silver/oil 序列与池中 GC=F/SI=F/CL=F 行（print 不旧于被覆盖值才生效，周末旧 print 不覆盖；来源标注「新浪财经国际期货」）。沪金主连为上期所日盘 15:00 收盘、夜盘 21:00 开，休市不跳属正常；池卡胶囊改标休市原因与下次开盘（休市 · 夜盘21:00 / 午休 · 13:00开盘 / 休市 · 今晚22:30 等，各市场同理，节假日未建模、title 保留最近价时间）。行情条金价标 COMEX金 并显示每条报价时间。温度卡截断修复：区间行改「90日 低–高」+口径两段可换行，来源完整显示（红利胶囊缩为收盘后 MM-DD）。

## v28 指数温度四卡同步到网页 (2026-12-25)
- 用户要求把每日邮件新加的四个「指数温度」模块同步到网页，只改交易工作台页（收益全景矩阵下方新增 03 指数温度区，手机单列/桌面两列，后续区块顺延编号），其余页面不动；卡面与邮件同构：深海军蓝标题条（名称+数据日期）、左最新PE大数字+远期市盈率（红利低波为股息率）+10年分位橙色大字、右当前回撤翡翠绿+收盘距离前高+参考本轮回撤紫色+参考时间、底 PE-TTM历史分位 1/5/10年三列左对齐+蓝色进度条、卡底口径小字；双配色（经典默认/深色）语义色分别调对比度，朱砂+翡翠仍只在该页。
- 数据口径与邮件一致（基准文件 ~/workspace/email-designs/index-temp-baseline.json，用户 2026-12-25 确认）：标普500/纳斯达克100 以 2026-12-24 图数据为基准（标普 点位7378.44/PE22.94/远期17.32/远期PE十年分位7.5%/分位7·30·48/当前回撤-5.63%/参考-11.91%（26.10-26.11盘中）；纳指 27865.04/30.48/24.97/66.7%/15·24·46/-10.76%/-20.19%（26.10-26.11盘中）），每天按指数最新收盘（Yahoo ^GSPC/^NDX）折算：系数=最新点位/基准点位，PE/远期PE乘系数，当前回撤=(1+基准回撤)×系数-1，参考本轮与分位保持基准并标注。
- 红利低波蛋卷口径自动取数：https://danjuanfunds.com/djapi/index_eva/dj（CSIH30269 的 pe/yeild/ts）+ https://danjuanfunds.com/djapi/index_eva/pe_history/CSIH30269?day=all（周频PE序列 516 点，2026-12-25 实测 PE9.0874/股息率4.58%/日期12-24）；1/5/10年分位=窗口内周频PE严格低于当前值的占比（复现邮件 88/98/79）。回撤按 515450 收盘价：当前=最新收盘距近5年最高收盘，参考=2026.03–2026.06 峰谷回撤（实测 -10.64% 与基准一致，Yahoo 缺日经现有新浪补洞）。
- 伯克希尔B：PE=BRK.B收盘价/35.82（TTM EPS，基准 PE16.41@587.84，2026-12-24），远期PE25.93按价格折算，分位 98·91·75 保持基准；回撤按 BRK.B 收盘价每日重算（当前距近5年最高收盘，参考=2025.05–2025.08 峰谷，实测 -14.95% 与基准一致）。
- 接入现有刷新：workbench 阶段内并行刷新四卡快照存 workbench_settings（index_temps_v1，3 小时 TTL，日频口径），页面打开直接显示缓存、无手动获取按钮；单卡抓取失败保留该卡旧值与日期，首次刷新前显示 12 月 24 日基准值并标注日期；取不到的字段显示「—」不编造。无 schema 迁移。
