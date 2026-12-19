# IBKR 持仓与真实摊薄成本分析器

完全运行在本地的 IBKR 美股（USD）多子账号（U1 + U2）合并持仓与真实摊薄成本分析工具。

## 核心原则

- **数据仅限本地**：所有 IBKR 凭证、原始 Flex Query XML、SQLite 数据库和分析结果均保存在本地 `data/` 与 `.env`，由 `.gitignore` 和 `scripts/check_no_sensitive_data.py` 双重拦截，严禁上传。
- **双轨核算**：以 IBKR 最新 `OpenPositions` 账面成本为对账锚点，结合可配置起始日期（`cutoff_date`）之后的正股已实现盈亏、期权权利金/已实现盈亏、股息与预扣税计算真实摊薄成本。
- **规范流程**：所有开发遵循 Issue -> 分支 -> PR -> CI 自动化检查流程，详见 [AGENTS.md](AGENTS.md) 与 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)。

## 本地开发与验证命令

```bash
# 运行隐私防泄漏门禁
python3 scripts/check_no_sensitive_data.py

# 运行单元测试（零外部依赖即可运行标准库测试，安装 dev 依赖后可用 pytest）
python3 -m unittest discover -s tests -v
```
