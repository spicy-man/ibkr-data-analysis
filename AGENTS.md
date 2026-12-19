# AGENTS.md

本文件定义「IBKR 持仓分析器」仓库的强制工程规范、隐私红线与标准开发流程。所有人类开发者与 AI 代理在本仓库执行任何操作前必须遵守。

## 1. 隐私与本地数据红线（最高优先级，零容忍）

1. **严禁上传任何真实账单与凭证**：IBKR Flex Token、Query ID、真实子账号编号（如 `U1`/`U2` 真实账号）、原始 XML 报文、SQLite 数据库文件、导出 CSV/Excel 报表及包含真实持仓的日志文件，一律只允许在本地机器存储与分析，严禁提交到 Git、推送到远程仓库、写入 Issue/PR 描述或发送至任何第三方服务。
2. **结构化拦截**：所有真实数据必须存放在 `.gitignore` 覆盖的本地路径（`data/`、`.env`、`*.xml`、`*.db`、`*.sqlite*`）。每次提交与 CI 必须运行 `node scripts/check-no-sensitive-data.mjs`（检查真实 IBKR 账号模式、XML 报文头、Token 与数据库二进制文件），未通过禁止合并。
3. **测试数据脱敏**：单元测试与集成测试仅允许使用 `server/test/fixtures/` 下完全虚构的脱敏 XML（账号固定使用 `U0000001`、`U0000002`，金额与日期为构造值）。
4. **网络边界白名单**：除用户主动触发的 IBKR Flex Web Service 只读拉取（`gdcdyn.interactivebrokers.com`）外，后端与前端不得发起任何外部网络请求，不得接入埋点或云同步。
5. **本地回环绑定**：本地 Express Web 服务必须严格绑定 `127.0.0.1`，禁止默认监听 `0.0.0.0`。

## 2. 技术栈与前端红线

1. **统一全栈 TypeScript（Node.js 24 + Express + React）**：
   - 运行时：Node.js 24+（内置 `node:sqlite`、`node:crypto`、`node:test`、原生 TypeScript 运行）。
   - 后端：`Express`（严格绑定 `127.0.0.1`），数据持久层使用 `node:sqlite`（`DatabaseSync`）。
   - 前端：`React` + `TypeScript` + `Vite`。
   - 共享契约：`shared/src/types.ts` 作为前后端唯一类型来源。
2. **严禁使用 React `useEffect`（结构化强制拦截）**：
   - `web/src/` 下禁止任何 `useEffect` 或 `useLayoutEffect` 的导入与调用。
   - 数据加载与副作用必须通过显式事件处理器、应用入口启动预取或状态查询库/外部存储订阅完成；派生状态直接在渲染阶段计算，不使用 Effect 同步状态。
   - `scripts/check-no-sensitive-data.mjs` 会同时静态扫描 `web/src/`，一旦出现 `useEffect` / `useLayoutEffect` 直接报错退出（非零退出码）。

## 3. 核心领域不变量

1. **金额精度**：所有价格、股数、佣金、盈亏、股息、预扣税的计算必须使用 `server/src/money.ts` 提供的 `BigInt` 定点数（scale=8），数据库落盘以精确字符串存储，禁止使用 JS 原生 `number` 浮点数做财务累加。
2. **底层标的聚合**：合并 U1 与 U2 时按 `underlyingConid` 聚合（正股 `STK` 取 `conid`，期权 `OPT` 取 `underlyingConid`），禁止仅按股票代码字符串合并。
3. **双轨成本口径**：
   - **IBKR 账面成本**：直接汇总各子账号最新快照的 `OpenPositions`，确保与 IBKR 客户端逐项对平，不自研税务级 FIFO 撮合引擎。
   - **真实摊薄成本**：基于 `cutoffDate`（含当日）之后的累计净现金流（正股已实现净盈亏 + 期权已实现净盈亏 + 股息/替代股息 + 预扣税 + 个股级其他费用）动态扣减账面总成本。
4. **防重复计费与账户级流水隔离**：
   - IBKR 的 `fifoPnlRealized` 已扣除平仓佣金，开仓佣金已计入 `costBasisMoney`，摊薄公式不得再次扣除已计入的交易佣金。
   - `Deposits/Withdrawals`、`Broker Interest Received/Paid` 以及无 `underlyingConid` 的 `Other Fees` 属于账户级现金流，严禁混入个股摊薄成本。
5. **导入幂等性**：同一份 XML 或日期区间重叠的多份 XML 重复导入必须完全幂等（原始文件按 SHA-256 归档，业务流水按 IBKR 唯一 ID 去重），重复执行不得导致盈亏或股息翻倍。
6. **币种边界校验**：当前版本仅支持美股市场 USD 标的。解析层在系统边界显式校验 `currency === "USD"`，遇到非 USD 或非 `STK`/`OPT` 记录必须显式记录隔离告警，禁止静默混算。

## 4. 正规 Git 与自动化开发流程

1. **Issue 驱动**：任何功能、缺陷修复或架构重构必须先创建对应 GitHub Issue，明确目标、范围、验收标准与验证命令。
2. **分支规范**：禁止直接向 `main` 推送代码。所有改动从最新 `main` 拉出独立分支：
   - 功能：`feat/issue-<编号>-<简短英文描述>`
   - 修复：`fix/issue-<编号>-<简短英文描述>`
   - 工程/文档：`chore/issue-<编号>-<简短英文描述>`
3. **提交与 PR 规范**：遵循 Conventional Commits（`feat:`、`fix:`、`test:`、`docs:`、`chore:`）。PR 描述必须包含 `Closes #<编号>`、变更动机、影响范围与本地验证输出。合并方式统一采用 Squash and Merge。
4. **自动化质量门禁（CI 必过项）**：
   - 隐私与 `useEffect` 禁令扫描：`node scripts/check-no-sensitive-data.mjs`
   - 核心单测：`node --test server/test/*.test.ts`
   - 类型检查与构建（安装 npm 依赖后启用）：`npm run typecheck`、`npm run build`
5. **行为验证优先**：每个 PR 必须附带覆盖核心不变量（合并计算、幂等导入、起始日重算、边界拦截、禁 `useEffect`）的自动化测试。

## 5. 目录结构约定

- `docs/`：架构文档与分阶段开发计划（不含任何真实账单数据）
- `scripts/`：隐私与 `useEffect` 禁令扫描脚本
- `shared/src/`：前后端共享 TypeScript 领域类型
- `server/src/`：Node.js 24 后端核心（`money.ts` 定点数、`parser/` XML 边界解析、`db/` `node:sqlite` 幂等仓储、`engine/` 摊薄引擎与日历汇总、Phase 4 `api/` Express 路由与 Flex 同步）
- `server/test/`：`node:test` 测试与脱敏 XML 样本（`server/test/fixtures/`）
- `web/`：本地 React + TypeScript + Vite 仪表盘（Phase 5，严禁 `useEffect`）
- `data/`：本地运行时数据目录（已写入 `.gitignore`，存放原始 XML 归档与 `ibkr.db`）
