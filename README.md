# IBKR 持仓与真实摊薄成本分析器

完全运行在本地的 IBKR 美股（USD）多子账号（U1 + U2）合并持仓与真实摊薄成本分析工具，基于 **Node.js 24 + TypeScript + Express + React（禁用 `useEffect`）** 构建。

## 核心原则

- **数据仅限本地**：所有 IBKR 凭证、原始 Flex Query XML、SQLite 数据库和分析结果均保存在本地 `data/` 与 `.env`，由 `.gitignore` 和 `scripts/check-no-sensitive-data.mjs` 双重拦截，严禁上传。
- **精确财务计算**：使用 `server/src/money.ts` 提供的 `BigInt` 定点数（scale=8）进行全部财务累加，严禁原生 `number` 浮点误差。
- **禁用 React `useEffect`**：`web/src/` 内禁止使用 `useEffect` / `useLayoutEffect`，由扫描脚本强制拦截。
- **规范流程**：详见 [AGENTS.md](AGENTS.md) 与 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)。

## 本地运行与验证（零外部依赖即可执行）

```bash
# 运行隐私防泄漏与 React useEffect 禁令扫描
node scripts/check-no-sensitive-data.mjs

# 运行后端核心单元测试
node --test server/test/*.test.ts
```
