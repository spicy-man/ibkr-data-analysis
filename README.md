# IBKR 持仓与真实摊薄成本分析器

这是一个本地运行的 IBKR 美股多账户持仓与真实摊薄成本分析工具，使用 Node.js 24、TypeScript、Express、SQLite 和 React 构建。它同时包含 Cloudflare D1 仓储适配器和 Worker 路由处理器，已完成与 Family Fund 的单 Worker 双 D1 集成。本仓库保留当前开源里程碑版本，后续功能在主项目中继续开发。

相关文档见 [集成说明](docs/INTEGRATION.md)、[架构与开发记录](docs/DEVELOPMENT_PLAN.md)、[UI 设计规范](docs/DESIGN_SYSTEM.md)、[开源项目对比](docs/OPEN_SOURCE_REVIEW.md) 和 [工程规范](AGENTS.md)。

## 功能范围

- 合并多个 IBKR 子账户的 USD 股票与期权持仓，按 `conid` 和 `underlyingConid` 归集，不按代码合并。
- 从 IBKR 账面成本扣除起算日以来的正股已实现盈亏、期权已实现盈亏、股息、预扣税和可归属个股的其他费用，计算真实摊薄成本。
- 同步各子账户净清算 NAV，计算合并持仓占净清算比例。
- 提供单标的仓位推演、跨标的组合调仓计划、IBKR Tiered 阶梯佣金估算，以及调仓计划图 SVG 和 PNG 导出。
- 提供按日历汇总的交易与现金流水视图，以及单标的下钻明细。
- 支持手动导入历史 Flex Query XML 和 IBKR Flex Web Service 在线增量拉取。导入前展示新增、变更与持仓差异预览，确认后再写入。
- 提供 Cloudflare D1 异步仓储与本地 SQLite 导出脚本，用于单 Worker 双 D1 云端部署。

## 运行边界与精度约定

- 本地服务固定绑定 `127.0.0.1`，启动校验会拒绝非回环地址配置。
- 本地凭证、原始 XML、SQLite 数据库和导出文件全部保存在 `.env` 与 `data/`，由 `.gitignore` 和 `scripts/check-no-sensitive-data.mjs` 拦截，不进入 Git。
- 金额、数量和盈亏全部使用 `server/src/money.ts` 的 BigInt 定点数运算，保留 8 位小数，不产生二进制浮点误差。
- 核算引擎只处理 USD 的 `STK` 和 `OPT` 记录，其他币种或资产类型会被隔离并输出告警。
- `web/src/` 禁用 `useEffect` 和 `useLayoutEffect`，页面状态通过外部 store、`useSyncExternalStore` 和显式事件回调更新。

## 快速启动

本机需要安装 Node.js 24 或更高版本。

- macOS 用户双击 `start-macos.command`，或在终端运行 `./start-macos.command`。
- Windows 用户双击 `start-windows.bat`。

启动脚本按顺序执行五步操作：

1. 检查 Node.js 版本不低于 24。
2. 首次运行或缺少 `saxes` 依赖时执行 `npm install`。
3. 执行 `npm run build:web` 构建前端页面。
4. 独立模式首次运行且数据库不存在时，自动导入 `data/` 目录下的 XML 文件。
5. 启动 `node server/src/index.ts` 并打开本地浏览器。

## 多账本与子账户映射

默认使用独立库 `data/ibkr.db` 和归档目录 `data/raw_xml/`。如需隔离多套账本，在数据目录创建 `data/ledgers.json` 后重启服务，打开网页即可切换账本。下面示例中的账户号为占位符，使用时替换为实际报表账户号：

```json
[
  { "ledgerId": "family", "name": "家庭账本", "accountIds": ["ACCOUNT1"] },
  { "ledgerId": "personal", "name": "个人账本", "accountIds": ["ACCOUNT2"] }
]
```

每个账本可在 `accountIds` 中配置多个子账户，同一子账户只能归属一个账本。多账户 Flex 报表需要选择按账户分列模式。导入或同步时若出现未授权账户，程序会拒绝整份报表且不归档；若缺少预期账户，预览会提示数据不完整。

- `ledgerId` 为稳定主键，显示名称可随时修改。账本首次打开后会锁定账户集合，修改归属需要单独迁移。已有具名账本目录但缺少配置文件时，服务会拒绝启动。
- 具名账本的数据、XML 归档和凭证文件分别存放在 `data/ledgers/` 下的独立目录中。切换账本会清空当前预览。旧独立库、历史 XML 和根目录 `.env` 不会自动迁入。
- 命令行通过环境变量指定账本，例如 `IBKR_LEDGER_ID=family node server/src/cli.ts summary` 或 `IBKR_LEDGER_ID=family node server/src/cli.ts import report.xml`。

## IBKR Flex Query 配置与同步

### 按用途保存凭证

每个账本可分别保存持仓分析凭证和净清算 NAV 凭证，两组查询可覆盖相同子账户并共用同一个 Token。保存后输入框自动清空，界面只显示是否已配置。

- 持仓分析使用 `IBKR_FLEX_TOKEN` 和 `IBKR_FLEX_QUERY_ID`，点击同步按钮后先拉取并预览，确认后再入库。
- 净清算 NAV 使用 `IBKR_NAV_FLEX_TOKEN` 和 `IBKR_NAV_FLEX_QUERY_ID`，用于更新各子账户最新净清算余额。

独立模式将凭证保存在项目根目录 `.env`，具名账本保存在各自的凭证文件中。仅配置 NAV 凭证时，持仓同步按钮处于禁用状态。

### 持仓分析必需字段

在 IBKR 后台配置 Activity Flex Query 时，勾选需要合并的全部子账户以及以下区段和字段：

- `Open Positions`：`conid`、`underlyingConid`、`symbol`、`assetCategory`、`position`、`costBasisMoney`、`costBasisPrice`、`markPrice`、`currency`、`percentOfNAV`。
- `Trades`：`tradeID`、`tradeDate`、`assetCategory`、`conid`、`underlyingConid`、`buySell`、`quantity`、`tradePrice`、`ibCommission`、`fifoPnlRealized`、`notes`、`currency`。
- `Cash Transactions`：`transactionID`、`reportDate`、`type`、`conid`、`underlyingConid`、`symbol`、`amount`、`currency`、`description`。
- `Equity Summary in Base`：净清算 NAV 查询需勾选 `reportDate`、`accountId`、`currency`、`total`。

### 日常同步建议

1. 复制 `.env.example` 为 `.env` 并填写 `IBKR_FLEX_TOKEN` 和 `IBKR_FLEX_QUERY_ID`，或在网页端「Flex 凭证与设置」中保存。
2. 将 Flex Query 时间范围设为最近 30 天或年初至今，不要只拉取昨天。仓储层按业务主键幂等去重，重叠导入不会重复记账，同时可以捕获股息冲销和次日费用调整。
3. IBKR Flex Web Service 单次最多查询约 365 天。更早的历史记录可在 IBKR 后台手动导出 XML，再通过页头「导入历史 XML」按钮上传，或放入 `data/` 后使用 CLI 导入。
4. 定期备份本地 `data/ibkr.db` 到可信磁盘或加密介质，不要放入 Git 仓库。

## 摊薄成本计算口径

针对同一 `underlyingConid` 和可配置的起算日 `cutoffDate`，仅统计 `event_date >= cutoffDate` 的记录：

- `netDilutionOffset = stockRealizedPnl + optionRealizedPnl + dividends + withholdingTax + stockOtherFees`
- `dilutedTotalCost = bookCostTotal - netDilutionOffset`
- `dilutedUnitCost = dilutedTotalCost / abs(openQty)`，累计净收益超过账面本金时单价为负，表示已回本。

`fifoPnlRealized` 和 `costBasisMoney` 已包含对应交易佣金，公式不重复扣费。出入金、账户级利息和缺少 `underlyingConid` 的费用单独统计，不摊入个股成本。

高频做 T 时，IBKR 按 FIFO 规则平掉较早批次会导致账面单价跳变，但同一笔差额会同步进入 `stockRealizedPnl`。在 `bookCostTotal - stockRealizedPnl` 公式下，两者相抵，摊薄总成本和摊薄单价不受 FIFO 配对顺序影响。

## Cloudflare D1 适配与本地迁移

项目包含用于 Cloudflare Workers 的独立模块，不依赖本地文件系统和 Express：

- 多账本 D1 建表脚本位于 [server/src/db/d1Schema.sql](server/src/db/d1Schema.sql)。
- 异步 D1 仓储适配器位于 [server/src/db/d1Repository.ts](server/src/db/d1Repository.ts)。
- Worker API 路由与 AES-GCM 加密凭据处理位于 [server/src/cloudflare/workerHandler.ts](server/src/cloudflare/workerHandler.ts)。
- 前端通过 `VITE_BASE_PATH=/ibkr/ npm run build:web` 生成子路径静态产物。
- 使用 `node scripts/export-d1-sql.mjs data/ibkr.db data/d1-migration.sql default` 可从本地数据库安全导出 D1 迁移 SQL，脚本会先复制临时副本并剥离本地文件路径与冷却键。

## 常用命令

```bash
# 批量导入本地历史 XML
node server/src/cli.ts import data/*.xml

# 输出持仓与摊薄摘要，可附加起算日
node server/src/cli.ts summary
node server/src/cli.ts summary 2025-07-01

# 隐私防泄漏与 React useEffect 检查
npm run check:guard

# 运行全部测试
npm test

# TypeScript 类型检查
npm run typecheck

# 构建前端静态资源
npm run build:web
```

## 许可证

本项目采用 [MIT](LICENSE) 许可证。
