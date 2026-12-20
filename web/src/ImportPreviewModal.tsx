import { ActionDetail } from "./ReconciliationPanel";
import { CalculationInfo } from "./CalculationInfo";
import { useState } from "react";
import type { ImportCalendarDay, ImportPositionDiffItem, PendingImportPreview } from "../../shared/src/types";
import { dashboardStore } from "./store";

function monthKeys(days: readonly ImportCalendarDay[]): string[] {
  return [...new Set(days.map((d) => d.date.slice(0, 7)))];
}

function MonthGrid({ month, days }: { month: string; days: ReadonlyMap<string, ImportCalendarDay> }) {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const firstWeekday = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const total = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: firstWeekday }, () => null),
    ...Array.from({ length: total }, (_, i) => i + 1),
  ];
  return (
    <div className="cal-month">
      <div className="cal-title">{month}</div>
      <div className="cal-grid">
        {["日", "一", "二", "三", "四", "五", "六"].map((w) => (
          <div key={w} className="cal-head">{w}</div>
        ))}
        {cells.map((d, i) => {
          if (d === null) return <div key={`b${i}`} />;
          const key = `${month}-${String(d).padStart(2, "0")}`;
          const info = days.get(key);
          const cls = !info ? "cal-cell" : info.changed > 0 ? "cal-cell cal-changed" : "cal-cell cal-new";
          return (
            <div
              key={key}
              className={cls}
              title={info ? `新增成交 ${info.newTrades} / 新增现金流水 ${info.newCash} / 内容变化 ${info.changed}` : ""}
            >
              {d}
              {info && <span className="cal-count">{info.newTrades + info.newCash + info.changed}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PosList({ title, items }: { title: string; items: readonly ImportPositionDiffItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="prev-block">
      <strong>{title}（{items.length}）</strong>
      <ul>
        {items.slice(0, 30).map((it) => (
          <li key={`${it.accountId}-${it.symbol}`}>
            {it.symbol} · {it.accountId} · {it.oldQuantity} → {it.newQuantity}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreviewBody({ item, remaining }: { item: PendingImportPreview; remaining: number }) {
  const [overwrite, setOverwrite] = useState<boolean>();
  const p = item.preview;
  const dayMap = new Map(p.calendar.map((d) => [d.date, d]));
  const hasChanges = !p.alreadyImported && p.trades.changed + p.cashTransactions.changed + p.sameDayChanges.length > 0;
  const projection = overwrite ? p.projected?.overwrite : p.projected?.keep;

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-label="导入预览">
        <h2>导入预览：{item.label}{remaining > 0 ? `（还有 ${remaining} 份待处理）` : ""}</h2>
        <p className="muted">
          报表区间 {p.statementFrom ?? "--"} ~ {p.statementTo ?? "--"} · 账号 {p.accountIds.join(", ")} · 以下为预览，确认前不会写入数据库
        </p>

        {p.warnings.filter(w => w.section === "FlexStatement").map(w =>
          <div role="alert" className="banner banner-info" key={w.accountId}>{w.reason} · {w.accountId}</div>)}
        {p.alreadyImported && <div className="banner banner-info">这份报文（SHA-256 相同）已经导入过，确认也不会产生变化。</div>}
        {projection && (!hasChanges || overwrite !== undefined) && <>
          <h3>确认后的核算预览</h3><CalculationInfo summary={projection} preview />
        </>}

        <div className="prev-stats">
          <div>成交：新增 <strong>{p.trades.new}</strong> · 已存在 {p.trades.unchanged} · 内容变化 <strong>{p.trades.changed}</strong></div>
          <div>现金流水：新增 <strong>{p.cashTransactions.new}</strong> · 已存在 {p.cashTransactions.unchanged} · 内容变化 <strong>{p.cashTransactions.changed}</strong></div>
        </div>

        {p.calendar.length > 0 && (
          <div className="prev-block">
            <strong>新增 / 变化流水日历</strong>
            <span className="muted">（绿色=新增，橙色=已有记录内容变化）</span>
            <div className="cal-wrap">
              {monthKeys(p.calendar).map((m) => (
                <MonthGrid key={m} month={m} days={dayMap} />
              ))}
            </div>
          </div>
        )}

        <div className="prev-block">
          <strong>持仓快照对比</strong>
          <span className="muted">
            （新快照 {p.positions.snapshotDate ?? "--"} vs 本地最新 {p.positions.previousSnapshotDate ?? "无"}）
          </span>
          {p.positions.added.length + p.positions.removed.length + p.positions.changed.length === 0 && (
            <div className="muted">持仓无变化</div>
          )}
          <PosList title="新增持仓" items={p.positions.added} />
          <PosList title="清仓 / 消失" items={p.positions.removed} />
          <PosList title="股数变化" items={p.positions.changed} />
        </div>

        {hasChanges && (
          <div className="prev-block prev-warn">
            <strong>已有记录的内容与本地不一致（IBKR 可能更正了历史数据）</strong>
            <ul>
              {p.changedRecords.slice(0, 20).map((r) => (
                <li key={JSON.stringify([r.accountId, r.kind, r.id])}>
                  {r.date} {r.accountId} {r.symbol} [{r.kind === "trade" ? "成交" : "现金"} {r.id}]：
                  {r.fields.map((f) => `${f.field} ${f.oldValue} → ${f.newValue}`).join("；")}
                </li>
              ))}
            </ul>
            {p.sameDayChanges.map(day => <p key={day}>{day} · 覆盖将整组替换当日持仓，包括移除未列出的合约。</p>)}
            <label><input type="radio" name="decision" checked={overwrite === false} onChange={() => setOverwrite(false)} />保留冲突的原记录</label>
            <label><input type="radio" name="decision" checked={overwrite === true} onChange={() => setOverwrite(true)} />覆盖全部冲突记录</label>
          </div>
        )}

        {!!p.actions?.length && <strong>公司行动 · 仅供人工复核</strong>}
        {p.actions?.map((a,i) => <ActionDetail key={i} action={a} />)}
        {p.sections.map((s, index) => <div className="muted" key={index}>
          {s.accountId} · {s.section} · {({ missing: "未提供", empty: "明确为空", invalid: "待核", complete: "有效" })[s.status]}
          {s.snapshotDate && " · " + s.snapshotDate} · 解析 {s.accepted} · 隔离 {s.isolated}
        </div>)}
        {p.warnings.filter(w => w.section !== "FlexStatement").map((w, i) =>
          <div className="muted" key={i}>{w.accountId} · {w.symbol} · {w.section} · {w.reason}</div>)}

        <div className="modal-actions">
          <button className="btn" onClick={() => void dashboardStore.skipPreview()}>取消 / 跳过</button>
          <button
            className="btn btn-primary"
            disabled={hasChanges && overwrite === undefined}
            onClick={() => void dashboardStore.confirmPreview(overwrite === true)}
          >
            确认导入
          </button>
        </div>
      </div>
    </div>
  );
}

export function ImportPreviewModal({
  queue,
}: {
  queue: readonly PendingImportPreview[];
}) {
  const first = queue[0];
  if (!first) return null;
  return <PreviewBody key={first.pendingId} item={first} remaining={queue.length - 1} />;
}
