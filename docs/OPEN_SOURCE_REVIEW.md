# IBKR 开源项目对比与复用评估

调研基线为本仓库 [0faccbb](https://github.com/spicy-man/ibkr-data-analysis/commit/0faccbb459f65c3c95484725181e1f69e85b5903)。下方外部源码链接固定到当时查看的版本。

**尚未决定是否更换分析后端。** 建议先验证第三个项目能否省掉对账、公司行动和历史重建的维护工作，再决定是否继续自研这些功能。现有摊薄成本算法、买入推演和账本隔离是比较基准。未部署外部项目，未用真实账单对账。

## 下次从这里继续

重点评估 [stepanov1975/ibkr-flex-ledger](https://github.com/stepanov1975/ibkr-flex-ledger/tree/4cf17641c0865dc0bd92af7561fa5f3c14a9063b)。候选方案包括保留本项目并借鉴算法、维护一个上游分支、直接将它作为 Family Fund 的独立分析后端。

- [ ] 核对许可证、依赖许可和修改、分发义务，再决定可否复用代码。
- [ ] 画出 Flex 报表到原始记录、交易批次、持仓快照、对账差异和 API 的数据流。列出必选区段、字段、历史长度与缺失数据的处理方式。
- [ ] 仅用虚构样本验证部分平仓、期权到期与指派、拆股和零股兑现。检查权利金是否已进入股票成本，避免重复抵扣。关联[公司行动调研 #21](https://github.com/spicy-man/ibkr-data-analysis/issues/21)。
- [ ] 验证多账本隔离、分户汇总、重复与重叠导入、撤销、全清仓，以及自定义起算日。对照下方算例，记录逐项差额与原因。
- [ ] 对比 Python、FastAPI、PostgreSQL 独立服务与本项目 TypeScript、SQLite 及计划中的 Worker、D1。估算部署、备份、升级、上游合并和维护成本。
- [ ] 按[集成边界](INTEGRATION.md)检查能否只读提供分析结果、隔离账本与凭证、分析失败时不影响 NAV。列出能直接复用、需适配、仍要自研的部分，再选方案。

## 三个项目各自能解决什么

| 项目与源码 | 核算方法 | 值得借鉴的部分 |
|---|---|---|
| [IBKR-Ledger](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/utils/calculator.ts#L269-L314) | 从 CSV 按底层代码重建移动加权成本。期权净现金流扣除未平仓部分，再计入股票已实现盈亏和税后股息。 | 展开期权腿与未结权利金，分层展示成本，统计资金占用天数。 |
| [ibkr-dashboard](https://github.com/JeffPu/ibkr-dashboard/blob/8801e292fdbedc370ed3efcaa39e69325246e07d/backend/app/api/routes/positions.py#L395-L444) | 持仓页按交易代码汇总 FIFO 已实现盈亏，从账面成本扣除。该路径未见关联期权、股息和税费统一摊薄，交易查询上限为一万条。 | 成本口径切换和持仓详情。页面标注的移动加权价直接取已有均价或成本除以数量。 |
| [ibkr-flex-ledger](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/app/ledger/fifo_engine.py#L171-L345) | 用 Decimal 逐批匹配 FIFO，维护剩余成本、部分平仓、费用分配和拆股调整。已读路径中未找到与本项目完全一致的摊薄单价。 | 优先研究[券商与本地核算差异](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/app/analytics/reconciliation.py#L30-L87)、缺数标记和[拆股精度测试](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/tests/test_fifo_split_precision.py)。 |

## 摊薄成本对照实验

本项目按合约标识归集，取各子账户最新股票账面成本，扣除起算日以来的股票和期权已实现盈亏、股息及替代股息、预扣税、可归属个股的其他费用。各项带符号相加，佣金不重复扣除。见[本地核算引擎](../server/src/engine/costBasis.ts)。

对照时直接调用第一个项目的 `calcCostBasis` 和本项目的 `computePortfolioCostBasis`。前者输入虚构交易，后者输入相应的模拟券商持仓与 FIFO 已实现盈亏。未跑两个项目的完整导入流程。

| 累计操作，金额为美元，忽略佣金 | IBKR-Ledger 每股 | 本项目每股 |
|---|---:|---:|
| 分别以 100 和 120 各买 100 股，再以 130 卖 100 股 | 90.00 | 90.00 |
| 卖出两张同一合约共收 400，花 50 平掉一张，另一张未到期 | 88.50 | 88.50 |
| 股息 100，预扣税 −15 | 87.65 | 87.65 |
| 再计入可归属个股的其他费用 −5 | 87.65 | 87.70 |

第一步的移动加权剩余成本为 11,000，已实现盈利 2,000。FIFO 对应为 12,000 和 3,000。两者相减均为 9,000。最后相差每股 0.05，来自个股费用。该结果仅覆盖这组多头交易，不能推及历史不全、不同起算日、行权指派或空头。

第一个项目按[期权代码和数据中最新日期推断到期](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/utils/calculator.ts#L50-L73)，[持仓计算按账户筛选完整历史](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/composables/useLedger.ts#L62-L68)。选择全部账户时需留意跨账户配对。可借鉴展示，但不宜直接用日期推断替换券商已实现盈亏。

## 本项目待核实和修复

1. **已复现，全部清仓后仍显示旧仓。** 在内存 SQLite 导入虚构样本 `sample_u1_overlap.xml`，再导入次日明确包含空持仓区段的版本。[最新持仓查询](../server/src/db/repository.ts#L635)仍返回前一天的 100 股。应区分“明确空仓”和“报表未请求持仓”，并验证撤销后恢复旧快照。
2. **源码确认，关键金额缺失时可能按零计算。** [解析器](../server/src/parser/flexXml.ts)为 `costBasisMoney` 和 `fifoPnlRealized` 提供零默认值。需区分字段缺失、合法零和不适用，避免给出误导性单价。
3. **待验证，空头成本符号。** 用虚构空头及多空分户对冲案例核对带符号成本除以绝对股数的含义，明确页面显示的是成本还是回补保本价。

若保留现有引擎，优先检查快照日期、报表缺口、持仓数量变化和无法归属的现金流。随后再考虑每股成本贡献、未平仓期权展开和资金占用天数。暂缓自建完整 FIFO、行情和选股模块。
