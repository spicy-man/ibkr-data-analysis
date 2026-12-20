import type { Reconciliation } from "../../../shared/src/types.ts";
import type { Trade, Control, Snapshot } from "./evidence.ts";
import { absDecimal as abs, parseDecimal as dec, formatDecimal as fmt, divDecimal } from "../money.ts";

const scale = dec("1");
const product = (a: bigint, b: bigint) => divDecimal(a * b, scale * scale);

function code(t: Trade) {
  const flags = (t.notes + " " + t.transactionType).toUpperCase().split(/[^A-Z]+/);
  const events = new Set<string>();
  if (flags.some(x => ["EX","AEX","EXERCISE"].includes(x))) events.add("行权");
  if (flags.some(x => ["A","ASSIGNMENT"].includes(x))) events.add("指派");
  if (flags.some(x => ["EP","EXPIRATION","EXPIRED"].includes(x))) events.add("到期");
  if (flags.includes("GEA") || events.size > 1) return "歧义";
  return [...events][0] ?? "";
}

// Only certify simple, unambiguous lots. Mixed premiums require individual lot evidence.
export function checkLegs(start: Snapshot, end: Snapshot, trades: Trade[], check: Control) {
  const lots = new Map<string, { qty: bigint; basis: bigint; multiplier: string; uid: string; strike?: string | null; side?: string | null }>();
  for (const p of start.positions.values()) {
    const next = end.positions.get(p.conid);
    if (next && (p.assetCategory !== next.assetCategory || p.underlyingConid !== next.underlyingConid ||
        (p.putCall && next.putCall && p.putCall !== next.putCall) ||
        (p.strike && next.strike && p.strike !== next.strike) ||
        (p.expiry && next.expiry && p.expiry !== next.expiry))) {
      check(next.snapshotDate, end.importId, p.conid, "跨期合约", "合约属性或底层变更待核");
    }
    if (p.assetCategory !== "OPT") continue;
    if (dec(p.multiplier) <= 0n) check(p.snapshotDate, start.importId, p.conid, "期初", "无效乘数");
    lots.set(p.conid, { qty: dec(p.quantity), basis: dec(p.costBasisMoney), multiplier: p.multiplier, uid: p.underlyingConid, strike: p.strike, side: p.putCall });
  }
  const stocks = trades.filter(t => t.assetCategory === "STK");
  const options = trades.filter(t => t.assetCategory === "OPT");
  const paired = new Set<Trade>();
  for (const t of options) {
    const event = code(t);
    const line = (field: string, a?: string, b?: string) =>
      check(t.tradeDate, t.importId, t.conid, t.tradeId + " " + event, field, a, b);
    if (event === "歧义") { line("交割标记冲突或歧义"); continue; }
    const { leg, underlyingConid: uid } = t;
    const lot = lots.get(t.conid);
    const open = end.positions.get(t.conid);
    const m = leg?.multiplier;
    if (!m || dec(m) <= 0n || !leg.pricePresent || !leg.proceedsPresent) {
      line("缺少乘数、成交价或权利金");
      continue;
    }
    if (lot || open) line("乘数", m, lot?.multiplier ?? open?.multiplier);
    for (const contract of [lot, open && { side: open.putCall, strike: open.strike }]) {
      if ((contract?.side && leg.putCall && contract.side !== leg.putCall) ||
          (contract?.strike && leg.strike && contract.strike !== leg.strike)) line("期权方向或行权价不一致");
    }
    if ((lot && lot.uid !== uid) || (open && (open.assetCategory !== "OPT" || open.underlyingConid !== uid))) line("底层合约不一致");
    const q = dec(t.quantity);
    const premium = dec(t.proceeds);
    line("权利金", fmt(-product(product(q, dec(m)), dec(t.tradePrice))), t.proceeds);
    if (q === 0n) { line("缺少有效张数"); continue; }
    if (t.openClose === "O" && !event) {
      line("未平已实现", "0", t.fifoPnlRealized);
      const basis = -premium - dec(t.ibCommission);
      if (lot && (lot.qty * q < 0n || lot.basis * q !== basis * lot.qty)) line("多个开仓批次待核");
      lots.set(t.conid, { qty: (lot?.qty ?? 0n) + q, basis: (lot?.basis ?? 0n) + basis, multiplier: m, uid, strike: leg.strike, side: leg.putCall });
      continue;
    }
    if (t.openClose !== "C" || !lot || lot.qty * q >= 0n || abs(q) > abs(lot.qty)) {
      line("缺少开仓腿或开平方向不明");
      continue;
    }
    const basis = divDecimal(lot.basis * abs(q), abs(lot.qty) * scale);
    lot.qty += q;
    lot.basis -= basis;
    if (!lot.qty) lots.delete(t.conid);
    if (event === "行权" || event === "指派") {
      line("已转成本的期权损益", "0", t.fifoPnlRealized);
      const matches = stocks.filter(s => s.conid === uid && s.tradeDate === t.tradeDate && code(s) === event);
      const stock = matches[0];
      if (!stock || matches.length !== 1 || paired.has(stock) || !leg.strike ||
          !["C","P"].includes(leg.putCall) || (event === "行权") !== (q < 0n) || premium !== 0n ||
          stock.openClose !== "O" || stocks.filter(s => s.conid === uid).length !== 1) {
        line("交割缺腿、跨日或配对歧义");
        continue;
      }
      paired.add(stock);
      const shares = product(leg.putCall === "C" ? -q : q, dec(m));
      line("交割股数 " + stock.tradeId, fmt(shares), stock.quantity);
      line("行权价", leg.strike, stock.tradePrice);
      line("交割开仓已实现", "0", stock.fifoPnlRealized);
      const prior = start.positions.get(uid);
      const cost = dec(prior?.costBasisMoney ?? "0") + product(shares, dec(leg.strike)) + basis
        - dec(stock.ibCommission) - dec(t.ibCommission);
      line("交割后股票成本", fmt(cost), end.positions.get(uid)?.costBasisMoney);
    } else {
      if (!event && !premium) line("零对价平仓缺到期证据");
      if (event) line("到期对价", "0", t.proceeds);
      line("平仓已实现", fmt(premium + dec(t.ibCommission) - basis), t.fifoPnlRealized);
    }
  }
  for (const s of stocks) if (code(s) && !paired.has(s))
    check(s.tradeDate, s.importId, s.conid, s.tradeId, "交割缺期权腿或配对不唯一");
  for (const [id, lot] of lots) {
    const p = end.positions.get(id);
    check(p?.snapshotDate ?? "", end.importId, id, "未平期权", "剩余权利金成本", fmt(lot.basis), p?.costBasisMoney);
    check(p?.snapshotDate ?? "", end.importId, id, "未平期权", "乘数", lot.multiplier, p?.multiplier);
  }
}

export function checkAction(a: Reconciliation["actions"][number], start: Snapshot, end: Snapshot,
  delta: Map<string, bigint>, check: Control) {
  const line = (field: string, x?: string | null, y?: string | null) =>
    check(a.date ?? "", a.importId, a.conid, a.kind + " " + a.id, field, x, y);
  if (a.amount !== null && dec(a.amount) !== 0n) line("行动金额与现金对价", a.amount, a.proceeds);
  const old = start.positions.get(a.conid);
  const next = end.positions.get(a.newConid || a.conid);
  const split = ["FS","RS"].includes(a.kind);
  if (a.issue || !old || !next || old.assetCategory !== "STK" || next.assetCategory !== "STK" ||
      (!split && (!["TC","TO","IC"].includes(a.kind) || next.conid === old.conid)) ||
      (split && next.conid !== old.conid) || !/^\d+:\d+$/.test(a.ratio)) {
    line(a.issue ?? "行动缺少合约、比例或分配证据，待人工复核");
    return;
  }
  const [num, den] = a.ratio.split(":").map(dec) as [bigint,bigint];
  const qty = dec(old.quantity);
  if (qty <= 0n || num <= 0n || den <= 0n || (split && (a.kind === "FS" ? num <= den : num >= den))) {
    line("行动比例或持仓方向待核");
    return;
  }
  const shares = split ? divDecimal(qty * num, den * scale) : (qty * num / (den * scale)) * scale;
  const change = split ? shares - qty : -qty;
  line("旧股变动", fmt(change), a.quantity);
  delta.set(old.conid, (delta.get(old.conid) ?? 0n) + change);
  if (!split) delta.set(next.conid, (delta.get(next.conid) ?? 0n) + shares);
  if (split) {
    if (a.oldCost !== null) line("行动前成本", a.oldCost, old.costBasisMoney);
    if (a.newCost !== null) line("行动后成本", a.newCost, next.costBasisMoney);
    line("拆合股总成本", old.costBasisMoney, next.costBasisMoney);
    if ((a.proceeds && dec(a.proceeds)) || (a.realized && dec(a.realized))) line("额外现金需核实");
  } else {
    line("旧股成本", a.oldCost, old.costBasisMoney);
    line("新股成本", a.newCost, next.costBasisMoney);
    if (a.proceeds === null || a.realized === null) return line("缺零股对价或已实现");
    const residual = dec(old.costBasisMoney) - dec(next.costBasisMoney);
    const fraction = qty * num - shares * den;
    if (!fraction && dec(a.proceeds) !== 0n) line("无零股但有现金对价");
    const allocated = divDecimal(dec(old.costBasisMoney) * fraction, qty * num * scale);
    line("零股成本", fmt(allocated), fmt(residual));
    line("旧股零股收益（单列）", a.realized, fmt(dec(a.proceeds) - residual));
  }
}
