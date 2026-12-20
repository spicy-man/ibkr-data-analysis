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
2. 首次运行或缺少 saxes 时执行 `npm install`
3. 启动前执行 `npm run build:web`
4. 仅独立模式首次运行且数据库不存在时，自动导入数据目录下的 XML
5. 自动打开本地浏览器并启动 `node server/src/index.ts`

## 多账本与子账户映射

默认沿用独立库。要启用多账本，在本机数据目录创建 `ledgers.json`（默认路径为 `data/ledgers.json`），重启服务后在网页选择账本。以下用占位符示意，使用时将 ACCOUNT1 和 ACCOUNT2 替换为报表上的账户号。

```json
[
  { "ledgerId": "family", "name": "家庭账本", "accountIds": ["ACCOUNT1"] },
  { "ledgerId": "personal", "name": "个人账本", "accountIds": ["ACCOUNT2"] }
]
```

同一账本可在 `accountIds` 中填写多个报表账户号。每个账户只归属一个账本。不同用途的 Query 可以覆盖同一账户。多账户报表请选择按账户分列（Account-by-Account Bundle）。任何越界账户都会导致整份报表被拒绝，缺少预期账户时预览会提示数据不完整。

- `ledgerId` 是稳定标识，可修改显示名称。首次打开后锁定账户集合，变更归属需单独迁移。请保留配置文件，已有具名目录却缺少配置时服务会拒绝启动。
- 每个账本在 `ledgers/` 下有独立的 SQLite、XML 归档和凭证文件。首次切到账本后在页面按用途配置查询。切换会清空当前页面的预览。旧独立库、历史 XML 和根目录凭证不会自动迁入。
- 本机操作者可访问所有配置的账本。页面会话用于隔离操作，尚未接入 Family Fund 用户权限。
- 命令行需显式指定账本，例如 `IBKR_LEDGER_ID=family node server/src/cli.ts summary`。导入示例为 `IBKR_LEDGER_ID=family node server/src/cli.ts import report.xml`。多文件导入在写入前先核对整批账户。

## IBKR Flex Query 配置与增量同步

### 按用途保存查询

每个账本可以分别保存一组持仓分析凭证和一组净值（NAV）凭证。两种查询可覆盖相同的子账户，也可填写同一个 Token。保存后输入框清空，页面仅显示是否已配置。更新其中一组时，另一组保持原值。

- **持仓分析**使用原有的 `IBKR_FLEX_TOKEN` 和 `IBKR_FLEX_QUERY_ID`。点击「同步持仓分析」才会拉取报表并预览。
- **净值 NAV** 使用 `IBKR_NAV_FLEX_TOKEN` 和 `IBKR_NAV_FLEX_QUERY_ID`。当前只在本地保存配置。Family Fund 仍负责净值同步，两边没有自动传递凭证。

具名账本只读取自己的凭证文件。独立模式继续使用项目根目录的 `.env`。仅配置 NAV 时，持仓同步按钮不可用。

### 持仓分析必需勾选节点与字段（勾选需要合并的所有子账号）

- **Open Positions**：`conid`、`underlyingConid`、`symbol`、`assetCategory`、`position`、`costBasisMoney`、`costBasisPrice`、`markPrice`、`currency`
- **Trades**：`tradeID`、`tradeDate`、`assetCategory`、`conid`、`underlyingConid`、`buySell`、`quantity`、`tradePrice`、`ibCommission`、`fifoPnlRealized`、`notes`、`currency`
- **Cash Transactions**：`transactionID`、`reportDate`、`type`、`conid`、`underlyingConid`、`symbol`、`amount`、`currency`、`description`

更换 Query ID 不会切换账本。未启用多账本时，请勿在同一数据目录混入不同账本的报表。

### 独立模式日常同步建议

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

## 本地逐户对账

在首页设置起始计算日，再点「读取归档核对」。每户需有起点前一日的完整持仓快照（空仓也需明确空区段），以及起点至最新快照的交易与现金区段。未设置起点时使用各户最早有效流水区段起日。核对仅在本地运行，按 SHA-256 校验归档，按导入顺序和保留或覆盖选择重建来源，独立汇总后与数据库明细和分户计算值比较。来源与系统共用 Flex 字段解析，仍需单独做真实月度对账。

先看差异与缺失，可按账户、合约、流水编号、字段或 #导入编号筛选，金额保留八位定点精度。收录与去重检查覆盖归档历史，收益按当前起点计算。期权交割缺腿、成本分配不清、未解释的数量跳变和缺失证据均阻止确认。请逐项核实[公司行动](docs/CORPORATE_ACTIONS.md)，补报或更正后重新核对。确认时服务端重算，仅在本地账本保存结果指纹。更正、撤销、变更起点后须重新确认。再次点击读取可查看当前版本的结论，核算与推演口径不变。

## 导入更正与重建核对

- 各子账户单独选择最新有效持仓日。明确为空且有日期的持仓区段可以清仓。区段缺失、仅含被过滤的资产或关键字段无效时，保留上次有效快照和日期。预览会列出区段状态及隔离原因。
- 同日持仓更正和同号流水冲突须选择保留或覆盖。选择覆盖会替换该子账户当日整组持仓，包括移除新版本未列出的合约。CLI 使用 `import --keep` 或 `import --overwrite`，选项作用于该次命令的所有文件。多文件先校验整批账户，再逐文件确认写入。后续文件遇到未选择策略的冲突时，已完成的文件仍保留。
- 缺少关键字段的记录不进入核算。能定位到合约时仅暂停受影响标的的摊薄和推演，无法定位时阻断相关账户和合并结果。损坏区段请撤销问题报表并导入完整版本。撤销会按原顺序重放全部保留归档，任一必要归档损坏都会回滚。
- 交易和现金区段分别检查起算日到分户快照日的覆盖。明确为空的区段可以证明覆盖，缺期请补报。未设起点时按各户可证期间展示，起点不同请补报或指定共同起点。快照后流水单列为未计入。异日持仓只显示分户结果，有完整共同日证据时另列历史重算。
- 展开分户可查区段来源、持仓方向和金额。跨户多空保留毛仓和净仓，混合方向、空头、清仓和纯期权没有统一买入目标。只有可核算的正股多头开放推演。可核算仍需独立对账，阶段 2 不会自动标记已核对。切账、变更起点、更正或撤销后须按当前版本重新推演。
- 旧库缺少区段或快照索引时，打开首页会从本地归档自动重建并校验临时只读副本，无需重新下载。持仓、日历及个股流水均取自同一次重建，读取后清理副本。点击「重新读取」可刷新。副本起算日只在当前页面生效，浏览器重新加载后恢复原库设置。原库不切换，暂停导入、撤销、推演和核对确认。分户异日不合并，覆盖不足时保留有依据的账面数据。缺档、校验失败、分户越界或版本不明时请先核查本地归档与导入记录。运行 `node server/src/cli.ts rebuild-copy` 可在所选账本目录生成独立的 `review-*` 核对副本，包含本地数据库和原始归档。具名账本仍需指定 `IBKR_LEDGER_ID`。请保护副本与原库，按户核对日期、合约、流水和金额。该命令不会切换工作库或自动迁移数据。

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
