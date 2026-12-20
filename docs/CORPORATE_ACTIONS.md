# 公司行动调研与本地复核（#21 → #62）

结论为实现预览、归档取证和人工复核，暂不改摊薄公式。依据 [IBKR Flex 字段表](https://ibkrguides.com/reportingreference/reportguide/corporate%20actionsfq.htm) 和[成交代码](https://www.ibkrguides.com/reportingreference/reportguide/codes_default.htm)，用[虚构样本](../server/test/fixtures/reconciliation.ts)验证。未接触真实账单。

| type | 复核重点 |
|---|---|
| FS / RS | 拆股 / 合股。核对同合约数量增减、比例和总成本守恒 |
| TC / TO / IC | 并购 / 自愿转换 / 证券变更。逐腿找出旧股、新股及现金对价，不能按代码串接 |
| SO / SD | 分拆 / 股票股息。需发行方成本分配证据，保留母子合约 |
| DW | 无价值退市。确认注销及已实现损失，不能把消失的持仓当作零成本 |
| CA、其他或调整期权 | 核查现金结算、零股、交割物及乘数，证据不足待核 |

按分户和 transactionID 识别明细，保留 reportDate、conid、type、quantity（带符号变动）、amount、proceeds、realizedPnl 或 fifoPnlRealized、actionDescription 或 description。官方字段表没有承诺直接给出新合约、换股比例、分摊成本。虚构的 newConid、ratio（新:旧）、oldCost、newCost 为可选补充证据，不从自由文本推断。缺少材料时对照相邻快照及公司通知。仅 USD STK 进入股数复核，期权仍须 underlyingConid，非支持资产、外币与调整合约隔离提示。

预览列出明细，确认后沿用 SHA-256 归档与导入版本，核对时按分户和业务 ID 重放去重，冲突待核，撤销随归档索引生效。暂不另建入账表。现金并购及零股收益有可能只出现在行动区段。proceeds 是对价，不能直接作收益。先核实成本、已实现、成交和现金区段有无重复。例中旧股成本 10000，新股 33 股成本 9900，零股成本 100，兑付 120，旧股收益 20 单列，新股单价 300。无明确延续证据和另行确认不转入新股。自动分摊、延续和现金入账需后续单独验收。
