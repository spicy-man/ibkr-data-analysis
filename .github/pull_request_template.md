## 关联 Issue
Closes #

## 变更动机与摘要
-

## 验证记录
- [ ] `node scripts/check-no-sensitive-data.mjs`
- [ ] `node --test server/test/*.test.ts`

## 隐私与前端规范自检（必选）
- [ ] 确认本次 Diff 不包含任何真实 IBKR 子账号、Flex Token、Query ID、原始 XML 或 SQLite 文件。
- [ ] 若包含 `web/src/` 变更，确认未使用 `useEffect` / `useLayoutEffect`。
