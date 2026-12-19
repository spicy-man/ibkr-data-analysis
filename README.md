# IBKR 持仓与真实摊薄成本分析器

Family Fund 独立孵化的投资分析子项目。参见[集成计划](docs/INTEGRATION.md)和[开发规范](AGENTS.md)。

完全运行在本地的 IBKR 美股（USD）多子账号合并持仓与真实摊薄成本分析工具，基于 **Node.js 24 + TypeScript + Express + React（禁用 `useEffect`）** 构建。

## 核心原则

- **数据仅限本地**：所有 IBKR 凭证、原始 Flex Query XML、SQLite 数据库和分析结果均保存在本地 `data/` 与 `.env`，由 `.gitignore` 和 `scripts/check-no-sensitive-data.mjs` 双重拦截，严禁上传。
- **仅监听回环地址**：Express 服务强制绑定 `127.0.0.1`（非回环配置会被启动校验直接拒绝）。
- **精确财务计算**：使用 `server/src/money.ts` 提供的 `BigInt` 定点数（`SCALE = 8`）进行全部财务累加，严禁原生 `number` 浮点误差，佣金不双算。
- **禁用 React `useEffect`**：`web/src/` 内禁止使用 `useEffect` / `useLayoutEffect`，统一通过外部 store + `useSyncExternalStore` + 显式事件回调驱动。
- **规范流程**：详见 [AGENTS.md](AGENTS.md) 与 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)。

## 快速启动（一键启动器）

环境要求：**Node.js >= 24.0.0**。

- **macOS**：双击 `start-macos.command`（或在终端执行 `./start-macos.command`）
- **Windows**：双击 `start-windows.bat`

启动器会自动完成以下步骤：
1. 校验 Node.js >= 24
2. 首次运行时自动执行 `npm install`
3. 缺少 `web/dist/index.html` 时自动执行 `npm run build:web`
4. 首次运行时若 `data/ibkr.db` 不存在且 `data/*.xml` 存在，自动执行 `node server/src/cli.ts import data/*.xml`
5. 自动打开本地浏览器并启动 `node server/src/index.ts`

## IBKR Flex Query 配置与增量同步

### 必需勾选节点与字段（勾选需要合并的所有子账号）

- **Open Positions**：`conid`、`underlyingConid`、`symbol`、`assetCategory`、`position`、`costBasisMoney`、`costBasisPrice`、`markPrice`、`currency`
- **Trades**：`tradeID`、`tradeDate`、`assetCategory`、`conid`、`underlyingConid`、`buySell`、`quantity`、`tradePrice`、`ibCommission`、`fifoPnlRealized`、`notes`、`currency`
- **Cash Transactions**：`transactionID`、`reportDate`、`type`、`conid`、`underlyingConid`、`symbol`、`amount`、`currency`、`description`

当前独立版一个数据目录只用于一个账本，可包含该账本的多个子账户。更换 Query ID 不会切换账本。请勿混入其他账本的报表。

### 日常同步建议

1. 在本地仓库根目录复制 `.env.example` 为 `.env`，填入 `IBKR_FLEX_TOKEN`、`IBKR_FLEX_QUERY_ID`（严禁提交到 git）。
2. **时间范围建议设为最近 30 天（或年初至今 YTD）**，而非“仅昨天”。SQLite 仓储层按唯一主键做幂等去重，重叠拉取不会重复入账，还能顺手捕获股息/预扣税冲销和 T+1 费用微调。
3. **冷启动历史数据**：IBKR Flex Web Service 单次最多查询约 365 天，更早的历史记录可在 IBKR 后台手动导出 XML 后放到 `data/` 或在仪表盘「导入记录」页签直接上传；导入后原始报表保存在 `data/raw_xml/`，索引和明细保存在 `data/ibkr.db`。
4. **定期备份**：请定期将本地 `data/ibkr.db` 备份到你信任的本地磁盘或加密存储中（切勿放进 Git 仓库）。

## 摊薄成本口径与 FIFO 说明

对于同一 `underlyingConid` 及可配置的 `cutoffDate`（`YYYY-MM-DD`，仅统计 `event_date >= cutoffDate` 的流水）：

- `netDilutionOffset = stockRealizedPnl + optionRealizedPnl + dividends + withholdingTax + stockOtherFees`
- `dilutedTotalCost = bookCostTotal - netDilutionOffset`
- `dilutedUnitCost = dilutedTotalCost / abs(openQty)`（若累计净收益超过本金，单价为负，代表已回本）
- **账户级资金隔离**：`Deposits/Withdrawals`、`Broker Interest Received/Paid` 以及无 `underlyingConid` 的 `Other Fees` 不会摊薄到个股。
- **日内交易 FIFO 跳变自动抵消**：高频做 T 时，IBKR 按 FIFO 规则平掉老仓位会让客户端显示的 `bookUnitCost` 突然跳变；但同一份差额会同步进入 `stockRealizedPnl`。在 `bookCostTotal - stockRealizedPnl` 公式下，两者相减后**摊薄总成本与摊薄均价不会因为 FIFO 配对顺序而失真**。

## 常用 CLI 与本地验证命令

```bash
# 手动批量导入本地历史 XML
node server/src/cli.ts import data/*.xml

# 打印当前数据库聚合摘要（可指定 cutoffDate）
node server/src/cli.ts summary
node server/src/cli.ts summary 2025-07-01

# 隐私防泄漏与 React useEffect 禁令扫描
npm run check:guard

# 后端核心单元测试
npm run test:server

# 前后端 TypeScript 类型检查
npm run typecheck

# 构建前端静态资源
npm run build:web
```

## License

[MIT](LICENSE)
