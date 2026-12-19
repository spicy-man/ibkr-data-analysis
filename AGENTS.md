# AGENTS.md

本仓库是 Family Fund 的 IBKR 持仓分析子项目。独立重写、验证和发布，未来由主项目接入成熟的分析引擎。边界和验收条件见 [集成计划](docs/INTEGRATION.md)。

## 改动与授权边界

- 先核实再改。提问、排查和 review 默认只读，说明位置、触发条件、影响与方案。明确授权后只改必要范围，不顺带重构、升级、提交、推送或发布。
- 凭证与网络、解析与入库、金额和账户归集属于高风险。动手前核对调用方和数据边界，改后由两位独立只读审查者分别复核完整差异和直接调用方，修正有效问题后再复核。
- 普通开发按风险验证。提交、推送、合并、发版分别按授权执行。禁止强推、改写共享历史或丢弃本地改动。

## GitHub 交付

- 开发前建立 Issue，写明范围、验收和验证方式。从最新 main 开 feat/issue-N-说明、fix/issue-N-说明 或 chore/issue-N-说明 分支。逐项暂存并核对差异，使用 Conventional Commits 和中文摘要。
- 明确授权全自动交付时，依次完成 Issue、分支、开发、验证、非文档独立只读复核、PR、检查 CI、Squash 合并、删除功能分支、核验 main。PR 写明 Closes #N、动机、影响和验证结果。禁止绕过失败检查或直接推 main。部署、打标和数据迁移需单独授权。

## 验证与架构约定

- Node.js 24+、TypeScript、Express、React、Vite。共享契约放在 shared/src/types.ts。web/src 禁用 useEffect 和 useLayoutEffect，用事件、入口预取和外部 store 驱动。
- 文档核对差异和链接。每次提交前运行 npm run check:guard 和 git diff --cached --check。代码改动先跑定向测试，PR 前运行 npm test、npm run typecheck、npm run build:web。按实际结果汇报本地、远端和 CI 状态。
- 只用临时目录、模拟网络和 server/test/fixtures 下的虚构报表，账号限定 U0000001、U0000002。禁止测试接触正式 data/、.env、备份或真实接口。

## 运行与数据红线

- 服务仅绑定 127.0.0.1。仅允许用户主动触发只读 Flex 请求，固定访问 https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/ 的 SendRequest 和 GetStatement，禁止跟随重定向、接入埋点或云同步。
- 凭证、Query ID、真实账号、原始 XML、数据库、导出和持仓日志只保存在本地受忽略路径。不得出现在 Git、Issue、PR、对外消息或第三方服务。报错不得回显敏感内容。
- 金额、数量和收益使用 server/src/money.ts 的 BigInt 定点数（8 位小数），精确字符串落库。仅核算 USD 的 STK 和 OPT，其他币种或资产隔离并告警。
- 股票按 conid、期权按 underlyingConid 归集，禁止仅按代码合并。账面成本取各子账户最新 OpenPositions。摊薄成本从账面成本扣减 cutoffDate 当日起的已实现股权及期权盈亏、股息及替代股息、预扣税和个股费用的带符号合计。
- fifoPnlRealized 和 costBasisMoney 已含对应佣金，不重复扣费。出入金、账户利息和无法归属的其他费用不得摊入个股。原始报表按 SHA-256 归档，流水按业务唯一 ID 去重，重复或重叠导入必须幂等。
