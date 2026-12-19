## 关联 Issue
Closes #

## 变更动机与摘要
-

## 验证记录
- [ ] `python3 scripts/check_no_sensitive_data.py`
- [ ] `ruff check . && ruff format --check .`
- [ ] `mypy src tests`
- [ ] `pytest -q`

## 隐私自检（必选）
- [ ] 确认本次 Diff 不包含任何真实 IBKR 子账号、Flex Token、Query ID、原始 XML 或 SQLite 文件。
