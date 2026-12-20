# IBKR 持仓与真实摊薄成本分析器：分阶段开发计划

> 本文保留早期设计和阶段记录，部分技术方案已调整。当前工程流程以 [AGENTS.md](../AGENTS.md) 为准，后续方向见[集成计划](INTEGRATION.md)。

## 当前开发计划 · 本地 SQLite 到单 Worker 双 D1

### 第一阶段 · 本地独立运行

服务和 CLI 通过 [本地工厂](../server/src/db/local.ts) 打开同一个独立库，默认仍使用 `data/ibkr.db` 和 `data/raw_xml/`。现有报表无需搬迁。独立版一次使用一组分析凭证，切换 Query ID 不会切换数据库。不要把不同账本的报表导入同一独立库。

[仓储接口](../server/src/db/analysisRepository.ts) 由服务端注入，一个实例只对应一个存储范围。业务层等待同步或异步结果，在同一快照上核算。SQLite 适配器保留事务、去重和独立的原始 XML 目录。具名账本各用独立子目录，目录由稳定账本 ID 派生。第二阶段已开放本地账本选择，旧库仍需显式迁移。

### 第二阶段 · 账本和 Flex 查询配置（进行中）

继续扩展核算功能前，先看[三个开源项目的源码对比与复用评估](OPEN_SOURCE_REVIEW.md)。其中记录了摊薄成本对照实验、空仓快照问题，以及评估 ibkr-flex-ledger 能否接入 Family Fund 的待办。

已实现[本地账本配置](../README.md#多账本与子账户映射)、页面切账、CLI 账本选择、子账户校验和分户去重。每个账本可[分别保存持仓分析和 NAV 查询](../README.md#按用途保存查询)，每种用途一组凭证。持仓同步只读取分析配置，NAV 同步由主项目负责。虚构样本覆盖跨账本拒绝、缺户提示、切账预览失效和同号流水撤销。[阶段 4 本地月度对账与重建](PHASE_4.md)未通过，须补足覆盖与变动证据后复验。

后续工作包括接入授权会话、为同一用途配置多条分户查询、共享令牌限流和旧库迁移。完整验收目标如下。

- 由服务端从已授权会话确定稳定的 `ledger_id`，在每个账本下配置允许的子账户集合。切账时重建上下文，隔离凭证、查询、预览、统计起点、缓存和历史。旧库必须先备份并核对账户归属，再显式迁入，禁止默认归入第一个账本。
- 每个账本按用途分别保存 NAV 和持仓分析 Query ID。NAV 只读净值，分析读取持仓、交易和现金明细。查询标识可更换，不参与账本主键和流水去重。凭证按授权范围引用，禁止缺配置时回退到别的账本。共享同一令牌的请求按令牌协调限流。
- 示例账本甲有两个子账户。若同一授权能导出两个账户的独立明细，每个用途各一条查询即可。账本乙单独配置自己的查询。若需分别下载，允许每个用途配置多条查询，每条绑定互不重叠的账户组。禁止把汇总行与分户行重复计算。
- 在线拉取和手动导入都先检查报表账户与授权范围，出现未知或越界账户时整批拒绝并且不归档。按子账户保存后只在本账本内汇总。缺少预期账户时提示不完整，禁止将部分结果当作全账本 NAV 入账。不能仅根据 Query ID 推断账户归属。

### 第三阶段 · 并入 Family Fund（待单独授权）

一个 Worker 负责登录、账本授权和路由，绑定两个 D1。主库 `DB` 保管基金账目、NAV、账户映射和加密凭证配置。分析库 `ANALYSIS_DB` 保管持仓、交易、现金流水、导入索引和分析设置。分析仓储只接收分析库绑定与授权账本范围，不得直接写主库。分析失败不阻断 NAV，不假设跨库事务。

实现异步 D1 适配器。每张分析业务表、读写条件、关联、外键和唯一约束均带 `ledger_id`。交易与现金去重兼顾子账户和业务 ID，报表哈希在账本内去重。按库维护版本化迁移、备份与恢复。原始 XML 默认保留本地，云端归档和凭证迁移需另行设计与授权。接入前先更新本地隐私边界，使用持久化、绑定会话和账本的限时预览机制。

验收覆盖两个账本、单账本多子账户、跨账本同一业务 ID、越权报表、重复与重叠导入、异步失败重试和切账后旧预览失效。两种适配器使用同一批虚构样本比对结果。迁移先演练、逐账本对账并验证可回退，再按[集成计划](INTEGRATION.md)接入。

## 1. 独立版目标与非目标

### 目标
构建一套完全运行在本地机器的 IBKR 美股（USD）多子账号（U1 + U2）持仓与真实摊薄成本分析系统，包含：
- **统一数据入库**：同时支持手动导入历史 Flex Query XML（解决单次 API 最多 365 天的冷启动限制）与 Flex Web Service 每日增量拉取，原始 XML 归档在本地文件系统，索引与结构化流水存入本地 SQLite 数据库。
- **底层标的合并与摊薄**：按 `underlying_conid` 合并 U1 + U2 持仓，将正股多空已实现盈亏、期权权利金与已实现盈亏、股息、预扣税统一归集到底层标的，按可配置的起始日期 `cutoff_date` 动态计算真实摊薄成本。
- **本地 Web 仪表盘**：绑定 `127.0.0.1`，提供合并持仓总览、单标的下钻日历流水、已清仓/纯期权收益视图、历史 XML 上传与一键同步，以及即时切换 `cutoff_date` 重算能力。
- **正规工程流水线**：基于 GitHub Issue、功能分支、PR 审查与 GitHub Actions 自动化检查（含隐私防泄漏门禁）分阶段交付。

### 非目标
- 不支持下单、改单或任何 IBKR 账户写操作。
- 不支持非美股或非 USD 币种的汇率折算（边界层显式校验 `USD` 并隔离异常记录）。
- 不从零自研税务级 FIFO 持仓撮合引擎（直接以 IBKR 权威账面成本为锚点，用起始日起净现金流摊薄）。
- 不提供云端部署、多用户鉴权或任何外部数据上传。

## 2. 核心架构与数据模型设计

### 2.1 技术选型（已迁移至 Node.js 全栈）
- **后端与计算引擎**：Node.js 24、TypeScript、Express 5、`node:sqlite`（`DatabaseSync`）、`BigInt` 定点数（`server/src/money.ts`，`SCALE = 8`）。
- **前端仪表盘**：React 19 + TypeScript + Vite（严格禁用 `useEffect` / `useLayoutEffect`，使用外部 store + `useSyncExternalStore`；构建为 `web/dist/` 由 Express 托管，严格监听 `127.0.0.1`）。
- **质量与自动化**：`node --test`、隐私与 `useEffect` 门禁脚本 `scripts/check-no-sensitive-data.mjs`、`tsc --noEmit`、GitHub Actions CI。
- **一键启动器**：`start-macos.command`（macOS）与 `start-windows.bat`（Windows）。

### 2.2 底层标的聚合与摊薄公式
针对同一 `underlying_conid`（合并 U1 + U2）及用户设定的 `cutoff_date`（仅统计 `event_date >= cutoff_date` 的记录）：

1. **账面持仓锚点（来自最新一次完整快照的 `OpenPositions`）**：
   - 正股合并股数 `open_qty = sum(position_qty)`（含方向，多头为正、空头为负）。
   - 正股账面总成本 `book_cost_total = sum(cost_basis_money)`。
   - 正股账面单价 `book_unit_cost = book_cost_total / abs(open_qty)`（当 `open_qty != 0`）。
   - 在手未平仓期权腿单独展示（张数、行权价、到期日、未实现盈亏），不混入正股股数。
2. **起始日起累计摊薄项（按日历事件聚合）**：
   - `stock_realized_pnl`：正股多头与空头平仓产生的 `fifoPnlRealized` 之和（已净扣平仓佣金）。
   - `option_realized_pnl`：该底层标的下所有期权（卖 Put、Covered Call、买方平仓、到期作废等）产生的 `fifoPnlRealized` 之和（已净扣佣金）。
   - `dividends`：股息与替代股息收入（正值）。
   - `withholding_tax`：股息预扣税（负值）。
   - `other_fees`：未计入 `fifoPnlRealized` 或 `costBasisMoney` 的独立费用（负值）。
3. **真实摊薄成本**：
   - `net_dilution_offset = stock_realized_pnl + option_realized_pnl + dividends + withholding_tax + other_fees`
   - `diluted_total_cost = book_cost_total - net_dilution_offset`
   - `diluted_unit_cost = diluted_total_cost / abs(open_qty)`（若收益超过本金，单价为负，表示已零成本回本）。
4. **特殊视图区分**：
   - **当前持仓主表**：`open_qty != 0` 的底层标的。
   - **已清仓 / 纯期权收益表**：`open_qty == 0` 但在 `cutoff_date` 之后产生过已实现盈亏或股息的底层标的（例如卖 Put 到期作废未接货，或正股已全部清仓）。

### 2.3 SQLite 核心表结构
- `raw_xml_imports`：`import_id`、`sha256`（唯一）、`source_type`（`manual_file` / `flex_api`）、`imported_at`、`statement_from`、`statement_to`、`file_path`、`account_ids_json`。
- `position_snapshots`：`snapshot_date`、`account_id`、`asset_category`（`STK`/`OPT`）、`conid`、`underlying_conid`、`symbol`、`underlying_symbol`、`quantity`、`cost_basis_money`、`cost_basis_price`、`mark_price`、`market_value`、`fifo_pnl_unrealized`、`currency`、`import_id`。主键按 `(snapshot_date, account_id, conid)` 幂等覆盖。
- `trades`：`trade_id`（IBKR 唯一执行/成交 ID，主键）、`account_id`、`trade_date`、`settle_date`、`asset_category`、`conid`、`underlying_conid`、`symbol`、`underlying_symbol`、`buy_sell`、`open_close`、`quantity`、`trade_price`、`proceeds`、`ib_commission`、`fifo_pnl_realized`、`notes`、`currency`、`import_id`。
- `cash_transactions`：`transaction_id`（IBKR 唯一流水 ID，主键；若缺失则由确定性业务指纹生成）、`account_id`、`report_date`、`type`（`Dividends`、`Withholding Tax`、`Other Fees` 等）、`conid`、`underlying_conid`、`symbol`、`amount`、`currency`、`description`、`import_id`。
- `app_settings`：`key`（如 `cutoff_date`）、`value`、`updated_at`。

## 3. 早期 Issue 与 PR 路线图（历史记录）

### 依赖关系总览
`PR 1 (仓库脚手架与隐私CI)` -> `PR 2 (XML解析与SQLite幂等入库)` -> `PR 3 (摊薄计算引擎与日历查询)` -> `PR 4 (FastAPI后端与Flex同步)` -> `PR 5 (本地Web仪表盘)` -> `PR 6 (真实样本对账校准与收尾)`

### Phase 1 / Issue #1 / PR 1：工程脚手架、隐私门禁与 CI 自动化
- **依赖**：`main`（初始提交）
- **涉及文件**：
  - `pyproject.toml`、`.env.example`、`README.md`
  - `scripts/check_no_sensitive_data.py`
  - `.github/workflows/ci.yml`、`.github/ISSUE_TEMPLATE/feature.md`、`.github/pull_request_template.md`
  - `tests/test_privacy_guard.py`
- **交付内容**：搭建 Python 工程配置、隐私扫描脚本、GitHub Issue/PR 模板与 GitHub Actions CI 工作流。
- **可观测结果**：本地与 CI 运行 `python3 scripts/check_no_sensitive_data.py`、`ruff check .`、`mypy`、`pytest -q` 全部退出码为 `0`；向测试临时目录写入伪造的 `<FlexQueryResponse>` 或真实格式账号 ID 时，隐私扫描脚本必须报错退出（非零退出码）。
- **人工审核门禁**：需要确认远程仓库地址、默认分支保护规则以及 Issue 模板是否符合你的习惯。

### Phase 2 / Issue #2 / PR 2：IBKR Flex XML 边界解析器与 SQLite 幂等仓储
- **依赖**：PR 1
- **涉及文件**：
  - `src/ibkr_tracker/db/schema.sql`、`src/ibkr_tracker/db/repository.py`
  - `src/ibkr_tracker/parser/flex_xml.py`、`src/ibkr_tracker/models/domain.py`
  - `tests/fixtures/sample_u1_u2.xml`、`tests/test_flex_parser.py`、`tests/test_repository_idempotency.py`
- **交付内容**：实现 `OpenPositions`、`Trades`、`CashTransactions` 的严格类型解析（`Decimal` + `USD` 校验 + `underlying_conid` 映射），并将原始 XML 归档与结构化记录幂等写入 SQLite。
- **可观测结果**：
  - 单元测试验证 U1 与 U2 同文件解析正确、`OPT` 正确绑定到 `underlying_conid`。
  - 同一份 XML 连续导入两次，以及日期有重叠的两份 XML 依次导入后，`trades` 与 `cash_transactions` 行数完全不重复，金额总计零偏差。
  - 注入非 USD 记录时被显式标记或拒绝，不静默混入 USD 账本。
- **人工审核门禁**：需要审阅最终 SQLite Schema，并在本地用你的一份真实历史 XML（仅在你本机运行，不上传）验证字段名与期权指派（Assignment）节点的实际结构。

### Phase 3 / Issue #3 / PR 3：合并持仓与真实摊薄成本计算引擎（纯函数核心）
- **依赖**：PR 2
- **涉及文件**：
  - `src/ibkr_tracker/engine/cost_basis.py`、`src/ibkr_tracker/engine/calendar_ledger.py`
  - `tests/test_cost_basis_engine.py`、`tests/test_calendar_ledger.py`
- **交付内容**：实现无副作用的纯函数计算引擎，支持合并 U1 + U2 持仓、按 `cutoff_date` 动态过滤流水并计算真实摊薄成本、区分当前持仓与已清仓/纯期权收益、输出按日历汇总的交易/股息/扣税明细。
- **可观测结果**：
  - 覆盖核心场景的自动化单测全部通过：正股多空合并、期权权利金摊薄正股、负摊薄成本（已回本）、佣金不双算、期权指派不双算、切换不同 `cutoff_date` 后摊薄值精确变化。
  - 纯函数计算对 10,000 条流水执行耗时 `< 200ms`。
- **人工审核门禁**：需要核对摊薄公式细节（尤其是期权指派/行权与空头回补场景下的口径展示）。

### Phase 4 / Issue #4 / PR 4：本地 FastAPI 后端与 IBKR Flex Web Service 增量同步
- **依赖**：PR 3
- **涉及文件**：
  - `src/ibkr_tracker/sync/flex_client.py`（两步拉取 `SendRequest` + `GetStatement`，含退避重试）
  - `src/ibkr_tracker/api/app.py`、`src/ibkr_tracker/api/routes.py`
  - `src/ibkr_tracker/cli.py`（支持 CLI 导入历史 XML 与启动本地服务）
  - `tests/test_api.py`、`tests/test_flex_client.py`
- **交付内容**：提供本地 REST API（合并持仓查询、单标的下钻流水、日历视图查询、`cutoff_date` 读取与更新、手工上传历史 XML 导入、触发 Flex API 增量拉取），服务严格绑定 `127.0.0.1`。
- **可观测结果**：
  - `TestClient` 集成测试覆盖全部接口及错误边界（无效 XML、Token 缺失、IBKR 限流重试）。
  - 验证配置错误或非回环绑定被明确拦截。
- **人工审核门禁**：确认 API 返回字段与 `.env` 配置项（`IBKR_FLEX_TOKEN`、`IBKR_FLEX_QUERY_ID`）符合预期。

### Phase 5 / Issue #5 / PR 5：本地 Web 仪表盘
- **依赖**：PR 4
- **涉及文件**：
  - `web/`（React + TypeScript + Vite 工程）
  - `.github/workflows/ci.yml`（补充前端 `typecheck`、`lint`、`build` 检查）
- **交付内容**：实现本地可视化界面，包含：
  - 顶部全局控制栏：`cutoff_date` 日期选择器（修改即时重算）、手动导入历史 XML 按钮、一键 Flex API 同步按钮、最近同步时间与子账号状态。
  - 主视图「合并持仓」：展示标的、合并股数、方向、IBKR 账面成本、累计正股盈亏、累计期权摊薄、股息净额（股息减预扣税）、真实摊薄成本、现价与盈亏。
  - 副视图「已清仓 / 纯期权收益」：展示当前股数为 0 但自 `cutoff_date` 起有盈亏/股息的标的。
  - 抽屉/详情页「按日历流水追溯」：点击任意标的，按日期倒序查看每一笔成交、期权平仓/到期、股息与预扣税明细，做到每一分摊薄都可溯源。
- **可观测结果**：前端构建零报错，本地启动后完整走通“上传脱敏 XML -> 查看合并持仓 -> 切换 `cutoff_date` -> 下钻日历明细”全链路。
- **人工审核门禁**：界面交互与信息密度审阅。

### Phase 6 / Issue #6 / PR 6：真实账单本地对账校准与运行手册
- **依赖**：PR 5
- **涉及文件**：
  - `scripts/reconcile_local.py`（本地对账脚本，仅读取 `data/ibkr.db`，不输出敏感信息到仓库）
  - `README.md`（完整本地安装、Flex Query 必需字段勾选清单、历史补导与每日同步手册）
- **交付内容**：你在本地导入真实历史 XML 与最新快照，运行对账脚本核验：合并股数与账面成本是否与 IBKR 客户端 U1+U2 之和完全一致，并修复真实 XML 中可能出现的冷门字段边界（如拆股、合股、股息冲正、期权指派备注）。
- **可观测结果**：本地对账差异为 `0.00`，所有发现的边界情况均转化为脱敏回归测试写入 `tests/`。

## 4. 启动前待确认的 2 个外部前提

1. **GitHub 仓库准备**：是否需要我直接初始化本地 Git 仓库？你是否已经在 GitHub 上建好目标私有仓库（还是等审阅完本计划后再建仓并关联 `remote`）？
2. **Flex Query 必需节点核对**：请确认你在 IBKR 后台配置的 Flex Query 已勾选以下 3 个核心节（Section），且包含 U1、U2 两个子账号：
   - `Open Positions`（需含 `conid`、`underlyingConid`、`symbol`、`assetCategory`、`position`、`costBasisMoney`、`costBasisPrice`、`markPrice`、`currency`）
   - `Trades`（需含 `tradeID`、`tradeDate`、`assetCategory`、`conid`、`underlyingConid`、`buySell`、`quantity`、`tradePrice`、`ibCommission`、`fifoPnlRealized`、`notes`、`currency`）
   - `Cash Transactions`（需含 `transactionID`、`reportDate`、`type`、`conid`、`underlyingConid`、`symbol`、`amount`、`currency`、`description`）
