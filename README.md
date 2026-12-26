# 数据分析工作台（shujufenxigongzuotai）

中债、美股、A股、港股恒生科技、黄金、宏观指标与交易工作台（标的池、收益全景矩阵、市场温度、指数温度、周K RSI、阈值提醒）。

基于开源项目 leonixray/data_analysis_console（MIT，见 LICENSE）导入 Muse 运行并持续迭代：原版 20 个标签页 + 交易工作台，分层实时刷新、双配色、红利温度计接南方基金官方接口。

## 结构
- `client/` 前端源码
- `server/` 后端源码（数据抓取、信号、阈值提醒通道：邮件/短信/电话/Bark）
- `config/` 配置示例（真实持仓不要提交）
- `drizzle/` 数据库表结构迁移

密钥（FRED/BEA/Bark 等）只存服务端密钥表，不在本仓库。代码由 Muse 每 30 分钟检查更新并自动同步。

## 完整复现
仓库含全部源码、依赖锁定文件（bun.lock）、数据库表结构（drizzle/ 迁移）、数据方案（DATA-PLAN.md）和空间配置（space.json），足够完整复现：
1. `bun install` 按 bun.lock 装回全部依赖（node_modules 不入库，装回的版本完全一致）。
2. 按 drizzle/ 迁移建空库，首次刷新会自动抓取并积累数据（数据库不入库：里面有个人密钥、阈值和标的池，且行情数据可重新抓取）。
3. 在页面表单填自己的 FRED/BEA/Bark 等密钥（不回显、只存服务端）。
4. 图标 icon.webp 为二进制文件，未随代码同步，不影响功能。
5. 不在 Muse 里跑也可以：仓库含原项目的 standalone/ 独立运行层、Dockerfile、docker-compose.yml 和 .env.example，照原项目方式自托管；原版 drizzle 迁移在 docs/upstream-drizzle/（Muse 版用等价迁移，见 drizzle/）。
