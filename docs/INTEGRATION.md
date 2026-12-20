# 与 Family Fund 的集成说明

本项目作为 Family Fund 的 IBKR 持仓分析子项目独立孵化，用于验证多账户持仓归集、真实摊薄成本、仓位推演、组合调仓和 Cloudflare D1 云端适配。原主项目中的早期持仓模块已在 [Family Fund PR #79](https://github.com/spicy-man/family-fund-manager/pull/79) 撤销。

单 Worker 双 D1 的云端集成已在 [Family Fund PR #81](https://github.com/spicy-man/family-fund-manager/pull/81) 和本仓库 [PR #103](https://github.com/spicy-man/ibkr-data-analysis/pull/103) 完成上线。本仓库保留当前开源里程碑版本，后续与主项目深度联动的迭代在 Family Fund 仓库中继续进行。

## 架构边界

- 下载层只负责向 IBKR Flex Web Service 发起只读请求并取得 XML，不处理业务入库。
- 解析层将 `OpenPositions`、`Trades`、`CashTransactions` 和 `EquitySummaryByReportDateInBase` 标准化，显式报告非 USD 或不支持的资产记录。
- 核算引擎只接收结构化快照并输出汇总结果，不依赖 SQLite、D1、网络请求或 React。
- 云端采用单 Worker 绑定双 D1：主库 `DB` 负责基金份额、成员权益、NAV 和登录鉴权，分析库 `ANALYSIS_DB` 负责持仓快照、成交、现金流水、导入记录和限时预览。
- 持仓分析结果只读展示，不写入主库的基金份额、成员权益、高水位或历史结算记录。分析库故障不阻断主项目 NAV 同步。

## 已完成的集成能力

- [d1Schema.sql](../server/src/db/d1Schema.sql) 与 [d1Repository.ts](../server/src/db/d1Repository.ts) 实现按 `ledger_id` 隔离的异步 D1 仓储，与本地 `SQLiteRepository` 在相同虚构样本上的核算输出一致。
- [workerHandler.ts](../server/src/cloudflare/workerHandler.ts) 处理 `/ibkr/api/*` 全部接口，复用主项目口令登录会话、同源 CSRF 校验和 CSP 响应头。
- Flex 凭据采用与主项目一致的 AES-GCM 加密方案：NAV 同步自动复用主库 `ibkr_credentials` 及环境变量，持仓分析凭据加密存于 `ANALYSIS_DB.analysis_credentials`。
- [export-d1-sql.mjs](../scripts/export-d1-sql.mjs) 负责将本地 `data/ibkr.db` 导出为 D1 兼容 SQL，剥离本地归档路径和冷却键。
- 前端通过 `VITE_BASE_PATH=/ibkr/` 挂载到主项目同域子路径，并与主看板侧栏双向跳转。
