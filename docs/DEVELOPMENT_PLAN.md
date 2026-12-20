# 架构设计与分阶段开发记录

本文记录项目从本地独立版演进到单 Worker 双 D1 集成的架构与阶段交付情况。工程与数据红线见 [AGENTS.md](../AGENTS.md)，与主项目的集成边界见 [INTEGRATION.md](INTEGRATION.md)。

## 分阶段交付情况

### 第一阶段：本地独立运行

服务和 CLI 通过 [local.ts](../server/src/db/local.ts) 打开独立 SQLite 数据库，默认路径为 `data/ibkr.db` 和 `data/raw_xml/`。仓储接口定义在 [analysisRepository.ts](../server/src/db/analysisRepository.ts)，支持同步和异步适配器，保证业务层在同一一致快照上核算。

本地模式覆盖以下核心能力：

- 解析 IBKR Activity Flex XML 和净清算 NAV XML，按 SHA-256 归档原始报文，按业务主键幂等去重。
- 合并多子账户 USD 股票与期权持仓，按可配置起算日 `cutoffDate` 计算真实摊薄成本、持仓占净清算比例和已清仓收益。
- 提供导入前预览与冲突覆盖控制、按批次安全撤销与重放、单标的仓位推演和跨标的组合调仓计划。

### 第二阶段：本地多账本与分用途 Flex 配置

支持通过 `data/ledgers.json` 配置多个独立账本，每个账本拥有隔离的 SQLite 库、XML 归档和凭证文件。导入与同步前校验报文账户是否在授权集合内，出现越界账户时整份拒绝且不归档。

每个账本按用途分别保存持仓分析凭证和 NAV 凭证。持仓同步只读取分析配置，NAV 同步只读取净清算配置。限流冷却状态按查询用途独立记录，更换 Query ID 时自动解除对应冷却。

### 第三阶段：单 Worker 双 D1 并入 Family Fund

已在主项目 Worker 挂载 `/ibkr/` 静态资源和 `/ibkr/api/*` 接口，新增独立 D1 绑定 `ANALYSIS_DB`：

- [d1Schema.sql](../server/src/db/d1Schema.sql) 中所有业务表、索引和唯一约束均带 `ledger_id`，支持多账本隔离。
- [d1Repository.ts](../server/src/db/d1Repository.ts) 实现异步 D1 适配器，使用 D1 `batch` 读取一致快照并批量写入。
- [workerHandler.ts](../server/src/cloudflare/workerHandler.ts) 使用 D1 `pending_imports` 表保存 30 分钟限时预览，替代本地进程内存 `Map`；使用与主项目一致的 AES-GCM 方案加密保存 Flex 凭据，并复用主库 NAV 凭据。
- [export-d1-sql.mjs](../scripts/export-d1-sql.mjs) 支持将本地 `data/ibkr.db` 导出为 D1 迁移 SQL。

后续与主项目的深度融合开发在 Family Fund 仓库中继续推进。

## 核心技术选型

- 后端与核算引擎：Node.js 24、TypeScript、Express 5、`node:sqlite`、BigInt 定点数（[money.ts](../server/src/money.ts)，8 位小数）。
- 云端适配：Cloudflare Workers、Cloudflare D1、Web Crypto AES-GCM。
- 前端仪表盘：React 19、TypeScript、Vite，禁用 `useEffect` 和 `useLayoutEffect`，使用外部 store 与 `useSyncExternalStore`。
- 测试与门禁：`node --test`、TypeScript 类型检查、隐私与 `useEffect` 门禁脚本 [check-no-sensitive-data.mjs](../scripts/check-no-sensitive-data.mjs)、GitHub Actions CI。

## 摊薄成本公式

针对同一 `underlyingConid` 和起算日 `cutoffDate`，仅统计 `event_date >= cutoffDate` 的记录：

1. 账面持仓锚点取各子账户最新 `OpenPositions` 快照：
   - `openQty = sum(positionQty)`，多头为正，空头为负。
   - `bookCostTotal = sum(costBasisMoney)`。
   - `bookUnitCost = bookCostTotal / abs(openQty)`，仅在 `openQty != 0` 时计算。
   - 未平仓期权腿单独展示张数、行权价、到期日和未实现盈亏，不混入正股股数。
2. 起算日起累计摊薄项：
   - `stockRealizedPnl`：正股平仓产生的 `fifoPnlRealized` 之和，已净扣佣金。
   - `optionRealizedPnl`：底层标的下全部期权平仓或到期产生的 `fifoPnlRealized` 之和，已净扣佣金。
   - `dividends`：股息与替代股息收入，为正值。
   - `withholdingTax`：股息预扣税，为负值。
   - `stockOtherFees`：可归属到个股且未计入成交盈亏或成本的独立费用，为负值。
3. 真实摊薄成本：
   - `netDilutionOffset = stockRealizedPnl + optionRealizedPnl + dividends + withholdingTax + stockOtherFees`
   - `dilutedTotalCost = bookCostTotal - netDilutionOffset`
   - `dilutedUnitCost = dilutedTotalCost / abs(openQty)`，累计净收益超过账面本金时单价为负。
4. 视图划分：
   - 当前合并持仓表展示 `openQty != 0` 的底层标的。
   - 已清仓与纯期权收益表展示 `openQty == 0` 但在起算日之后有已实现盈亏或股息的底层标的。

## 数据表结构

本地 SQLite 与云端 D1 保持相同的核心表结构，D1 表额外包含 `ledger_id` 列以及 `pending_imports`、`analysis_credentials` 两张云端辅助表：

- `raw_xml_imports`：记录 `import_id`、`sha256`、`source_type`、`imported_at`、`query_name`、`statement_from`、`statement_to`、`file_path`、`account_ids_json`。
- `position_snapshots`：记录各账户每日持仓快照、成本、现价、市值、未实现盈亏、期权属性和 `percent_of_nav`。
- `equity_summary_snapshots`：记录各账户每日净清算 NAV 总额。
- `trades`：记录成交明细、佣金、`fifo_pnl_realized` 和备注，按账户与 `trade_id` 去重。
- `cash_transactions`：记录股息、预扣税、利息和费用流水，按账户与 `transaction_id` 去重。
- `app_settings`：记录 `cutoff_date` 等持久化设置项。
