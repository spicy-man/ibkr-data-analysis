# IBKR 开源项目对比与复用评估（历史调研记录）

本次调研基线为本仓库提交 [0faccbb](https://github.com/spicy-man/ibkr-data-analysis/commit/0faccbb459f65c3c95484725181e1f69e85b5903)，下方外部源码链接固定到当时查看的提交。最终项目决定保留自研 TypeScript 核算引擎，并已完成单 Worker 双 D1 云端集成；本文保留为设计对比记录。

## 三个项目各自能解决什么

| 项目与源码 | 核算方法 | 可借鉴部分 |
| --- | --- | --- |
| [IBKR-Ledger](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/utils/calculator.ts#L269-L314) | 从 CSV 按底层代码重建移动加权成本，期权净现金流扣除未平仓部分，再计入股票已实现盈亏和税后股息。 | 展开期权腿与未结权利金，分层展示成本，统计资金占用天数。 |
| [ibkr-dashboard](https://github.com/JeffPu/ibkr-dashboard/blob/8801e292fdbedc370ed3efcaa39e69325246e07d/backend/app/api/routes/positions.py#L395-L444) | 持仓页按交易代码汇总 FIFO 已实现盈亏并从账面成本扣除。该路径未将期权、股息和税费统一摊薄，交易查询上限为 10,000 条。 | 成本口径切换和持仓详情展示。 |
| [ibkr-flex-ledger](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/app/ledger/fifo_engine.py#L171-L345) | 用 Decimal 逐批匹配 FIFO，维护剩余成本、部分平仓、费用分配和拆股调整。已读路径中未找到与本项目一致的摊薄单价公式。 | [券商与本地核算差异检查](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/app/analytics/reconciliation.py#L30-L87)、缺数标记和 [拆股精度测试](https://github.com/stepanov1975/ibkr-flex-ledger/blob/4cf17641c0865dc0bd92af7561fa5f3c14a9063b/tests/test_fifo_split_precision.py)。 |

## 摊薄成本对照实验

本项目按 `underlyingConid` 归集，取各子账户最新股票账面成本，扣除起算日以来的股票和期权已实现盈亏、股息及替代股息、预扣税、可归属个股的其他费用。各项带符号相加，佣金不重复扣除，实现见 [costBasis.ts](../server/src/engine/costBasis.ts)。

对照时直接调用 IBKR-Ledger 的 `calcCostBasis` 与本项目的 `computePortfolioCostBasis`。前者输入虚构交易，后者输入对应的模拟券商持仓与 FIFO 已实现盈亏，未运行两个项目的完整导入流程。

| 累计操作（美元，忽略佣金） | IBKR-Ledger 每股 | 本项目每股 |
| --- | ---: | ---: |
| 分别以 100 和 120 各买 100 股，再以 130 卖 100 股 | 90.00 | 90.00 |
| 卖出两张同一合约共收 400，花 50 平掉一张，另一张未到期 | 88.50 | 88.50 |
| 股息 100，预扣税 -15 | 87.65 | 87.65 |
| 再计入可归属个股的其他费用 -5 | 87.65 | 87.70 |

第一步的移动加权剩余成本为 11,000，已实现盈利为 2,000；FIFO 对应为 12,000 和 3,000，两者相减均为 9,000。最后一步每股相差 0.05，来自可归属个股的其他费用。该结果仅覆盖这组多头交易，不代表历史不全、不同起算日、行权指派或空头场景。

IBKR-Ledger 按 [期权代码和数据中最新日期推断到期](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/utils/calculator.ts#L50-L73)，[持仓计算按账户筛选完整历史](https://github.com/lovelyterry/IBKR-Ledger/blob/7915452a3d9a0c58e1a37167139e48185be45805/src/composables/useLedger.ts#L62-L68)。这种方式可以借鉴展示结构，但不适合替换券商原始已实现盈亏。

## 待继续核实的边界项

1. 全部清仓后仍可能显示旧仓快照。在内存 SQLite 导入 `sample_u1_overlap.xml` 后再导入次日空持仓区段，[getLatestPositions](../server/src/db/repository.ts#L792) 仍返回前一日持仓。后续需要区分报表显式空仓与报表未请求持仓。
2. [flexXml.ts](../server/src/parser/flexXml.ts) 为 `costBasisMoney` 和 `fifoPnlRealized` 提供零默认值。后续可区分字段缺失、合法零值和不适用状态，避免输出误导性单价。
3. 空头及多空分户对冲场景下，需要明确带符号成本除以绝对股数的展示口径，区分持仓成本与回补保本价。
