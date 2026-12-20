import { useRef, useState } from "react";
import type {
  RebalanceFlowNode,
  RebalancePlanResult,
  RebalanceStepResult,
} from "../../server/src/engine/rebalance";
import { formatDecimal, ZERO, type ScaledDecimal } from "../../server/src/money";

export type DiagramMode = "sankey" | "timeline";

const SVG_FONT_FAMILY =
  'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

function money2(value: ScaledDecimal): string {
  const abs = value < ZERO ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (
    (value < ZERO && cents > ZERO ? "-$" : "$") +
    (cents / 100n).toLocaleString("en-US") +
    "." +
    String(cents % 100n).padStart(2, "0")
  );
}

function signedMoney2(value: ScaledDecimal): string {
  if (value > ZERO) return `+${money2(value)}`;
  return money2(value);
}

function qty2(value: ScaledDecimal): string {
  const abs = value < ZERO ? -value : value;
  const rounded = (abs + 500000n) / 1000000n;
  const signed = (value < ZERO && rounded > ZERO ? -rounded : rounded) * 1000000n;
  return formatDecimal(signed, 2);
}

function fixed2Num(value: ScaledDecimal): string {
  const abs = value < ZERO ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (
    (value < ZERO && cents > ZERO ? "-" : "") +
    (cents / 100n).toString() +
    "." +
    String(cents % 100n).padStart(2, "0")
  );
}

function leverageText(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  return `${fixed2Num(value)}x`;
}

function signedLeverageText(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const prefix = value > ZERO ? "+" : "";
  return `${prefix}${fixed2Num(value)}x`;
}

function pct1(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const abs = value < ZERO ? -value : value;
  const tenths = (abs + 5000000n) / 10000000n;
  return (
    (value < ZERO && tenths > ZERO ? "-" : "") +
    (tenths / 10n).toString() +
    "." +
    String(tenths % 10n) +
    "%"
  );
}

function unitCostTransition(before: ScaledDecimal | null, after: ScaledDecimal | null): string {
  if (before === null && after === null) return "无持仓";
  if (before === null && after !== null) return `新仓 ${money2(after)}`;
  if (before !== null && after === null) return `${money2(before)} → 清仓`;
  return `${money2(before!)} → ${money2(after!)}`;
}

function recoveryTransition(
  before: ScaledDecimal | null,
  after: ScaledDecimal | null,
): { text: string; color: string } | null {
  if (before === null && after === null) return null;
  const bPos = before !== null && before > ZERO;
  if (after === null) {
    return bPos
      ? { text: `原需涨 +${pct1(before)} → 已清仓`, color: "#64748b" }
      : { text: "已清仓", color: "#64748b" };
  }
  const aPos = after > ZERO;
  if (bPos && aPos) {
    return { text: `回本 +${pct1(before)} → +${pct1(after)}`, color: "#b45309" };
  }
  if (bPos && !aPos) {
    return { text: `回本 +${pct1(before)} → 已回本`, color: "#15803d" };
  }
  if (!bPos && aPos) {
    return { text: `回本需涨 +${pct1(after)}`, color: "#b45309" };
  }
  return { text: "当前已回本", color: "#15803d" };
}

function navWeightTransition(
  before: ScaledDecimal | null,
  after: ScaledDecimal | null,
): string | null {
  if (before === null || after === null) return null;
  return `NAV ${pct1(before)} → ${pct1(after)}`;
}

function truncateText(text: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 255 ? 2 : 1;
    if (units + w > maxUnits) return `${out}…`;
    units += w;
    out += ch;
  }
  return out;
}

function nodeColors(kind: RebalanceFlowNode["kind"]): {
  fill: string;
  stroke: string;
  accent: string;
  ribbon: string;
} {
  switch (kind) {
    case "sell":
      return { fill: "#fff7ed", stroke: "#fdba74", accent: "#c2410c", ribbon: "#fb923c" };
    case "cash":
      return { fill: "#f0fdf4", stroke: "#86efac", accent: "#15803d", ribbon: "#4ade80" };
    case "deficit":
      return { fill: "#fef2f2", stroke: "#fca5a5", accent: "#b91c1c", ribbon: "#f87171" };
    case "buy":
      return { fill: "#eff6ff", stroke: "#93c5fd", accent: "#0a63b8", ribbon: "#3b82f6" };
    case "remaining":
      return { fill: "#f8fafc", stroke: "#cbd5e1", accent: "#475569", ribbon: "#94a3b8" };
  }
}

interface PositionedNode {
  readonly node: RebalanceFlowNode;
  readonly y: number;
  readonly height: number;
  readonly centerY: number;
  readonly bandStart: number;
  readonly bandEnd: number;
}

function layoutColumn(
  nodes: readonly RebalanceFlowNode[],
  totalVolume: ScaledDecimal,
  topY: number,
  poolTopY: number,
  poolHeight: number,
  cardHeight: number,
  gap: number,
): PositionedNode[] {
  if (nodes.length === 0) return [];
  const minBand = Math.min(5, poolHeight / Math.max(1, nodes.length));
  const rawHeights = nodes.map((node) => {
    const ratio = totalVolume > ZERO ? Number((node.amount * 10000n) / totalVolume) / 10000 : 0;
    return Math.max(minBand, ratio * poolHeight);
  });
  const rawSum = rawHeights.reduce((acc, h) => acc + h, 0) || 1;
  const scale = poolHeight / rawSum;

  let cursorY = topY;
  let bandCursor = poolTopY;
  return nodes.map((node, idx) => {
    const thickness = rawHeights[idx]! * scale;
    const bandStart = bandCursor;
    const bandEnd = idx === nodes.length - 1 ? poolTopY + poolHeight : bandCursor + thickness;
    bandCursor = bandEnd;
    const item: PositionedNode = {
      node,
      y: cursorY,
      height: cardHeight,
      centerY: cursorY + cardHeight / 2,
      bandStart,
      bandEnd,
    };
    cursorY += cardHeight + gap;
    return item;
  });
}

function ribbonPath(
  x1: number,
  y1Top: number,
  y1Bot: number,
  x2: number,
  y2Top: number,
  y2Bot: number,
): string {
  const mx = (x1 + x2) / 2;
  return [
    `M ${x1} ${y1Top}`,
    `C ${mx} ${y1Top}, ${mx} ${y2Top}, ${x2} ${y2Top}`,
    `L ${x2} ${y2Bot}`,
    `C ${mx} ${y2Bot}, ${mx} ${y1Bot}, ${x1} ${y1Bot}`,
    "Z",
  ].join(" ");
}

function buildTextChecklist(planName: string, result: RebalancePlanResult): string {
  const lines: string[] = [];
  lines.push(`# 调仓计划：${planName}`);
  lines.push(
    `总仓位：${money2(result.totalBeforeMarketValue)} → ${money2(result.totalAfterMarketValue)}（${signedMoney2(result.marketValueDelta)}）` +
      (result.beforeLeverage !== null
        ? ` | 杠杆率：${leverageText(result.beforeLeverage)} (${pct1(result.beforeNavWeightPercent)}) → ${leverageText(result.afterLeverage)} (${pct1(result.afterNavWeightPercent)})，变动 ${signedLeverageText(result.leverageDelta)}`
        : ""),
  );
  lines.push(
    `资金池：初始 ${money2(result.cash.initialCash)} | 卖出释放 ${money2(result.cash.totalReleased)} | 买入投入 ${money2(result.cash.totalDeployed)} | 最终结余 ${signedMoney2(result.cash.endingCash)}`,
  );
  if (result.cash.peakDeficit > ZERO) {
    lines.push(`⚠ 执行过程中峰值资金缺口：${money2(result.cash.peakDeficit)}`);
  }
  lines.push("");
  lines.push("## 执行步骤");
  for (const step of result.steps) {
    if (step.error) {
      lines.push(`${step.index + 1}. [异常] ${step.symbol || "未指定标的"}: ${step.error}`);
      continue;
    }
    const verb = step.action === "sell" ? "卖出" : "买入";
    const absQty = step.deltaShares < ZERO ? -step.deltaShares : step.deltaShares;
    lines.push(
      `${step.index + 1}. ${verb} ${step.symbol} ${qty2(absQty)} 股 @ ${money2(step.price)}（现金流 ${signedMoney2(step.cashFlow)}，摊薄单价 ${unitCostTransition(step.beforeUnitCost, step.afterUnitCost)}，步后资金池 ${money2(step.cashPoolAfter)}）${step.note ? ` — ${step.note}` : ""}`,
    );
  }
  const touched = result.positions.filter((p) => p.touched);
  if (touched.length > 0) {
    lines.push("");
    lines.push("## 调仓后标的汇总");
    for (const p of touched) {
      const rec = recoveryTransition(p.beforeRecoveryPercent, p.afterRecoveryPercent);
      const nav = navWeightTransition(p.beforeNavWeightPercent, p.afterNavWeightPercent);
      lines.push(
        `- ${p.symbol}: ${qty2(p.beforeQty)} → ${qty2(p.afterQty)} 股 | 摊薄单价 ${unitCostTransition(p.beforeUnitCost, p.afterUnitCost)}${rec ? ` | ${rec.text}` : ""}${nav ? ` | ${nav}` : ""} | 市值 ${money2(p.beforeMarketValue)} → ${money2(p.afterMarketValue)}`,
      );
    }
  }
  return lines.join("\n");
}

function ExposureBanner({ width, y, result }: { width: number; y: number; result: RebalancePlanResult }) {
  const padX = 20;
  const arrowGap = 34;
  const boxW = (width - padX * 2 - arrowGap) / 2;
  const boxH = 44;
  const rightX = padX + boxW + arrowGap;
  const hasNav = result.beforeLeverage !== null && result.afterLeverage !== null;
  const levUp = result.leverageDelta !== null && result.leverageDelta > ZERO;
  const levDown = result.leverageDelta !== null && result.leverageDelta < ZERO;
  const afterAccent = levUp ? "#c2410c" : levDown ? "#15803d" : "#0a63b8";

  return (
    <g>
      {/* Before Exposure Box */}
      <rect
        x={padX}
        y={y}
        width={boxW}
        height={boxH}
        rx="8"
        fill="#f8fafc"
        stroke="#e2e8f0"
        strokeWidth="1"
      />
      <text x={padX + 12} y={y + 17} fontSize="10.5" fontWeight="600" fill="#64748b">
        调仓前总仓位{hasNav ? ` · 净清算 ${money2(result.totalNav!)}` : ""}
      </text>
      <text x={padX + 12} y={y + 34} fontSize="13" fontWeight="700" fill="#1e293b">
        {money2(result.totalBeforeMarketValue)}
      </text>
      <text
        x={padX + boxW - 12}
        y={y + 33}
        textAnchor="end"
        fontSize="12"
        fontWeight="700"
        fill="#334155"
      >
        {hasNav
          ? `杠杆 ${leverageText(result.beforeLeverage)}（${pct1(result.beforeNavWeightPercent)}）`
          : "未同步 NAV"}
      </text>

      {/* Center Arrow */}
      <text
        x={padX + boxW + arrowGap / 2}
        y={y + 27}
        textAnchor="middle"
        fontSize="15"
        fontWeight="700"
        fill="#94a3b8"
      >
        →
      </text>

      {/* After Exposure Box */}
      <rect
        x={rightX}
        y={y}
        width={boxW}
        height={boxH}
        rx="8"
        fill="#f8fafc"
        stroke={levUp ? "#fdba74" : levDown ? "#86efac" : "#bfdbfe"}
        strokeWidth="1"
      />
      <text x={rightX + 12} y={y + 17} fontSize="10.5" fontWeight="600" fill="#64748b">
        调仓后总仓位（{signedMoney2(result.marketValueDelta)}）
      </text>
      <text x={rightX + 12} y={y + 34} fontSize="13" fontWeight="700" fill="#1e293b">
        {money2(result.totalAfterMarketValue)}
      </text>
      <text
        x={rightX + boxW - 12}
        y={y + 33}
        textAnchor="end"
        fontSize="12"
        fontWeight="700"
        fill={afterAccent}
      >
        {hasNav
          ? `杠杆 ${leverageText(result.afterLeverage)}（${pct1(result.afterNavWeightPercent)} · ${signedLeverageText(result.leverageDelta)}）`
          : "未同步 NAV"}
      </text>
    </g>
  );
}

function SankeySvg({
  planName,
  result,
  zoom,
  svgRef,
}: {
  planName: string;
  result: RebalancePlanResult;
  zoom: number;
  svgRef: React.RefObject<SVGSVGElement | null>;
}) {
  const width = 840;
  const bannerY = 48;
  const headerH = 104;
  const cardH = 58;
  const gap = 8;
  const maxRows = Math.max(result.flowSources.length, result.flowTargets.length, 1);
  const rawContentH = maxRows * cardH + Math.max(0, maxRows - 1) * gap;
  const effectiveContentH = Math.max(104, rawContentH);
  const topBase = headerH + 14;
  const height = topBase + effectiveContentH + 18;

  const leftX = 20;
  const cardW = 266;
  const poolW = 114;
  const poolX = (width - poolW) / 2;
  const rightX = width - 20 - cardW;

  const leftTotalH =
    result.flowSources.length * cardH + Math.max(0, result.flowSources.length - 1) * gap;
  const rightTotalH =
    result.flowTargets.length * cardH + Math.max(0, result.flowTargets.length - 1) * gap;
  const leftStartY = topBase + (effectiveContentH - leftTotalH) / 2;
  const rightStartY = topBase + (effectiveContentH - rightTotalH) / 2;

  const poolHeight = Math.max(88, Math.min(effectiveContentH, maxRows * 46));
  const poolTopY = topBase + (effectiveContentH - poolHeight) / 2;

  const sources = layoutColumn(
    result.flowSources,
    result.totalFlowVolume,
    leftStartY,
    poolTopY,
    poolHeight,
    cardH,
    gap,
  );
  const targets = layoutColumn(
    result.flowTargets,
    result.totalFlowVolume,
    rightStartY,
    poolTopY,
    poolHeight,
    cardH,
    gap,
  );

  const safeTitle = truncateText(planName || "调仓计划图", 30);

  return (
    <svg
      ref={svgRef}
      className="rebal-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      xmlns="http://www.w3.org/2000/svg"
      style={{ fontFamily: SVG_FONT_FAMILY, width: `${Math.round(width * zoom)}px` }}
      role="img"
      aria-label={`调仓资金流向计划图：${planName}`}
    >
      <rect x="0" y="0" width={width} height={height} rx="12" fill="#ffffff" />
      <text x="20" y="24" fontSize="13.5" fontWeight="700" fill="#1f2937">
        {safeTitle} · 资金流向与摊薄单价
      </text>
      <text x="20" y="40" fontSize="10.5" fill="#64748b">
        卖出释放 {money2(result.cash.totalReleased)} · 买入投入 {money2(result.cash.totalDeployed)} · 结余{" "}
        {signedMoney2(result.cash.endingCash)}
        {result.cash.peakDeficit > ZERO ? ` · 过程峰值缺口 ${money2(result.cash.peakDeficit)}` : ""}
      </text>
      <text x={width - 20} y="24" textAnchor="end" fontSize="10" fontWeight="600" fill="#94a3b8">
        资金来源 → 资金池 → 资金去向
      </text>

      <ExposureBanner width={width} y={bannerY} result={result} />

      <line x1="20" y1={headerH} x2={width - 20} y2={headerH} stroke="#e2e8f0" strokeWidth="1" />

      {/* Left ribbons: Sources -> Pool */}
      {sources.map((item) => {
        const colors = nodeColors(item.node.kind);
        const halfBand = Math.min(16, Math.max(2.5, (item.bandEnd - item.bandStart) / 2));
        return (
          <path
            key={`rib-l-${item.node.id}`}
            d={ribbonPath(
              leftX + cardW,
              item.centerY - halfBand,
              item.centerY + halfBand,
              poolX,
              item.bandStart,
              item.bandEnd,
            )}
            fill={colors.ribbon}
            fillOpacity="0.26"
          />
        );
      })}

      {/* Right ribbons: Pool -> Targets */}
      {targets.map((item) => {
        const colors = nodeColors(item.node.kind);
        const halfBand = Math.min(16, Math.max(2.5, (item.bandEnd - item.bandStart) / 2));
        return (
          <path
            key={`rib-r-${item.node.id}`}
            d={ribbonPath(
              poolX + poolW,
              item.bandStart,
              item.bandEnd,
              rightX,
              item.centerY - halfBand,
              item.centerY + halfBand,
            )}
            fill={colors.ribbon}
            fillOpacity="0.26"
          />
        );
      })}

      {/* Center Pool */}
      <rect
        x={poolX}
        y={poolTopY}
        width={poolW}
        height={poolHeight}
        rx="10"
        fill="#0a63b8"
        fillOpacity="0.07"
        stroke="#0a63b8"
        strokeWidth="1.2"
      />
      <text
        x={poolX + poolW / 2}
        y={poolTopY + poolHeight / 2 - 11}
        textAnchor="middle"
        fontSize="10.5"
        fontWeight="600"
        fill="#0a63b8"
      >
        调仓资金池
      </text>
      <text
        x={poolX + poolW / 2}
        y={poolTopY + poolHeight / 2 + 8}
        textAnchor="middle"
        fontSize="13"
        fontWeight="700"
        fill="#1e293b"
      >
        {money2(result.totalFlowVolume)}
      </text>
      <text
        x={poolX + poolW / 2}
        y={poolTopY + poolHeight / 2 + 23}
        textAnchor="middle"
        fontSize="10"
        fill="#64748b"
      >
        {result.validStepCount} 步有效操作
      </text>

      {/* Left Source Cards */}
      {sources.map((item) => {
        const colors = nodeColors(item.node.kind);
        const title = truncateText(
          item.node.kind === "sell" ? `卖 ${item.node.label}` : item.node.label,
          15,
        );
        const subtitle = truncateText(
          item.node.kind === "sell"
            ? `减 ${qty2(item.node.shares ?? ZERO)} 股 · ${unitCostTransition(item.node.beforeUnitCost, item.node.afterUnitCost)}`
            : item.node.kind === "cash"
              ? "账户可用现金 / 计划追加"
              : "买入超出资金池（融资/补金）",
          38,
        );
        const rec =
          item.node.kind === "sell"
            ? recoveryTransition(item.node.beforeRecoveryPercent, item.node.afterRecoveryPercent)
            : null;
        const nav =
          item.node.kind === "sell"
            ? navWeightTransition(item.node.beforeNavWeightPercent, item.node.afterNavWeightPercent)
            : null;
        return (
          <g key={`src-${item.node.id}`}>
            <rect
              x={leftX}
              y={item.y}
              width={cardW}
              height={item.height}
              rx="8"
              fill={colors.fill}
              stroke={colors.stroke}
              strokeWidth="1"
            />
            <rect x={leftX} y={item.y} width="4" height={item.height} rx="2" fill={colors.accent} />
            <text x={leftX + 12} y={item.y + 18} fontSize="12" fontWeight="700" fill="#1f2937">
              {title}
            </text>
            <text
              x={leftX + cardW - 10}
              y={item.y + 18}
              textAnchor="end"
              fontSize="12"
              fontWeight="700"
              fill={colors.accent}
            >
              +{money2(item.node.amount)}
            </text>
            <text x={leftX + 12} y={item.y + 34} fontSize="10.5" fill="#475569">
              {subtitle}
            </text>
            {rec && (
              <text x={leftX + 12} y={item.y + 49} fontSize="10" fontWeight="600" fill={rec.color}>
                {truncateText(rec.text, nav ? 26 : 38)}
              </text>
            )}
            {nav && (
              <text
                x={leftX + cardW - 10}
                y={item.y + 49}
                textAnchor="end"
                fontSize="10"
                fontWeight="600"
                fill="#475569"
              >
                {nav}
              </text>
            )}
          </g>
        );
      })}

      {/* Right Target Cards */}
      {targets.map((item) => {
        const colors = nodeColors(item.node.kind);
        const title = truncateText(
          item.node.kind === "buy"
            ? `买 ${item.node.label}${item.node.isNewPosition ? " (新)" : ""}`
            : item.node.label,
          15,
        );
        const subtitle = truncateText(
          item.node.kind === "buy"
            ? `买 ${qty2(item.node.shares ?? ZERO)} 股 · ${unitCostTransition(item.node.beforeUnitCost, item.node.afterUnitCost)}`
            : "调仓完成后留在资金池",
          38,
        );
        const rec =
          item.node.kind === "buy"
            ? recoveryTransition(item.node.beforeRecoveryPercent, item.node.afterRecoveryPercent)
            : null;
        const nav =
          item.node.kind === "buy"
            ? navWeightTransition(item.node.beforeNavWeightPercent, item.node.afterNavWeightPercent)
            : null;
        return (
          <g key={`tgt-${item.node.id}`}>
            <rect
              x={rightX}
              y={item.y}
              width={cardW}
              height={item.height}
              rx="8"
              fill={colors.fill}
              stroke={colors.stroke}
              strokeWidth="1"
            />
            <rect
              x={rightX + cardW - 4}
              y={item.y}
              width="4"
              height={item.height}
              rx="2"
              fill={colors.accent}
            />
            <text x={rightX + 10} y={item.y + 18} fontSize="12" fontWeight="700" fill="#1f2937">
              {title}
            </text>
            <text
              x={rightX + cardW - 12}
              y={item.y + 18}
              textAnchor="end"
              fontSize="12"
              fontWeight="700"
              fill={colors.accent}
            >
              {money2(item.node.amount)}
            </text>
            <text x={rightX + 10} y={item.y + 34} fontSize="10.5" fill="#475569">
              {subtitle}
            </text>
            {rec && (
              <text x={rightX + 10} y={item.y + 49} fontSize="10" fontWeight="600" fill={rec.color}>
                {truncateText(rec.text, nav ? 26 : 38)}
              </text>
            )}
            {nav && (
              <text
                x={rightX + cardW - 12}
                y={item.y + 49}
                textAnchor="end"
                fontSize="10"
                fontWeight="600"
                fill="#475569"
              >
                {nav}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function TimelineSvg({
  planName,
  result,
  zoom,
  svgRef,
}: {
  planName: string;
  result: RebalancePlanResult;
  zoom: number;
  svgRef: React.RefObject<SVGSVGElement | null>;
}) {
  const validSteps: RebalanceStepResult[] = result.steps.filter((s) => s.error === null);
  const cols = 3;
  const width = 840;
  const bannerY = 48;
  const headerH = 104;
  const cardW = 248;
  const cardH = 98;
  const gapX = 28;
  const gapY = 16;
  const rows = Math.max(1, Math.ceil(validSteps.length / cols));
  const height = Math.max(220, headerH + 16 + rows * cardH + Math.max(0, rows - 1) * gapY + 18);
  const safeTitle = truncateText(planName || "调仓计划", 38);

  return (
    <svg
      ref={svgRef}
      className="rebal-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      xmlns="http://www.w3.org/2000/svg"
      style={{ fontFamily: SVG_FONT_FAMILY, width: `${Math.round(width * zoom)}px` }}
      role="img"
      aria-label={`分步调仓执行流程图：${planName}`}
    >
      <defs>
        <marker
          id="rebal-arrow"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" />
        </marker>
      </defs>
      <rect x="0" y="0" width={width} height={height} rx="12" fill="#ffffff" />
      <text x="20" y="24" fontSize="13.5" fontWeight="700" fill="#1f2937">
        {safeTitle} · 分步执行顺序图
      </text>
      <text x="20" y="40" fontSize="10.5" fill="#64748b">
        初始现金 {money2(result.cash.initialCash)} → 执行 {validSteps.length} 步 → 最终结余{" "}
        {signedMoney2(result.cash.endingCash)}
      </text>

      <ExposureBanner width={width} y={bannerY} result={result} />

      <line x1="20" y1={headerH} x2={width - 20} y2={headerH} stroke="#e2e8f0" strokeWidth="1" />

      {validSteps.map((step, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = 20 + col * (cardW + gapX);
        const y = headerH + 16 + row * (cardH + gapY);
        const isSell = step.action === "sell";
        const accent = isSell ? "#c2410c" : "#0a63b8";
        const bg = isSell ? "#fff7ed" : "#eff6ff";
        const border = isSell ? "#fdba74" : "#93c5fd";
        const absQty = step.deltaShares < ZERO ? -step.deltaShares : step.deltaShares;
        const poolNeg = step.cashPoolAfter < ZERO;
        const stepTitle = truncateText(`${isSell ? "卖" : "买"} ${step.symbol}`, 10);
        const costLine = truncateText(
          `摊薄：${unitCostTransition(step.beforeUnitCost, step.afterUnitCost)}`,
          34,
        );

        return (
          <g key={step.id}>
            {idx < validSteps.length - 1 && col < cols - 1 && (
              <line
                x1={x + cardW + 3}
                y1={y + cardH / 2}
                x2={x + cardW + gapX - 5}
                y2={y + cardH / 2}
                stroke="#94a3b8"
                strokeWidth="1.4"
                markerEnd="url(#rebal-arrow)"
              />
            )}
            <rect
              x={x}
              y={y}
              width={cardW}
              height={cardH}
              rx="8"
              fill={bg}
              stroke={border}
              strokeWidth="1"
            />
            <rect x={x + 10} y={y + 10} width="44" height="18" rx="9" fill={accent} />
            <text
              x={x + 32}
              y={y + 22.5}
              textAnchor="middle"
              fontSize="10"
              fontWeight="700"
              fill="#ffffff"
            >
              Step {idx + 1}
            </text>
            <text x={x + 60} y={y + 23} fontSize="12" fontWeight="700" fill="#1f2937">
              {stepTitle}
            </text>
            <text
              x={x + cardW - 10}
              y={y + 23}
              textAnchor="end"
              fontSize="11.5"
              fontWeight="700"
              fill={accent}
            >
              {signedMoney2(step.cashFlow)}
            </text>
            <text x={x + 10} y={y + 45} fontSize="10.5" fill="#334155">
              数量 {qty2(absQty)} 股 · 计划价 {money2(step.price)}
            </text>
            <text x={x + 10} y={y + 63} fontSize="10.5" fontWeight="600" fill="#1e293b">
              {costLine}
            </text>
            <line
              x1={x + 10}
              y1={y + 73}
              x2={x + cardW - 10}
              y2={y + 73}
              stroke="#e2e8f0"
              strokeWidth="1"
            />
            <text
              x={x + 10}
              y={y + 88}
              fontSize="10.5"
              fontWeight="600"
              fill={poolNeg ? "#b91c1c" : "#15803d"}
            >
              步后资金池：{money2(step.cashPoolAfter)}
              {poolNeg ? "（缺口）" : ""}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function RebalanceDiagram({
  planName,
  result,
}: {
  planName: string;
  result: RebalancePlanResult;
}) {
  const [diagramMode, setDiagramMode] = useState<DiagramMode>("sankey");
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [feedback, setFeedback] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const zoom = zoomPercent / 100;
  const hasFlow = result.validStepCount > 0 && result.totalFlowVolume > ZERO;
  const safeFileBase = (planName.trim() || "rebalance-plan").replace(/[^\w\u4e00-\u9fa5-]+/g, "_");

  function adjustZoom(delta: number) {
    setZoomPercent((prev) => Math.max(60, Math.min(160, prev + delta)));
  }

  function flashFeedback(message: string) {
    setFeedback(message);
    setTimeout(() => setFeedback(null), 2500);
  }

  function serializeExportSvg(svg: SVGSVGElement): string {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.style.removeProperty("width");
    return new XMLSerializer().serializeToString(clone);
  }

  function exportSvg() {
    const svg = svgRef.current;
    if (!svg) return;
    const serialized = serializeExportSvg(svg);
    const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeFileBase}-${diagramMode}.svg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportPng() {
    const svg = svgRef.current;
    if (!svg) return;
    const vb = svg.viewBox.baseVal;
    const width = vb.width || 840;
    const height = vb.height || 300;
    const scale = 2;
    const serialized = serializeExportSvg(svg);
    const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, width, height);
        const pngUrl = canvas.toDataURL("image/png");
        const link = document.createElement("a");
        link.href = pngUrl;
        link.download = `${safeFileBase}-${diagramMode}.png`;
        link.click();
      } else {
        flashFeedback("PNG 导出失败，请改用导出 SVG");
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      flashFeedback("PNG 导出失败，请改用导出 SVG");
    };
    img.src = url;
  }

  async function copyChecklist() {
    const text = buildTextChecklist(planName || "调仓计划", result);
    try {
      await navigator.clipboard.writeText(text);
      flashFeedback("已复制执行清单");
    } catch {
      flashFeedback("复制失败，请手动导出图片");
    }
  }

  return (
    <section className="panel rebal-diagram-panel">
      <div className="rebal-section-head">
        <div>
          <h2>调仓计划图</h2>
          <p className="subtitle">
            包含调仓前后总仓位与杠杆率变化、资金流向及各标的摊薄单价变化
          </p>
        </div>
        <div className="rebal-diagram-controls">
          <div className="rebal-seg" role="tablist" aria-label="计划图视图">
            <button
              type="button"
              role="tab"
              aria-selected={diagramMode === "sankey"}
              className={diagramMode === "sankey" ? "active" : ""}
              onClick={() => setDiagramMode("sankey")}
            >
              资金流向图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={diagramMode === "timeline"}
              className={diagramMode === "timeline" ? "active" : ""}
              onClick={() => setDiagramMode("timeline")}
            >
              分步执行图
            </button>
          </div>
          <div className="rebal-zoom" role="group" aria-label="计划图缩放">
            <button
              type="button"
              disabled={!hasFlow || zoomPercent <= 60}
              title="缩小"
              onClick={() => adjustZoom(-10)}
            >
              −
            </button>
            <button
              type="button"
              className="rebal-zoom-val"
              disabled={!hasFlow}
              title="点击重置为 100%"
              onClick={() => setZoomPercent(100)}
            >
              {zoomPercent}%
            </button>
            <button
              type="button"
              disabled={!hasFlow || zoomPercent >= 160}
              title="放大"
              onClick={() => adjustZoom(10)}
            >
              +
            </button>
          </div>
          <button type="button" className="btn" disabled={!hasFlow} onClick={exportPng}>
            导出 PNG
          </button>
          <button type="button" className="btn" disabled={!hasFlow} onClick={exportSvg}>
            导出 SVG
          </button>
          <button
            type="button"
            className="btn"
            disabled={result.validStepCount === 0}
            onClick={() => {
              void copyChecklist();
            }}
          >
            {feedback ?? "复制清单"}
          </button>
        </div>
      </div>

      {!hasFlow ? (
        <div className="rebal-empty-diagram">
          <p>在上方添加至少一条有效的卖出或买入步骤，这里会自动生成可导出的调仓计划图。</p>
        </div>
      ) : (
        <div className="rebal-svg-wrap">
          {diagramMode === "sankey" ? (
            <SankeySvg planName={planName} result={result} zoom={zoom} svgRef={svgRef} />
          ) : (
            <TimelineSvg planName={planName} result={result} zoom={zoom} svgRef={svgRef} />
          )}
        </div>
      )}
    </section>
  );
}
