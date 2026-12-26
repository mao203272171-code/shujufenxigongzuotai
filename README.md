# 数据分析工作台（shujufenxigongzuotai）

中债、美股、A股、港股恒生科技、黄金、宏观指标与交易工作台（标的池、收益全景矩阵、市场温度、指数温度、周K RSI、阈值提醒）。

基于开源项目 leonixray/data_analysis_console（MIT，见 LICENSE）导入 Muse 运行并持续迭代：原版 20 个标签页 + 交易工作台，分层实时刷新、双配色、红利温度计接南方基金官方接口。

## 结构
- `client/` 前端源码
- `server/` 后端源码（数据抓取、信号、阈值提醒通道：邮件/短信/电话/Bark）
- `config/` 配置示例（真实持仓不要提交）
- `drizzle/` 数据库表结构迁移

密钥（FRED/BEA/Bark 等）只存服务端密钥表，不在本仓库。代码由 Muse 每 30 分钟检查更新并自动同步。
