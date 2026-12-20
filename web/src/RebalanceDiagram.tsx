import { useCallback, useRef, useState, type ReactNode } from "react";
import type {
  RebalanceFlowNode,
  RebalancePlanResult,
  RebalanceStepResult,
} from "../../server/src/engine/rebalance";
import { ZERO, type ScaledDecimal } from "../../server/src/money";
import { lev2, money2, pct1, qty2, signedLev2, signedMoney2 } from "./format";

export type DiagramMode = "sankey" | "timeline";

const MIN_DIAGRAM_WIDTH = 560;
const SVG_FONT_FAMILY =
  '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

const NODE_COLORS: Record<
  RebalanceFlowNode["kind"],
  { fill: string; stroke: string; accent: string; ribbon: string }
> = {
  sell: { fill: "#fff7ed", stroke: "#fdba74", accent: "#c2410c", ribbon: "#fb923c" },
  cash: { fill: "#f0fdf4", stroke: "#86efac", accent: "#15803d", ribbon: "#4ade80" },
  deficit: { fill: "#fef2f2", stroke: "#fca5a5", accent: "#b91c1c", ribbon: "#f87171" },
  buy: { fill: "#eff6ff", stroke: "#93c5fd", accent: "#0a63b8", ribbon: "#3b82f6" },
  remaining: { fill: "#f8fafc", stroke: "#cbd5e1", accent: "#475569", ribbon: "#94a3b8" },
};

function unitCostTransition(before: ScaledDecimal | null, after: ScaledDecimal | null): string {
  if (before === null && after === null) return "无持仓";
  if (before === null) return `新仓 ${money2(after)}`;
  if (after === null) return `${money2(before)} → 清仓`;
  return `${money2(before)} → ${money2(after)}`;
}

function recoveryTransition(
  before: ScaledDecimal | null,
  after: ScaledDecimal | null,
): { text: string; color: string } | null {
  if (before === null && after === null) return null;
  const bPos = before !== null && before > ZERO;
  if (after === null) {
    return { text: bPos ? `原需涨 +${pct1(before)} → 已清仓` : "已清仓", color: "#64748b" };
  }
  const aPos = after > ZERO;
  if (bPos && aPos) return { text: `回本 +${pct1(before)} → +${pct1(after)}`, color: "#b45309" };
  if (bPos) return { text: `回本 +${pct1(before)} → 已回本`, color: "#15803d" };
  if (aPos) return { text: `回本需涨 +${pct1(after)}`, color: "#b45309" };
  return { text: "当前已回本", color: "#15803d" };
}

function navWeightTransition(before: ScaledDecimal | null, after: ScaledDecimal | null): string | null {
  return before !== null && after !== null ? `NAV ${pct1(before)} → ${pct1(after)}` : null;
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
  const scale = poolHeight / (rawHeights.reduce((acc, h) => acc + h, 0) || 1);

  let cursorY = topY;
  let bandCursor = poolTopY;
  return nodes.map((node, idx) => {
    const bandStart = bandCursor;
    const bandEnd = idx === nodes.length - 1 ? poolTopY + poolHeight : bandCursor + rawHeights[idx]! * scale;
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

function ribbonPath(x1: number, y1Top: number, y1Bot: number, x2: number, y2Top: number, y2Bot: number): string {
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1Top} C ${mx} ${y1Top}, ${mx} ${y2Top}, ${x2} ${y2Top} L ${x2} ${y2Bot} C ${mx} ${y2Bot}, ${mx} ${y1Bot}, ${x1} ${y1Bot} Z`;
}

function buildTextChecklist(planName: string, result: RebalancePlanResult): string {
  const lines = [
    `# 调仓计划：${planName}`,
    `总仓位：${money2(result.totalBeforeMarketValue)} → ${money2(result.totalAfterMarketValue)}（${signedMoney2(result.marketValueDelta)}）` +
      (result.beforeLeverage !== null
        ? ` | 杠杆率：${lev2(result.beforeLeverage)} (${pct1(result.beforeNavWeightPercent)}) → ${lev2(result.afterLeverage)} (${pct1(result.afterNavWeightPercent)})，变动 ${signedLev2(result.leverageDelta)}`
        : ""),
    `资金池：初始 ${money2(result.cash.initialCash)} | 卖出释放 ${money2(result.cash.totalReleased)} | 买入投入 ${money2(result.cash.totalDeployed)} | 最终结余 ${signedMoney2(result.cash.endingCash)}`,
  ];
  if (result.cash.peakDeficit > ZERO) {
    lines.push(`⚠ 执行过程中峰值资金缺口：${money2(result.cash.peakDeficit)}`);
  }
  lines.push("", "## 执行步骤");
  for (const step of result.steps) {
    if (step.error) {
      lines.push(`${step.index + 1}. [异常] ${step.symbol || "未指定标的"}: ${step.error}`);
      continue;
    }
    const absQty = step.deltaShares < ZERO ? -step.deltaShares : step.deltaShares;
    lines.push(
      `${step.index + 1}. ${step.action === "sell" ? "卖出" : "买入"} ${step.symbol} ${qty2(absQty)} 股 @ ${money2(step.price)}（现金流 ${signedMoney2(step.cashFlow)}，摊薄单价 ${unitCostTransition(step.beforeUnitCost, step.afterUnitCost)}，步后资金池 ${money2(step.cashPoolAfter)}）${step.note ? ` — ${step.note}` : ""}`,
    );
  }
  const touched = result.positions.filter((p) => p.touched);
  if (touched.length > 0) {
    lines.push("", "## 调仓后标的汇总");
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

function ExposureBox({
  x,
  y,
  w,
  stroke,
  label,
  value,
  rightText,
  rightFill,
}: {
  x: number;
  y: number;
  w: number;
  stroke: string;
  label: string;
  value: string;
  rightText: string;
  rightFill: string;
}) {
  return (
    <>
      <rect x={x} y={y} width={w} height={44} rx="8" fill="#f8fafc" stroke={stroke} strokeWidth="1" />
      <text x={x + 12} y={y + 17} fontSize="12" fontWeight="600" fill="#64748b">{label}</text>
      <text x={x + 12} y={y + 34} fontSize="14" fontWeight="600" fill="#1e293b">{value}</text>
      <text x={x + w - 12} y={y + 33} textAnchor="end" fontSize="12" fontWeight="600" fill={rightFill}>
        {rightText}
      </text>
    </>
  );
}

function ExposureBanner({ width, y, result }: { width: number; y: number; result: RebalancePlanResult }) {
  const padX = 20;
  const arrowGap = 34;
  const boxW = (width - padX * 2 - arrowGap) / 2;
  const hasNav = result.beforeLeverage !== null && result.afterLeverage !== null;
  const levUp = result.leverageDelta !== null && result.leverageDelta > ZERO;
  const levDown = result.leverageDelta !== null && result.leverageDelta < ZERO;
  return (
    <g>
      <ExposureBox
        x={padX}
        y={y}
        w={boxW}
        stroke="#e2e8f0"
        label={`调仓前总仓位${hasNav ? ` · 净清算 ${money2(result.totalNav!)}` : ""}`}
        value={money2(result.totalBeforeMarketValue)}
        rightText={hasNav ? `杠杆 ${lev2(result.beforeLeverage)}（${pct1(result.beforeNavWeightPercent)}）` : "未同步 NAV"}
        rightFill="#334155"
      />
      <text x={padX + boxW + arrowGap / 2} y={y + 27} textAnchor="middle" fontSize="14" fontWeight="600" fill="#94a3b8">
        →
      </text>
      <ExposureBox
        x={padX + boxW + arrowGap}
        y={y}
        w={boxW}
        stroke={levUp ? "#fdba74" : levDown ? "#86efac" : "#bfdbfe"}
        label={`调仓后总仓位（${signedMoney2(result.marketValueDelta)}）`}
        value={money2(result.totalAfterMarketValue)}
        rightText={
          hasNav
            ? `杠杆 ${lev2(result.afterLeverage)}（${pct1(result.afterNavWeightPercent)} · ${signedLev2(result.leverageDelta)}）`
            : "未同步 NAV"
        }
        rightFill={levUp ? "#c2410c" : levDown ? "#15803d" : "#0a63b8"}
      />
    </g>
  );
}

function DiagramShell({
  width,
  height,
  zoomPercent,
  svgRef,
  ariaLabel,
  title,
  subtitle,
  rightTag,
  result,
  defs,
  children,
}: {
  width: number;
  height: number;
  zoomPercent: number;
  svgRef: React.RefObject<SVGSVGElement | null>;
  ariaLabel: string;
  title: string;
  subtitle: string;
  rightTag?: string;
  result: RebalancePlanResult;
  defs?: ReactNode;
  children: ReactNode;
}) {
  return (
    <svg
      ref={svgRef}
      className="rebal-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      xmlns="http://www.w3.org/2000/svg"
      style={{
        fontFamily: SVG_FONT_FAMILY,
        fontVariantNumeric: "tabular-nums",
        width: `max(${zoomPercent}%, ${MIN_DIAGRAM_WIDTH * zoomPercent / 100}px)`,
      }}
      role="img"
      aria-label={ariaLabel}
    >
      {defs}
      <rect x="0" y="0" width={width} height={height} rx="12" fill="#ffffff" />
      <text x="20" y="24" fontSize="14" fontWeight="600" fill="#1f2937">{title}</text>
      <text x="20" y="40" fontSize="12" fill="#64748b">{subtitle}</text>
      {rightTag && (
        <text x={width - 20} y="24" textAnchor="end" fontSize="12" fontWeight="600" fill="#94a3b8">
          {rightTag}
        </text>
      )}
      <ExposureBanner width={width} y={48} result={result} />
      <line x1="20" y1={104} x2={width - 20} y2={104} stroke="#e2e8f0" strokeWidth="1" />
      {children}
    </svg>
  );
}

function FlowCard({ item, x, cardW, side }: { item: PositionedNode; x: number; cardW: number; side: "left" | "right" }) {
  const { node } = item;
  const colors = NODE_COLORS[node.kind];
  const isLeft = side === "left";
  const textX = x + (isLeft ? 12 : 10);
  const rightEdge = x + cardW - (isLeft ? 10 : 12);
  const isTrade = node.kind === "sell" || node.kind === "buy";

  const title = truncateText(
    node.kind === "sell"
      ? `卖 ${node.label}`
      : node.kind === "buy"
        ? `买 ${node.label}${node.isNewPosition ? " (新)" : ""}`
        : node.label,
    18,
  );
  const subtitle = truncateText(
    node.kind === "sell"
      ? `减 ${qty2(node.shares ?? ZERO)} 股 · ${unitCostTransition(node.beforeUnitCost, node.afterUnitCost)}`
      : node.kind === "buy"
        ? `买 ${qty2(node.shares ?? ZERO)} 股 · ${unitCostTransition(node.beforeUnitCost, node.afterUnitCost)}`
        : node.kind === "cash"
          ? "账户可用现金 / 计划追加"
          : node.kind === "deficit"
            ? "买入超出资金池（融资/补金）"
            : "调仓完成后留在资金池",
    44,
  );
  const rec = isTrade ? recoveryTransition(node.beforeRecoveryPercent, node.afterRecoveryPercent) : null;
  const nav = isTrade ? navWeightTransition(node.beforeNavWeightPercent, node.afterNavWeightPercent) : null;

  return (
    <g>
      <rect x={x} y={item.y} width={cardW} height={item.height} rx="8" fill={colors.fill} stroke={colors.stroke} strokeWidth="1" />
      <rect x={isLeft ? x : x + cardW - 4} y={item.y} width="4" height={item.height} rx="2" fill={colors.accent} />
      <text x={textX} y={item.y + (isTrade ? 20 : 27)} fontSize="14" fontWeight="600" fill="#1f2937">{title}</text>
      <text x={rightEdge} y={item.y + (isTrade ? 20 : 27)} textAnchor="end" fontSize="14" fontWeight="600" fill={colors.accent}>
        {isLeft ? `+${money2(node.amount)}` : money2(node.amount)}
      </text>
      <text x={textX} y={item.y + (isTrade ? 38 : 46)} fontSize="12" fill="#475569">{subtitle}</text>
      {rec && (
        <text x={textX} y={item.y + 54} fontSize="12" fontWeight="600" fill={rec.color}>
          {truncateText(rec.text, nav ? 30 : 44)}
        </text>
      )}
      {nav && (
        <text x={rightEdge} y={item.y + 54} textAnchor="end" fontSize="12" fontWeight="600" fill="#475569">
          {nav}
        </text>
      )}
    </g>
  );
}

function SankeySvg({
  width,
  planName,
  result,
  zoomPercent,
  svgRef,
}: {
  width: number;
  planName: string;
  result: RebalancePlanResult;
  zoomPercent: number;
  svgRef: React.RefObject<SVGSVGElement | null>;
}) {
  const cardH = 64;
  const gap = 10;
  const maxRows = Math.max(result.flowSources.length, result.flowTargets.length, 1);
  const contentH = Math.max(114, maxRows * cardH + Math.max(0, maxRows - 1) * gap);
  const topBase = 118;
  const height = topBase + contentH + 18;

  const leftX = 20;
  const cardW = Math.min(342, Math.round(width * 0.35));
  const poolW = Math.min(128, Math.round(width * 0.15));
  const poolX = (width - poolW) / 2;
  const rightX = width - 20 - cardW;
  const colH = (n: number) => n * cardH + Math.max(0, n - 1) * gap;
  const poolHeight = Math.max(88, Math.min(contentH, maxRows * 46));
  const poolTopY = topBase + (contentH - poolHeight) / 2;

  const sources = layoutColumn(
    result.flowSources,
    result.totalFlowVolume,
    topBase + (contentH - colH(result.flowSources.length)) / 2,
    poolTopY,
    poolHeight,
    cardH,
    gap,
  );
  const targets = layoutColumn(
    result.flowTargets,
    result.totalFlowVolume,
    topBase + (contentH - colH(result.flowTargets.length)) / 2,
    poolTopY,
    poolHeight,
    cardH,
    gap,
  );

  const renderRibbon = (item: PositionedNode, side: "left" | "right") => {
    const halfBand = Math.min(16, Math.max(2.5, (item.bandEnd - item.bandStart) / 2));
    const d =
      side === "left"
        ? ribbonPath(leftX + cardW, item.centerY - halfBand, item.centerY + halfBand, poolX, item.bandStart, item.bandEnd)
        : ribbonPath(poolX + poolW, item.bandStart, item.bandEnd, rightX, item.centerY - halfBand, item.centerY + halfBand);
    return <path key={`rib-${side}-${item.node.id}`} d={d} fill={NODE_COLORS[item.node.kind].ribbon} fillOpacity="0.26" />;
  };

  return (
    <DiagramShell
      width={width}
      height={height}
      zoomPercent={zoomPercent}
      svgRef={svgRef}
      ariaLabel={`调仓资金流向计划图：${planName}`}
      title={`${truncateText(planName || "调仓计划图", 30)} · 资金流向与摊薄单价`}
      subtitle={
        `卖出释放 ${money2(result.cash.totalReleased)} · 买入投入 ${money2(result.cash.totalDeployed)} · 结余 ${signedMoney2(result.cash.endingCash)}` +
        (result.cash.peakDeficit > ZERO ? ` · 过程峰值缺口 ${money2(result.cash.peakDeficit)}` : "")
      }
      rightTag="资金来源 → 资金池 → 资金去向"
      result={result}
    >
      {sources.map((item) => renderRibbon(item, "left"))}
      {targets.map((item) => renderRibbon(item, "right"))}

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
      <text x={poolX + poolW / 2} y={poolTopY + poolHeight / 2 - 11} textAnchor="middle" fontSize="12" fontWeight="600" fill="#0a63b8">
        调仓资金池
      </text>
      <text x={poolX + poolW / 2} y={poolTopY + poolHeight / 2 + 8} textAnchor="middle" fontSize="14" fontWeight="600" fill="#1e293b">
        {money2(result.totalFlowVolume)}
      </text>
      <text x={poolX + poolW / 2} y={poolTopY + poolHeight / 2 + 23} textAnchor="middle" fontSize="12" fill="#64748b">
        {result.validStepCount} 步有效操作
      </text>

      {sources.map((item) => <FlowCard key={`src-${item.node.id}`} item={item} x={leftX} cardW={cardW} side="left" />)}
      {targets.map((item) => <FlowCard key={`tgt-${item.node.id}`} item={item} x={rightX} cardW={cardW} side="right" />)}
    </DiagramShell>
  );
}

function TimelineSvg({
  planName,
  result,
  zoomPercent,
  svgRef,
}: {
  planName: string;
  result: RebalancePlanResult;
  zoomPercent: number;
  svgRef: React.RefObject<SVGSVGElement | null>;
}) {
  const validSteps: RebalanceStepResult[] = result.steps.filter((s) => s.error === null);
  const cols = 3;
  const width = 960;
  const cardW = 288;
  const cardH = 104;
  const gapX = 28;
  const gapY = 16;
  const rows = Math.max(1, Math.ceil(validSteps.length / cols));
  const height = Math.max(220, 120 + rows * cardH + Math.max(0, rows - 1) * gapY + 18);

  return (
    <DiagramShell
      width={width}
      height={height}
      zoomPercent={zoomPercent}
      svgRef={svgRef}
      ariaLabel={`分步调仓执行流程图：${planName}`}
      title={`${truncateText(planName || "调仓计划", 38)} · 分步执行顺序图`}
      subtitle={`初始现金 ${money2(result.cash.initialCash)} → 执行 ${validSteps.length} 步 → 最终结余 ${signedMoney2(result.cash.endingCash)}`}
      result={result}
      defs={
        <defs>
          <marker id="rebal-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" />
          </marker>
        </defs>
      }
    >
      {validSteps.map((step, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = 20 + col * (cardW + gapX);
        const y = 120 + row * (cardH + gapY);
        const isSell = step.action === "sell";
        const colors = NODE_COLORS[isSell ? "sell" : "buy"];
        const absQty = step.deltaShares < ZERO ? -step.deltaShares : step.deltaShares;
        const poolNeg = step.cashPoolAfter < ZERO;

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
            <rect x={x} y={y} width={cardW} height={cardH} rx="8" fill={colors.fill} stroke={colors.stroke} strokeWidth="1" />
            <rect x={x + 10} y={y + 10} width="44" height="18" rx="9" fill={colors.accent} />
            <text x={x + 32} y={y + 22.5} textAnchor="middle" fontSize="12" fontWeight="600" fill="#ffffff">
              Step {idx + 1}
            </text>
            <text x={x + 60} y={y + 23} fontSize="12" fontWeight="600" fill="#1f2937">
              {truncateText(`${isSell ? "卖" : "买"} ${step.symbol}`, 12)}
            </text>
            <text x={x + cardW - 10} y={y + 23} textAnchor="end" fontSize="12" fontWeight="600" fill={colors.accent}>
              {signedMoney2(step.cashFlow)}
            </text>
            <text x={x + 10} y={y + 47} fontSize="12" fill="#334155">
              数量 {qty2(absQty)} 股 · 计划价 {money2(step.price)}
            </text>
            <text x={x + 10} y={y + 66} fontSize="12" fontWeight="600" fill="#1e293b">
              {truncateText(`摊薄：${unitCostTransition(step.beforeUnitCost, step.afterUnitCost)}`, 38)}
            </text>
            <line x1={x + 10} y1={y + 77} x2={x + cardW - 10} y2={y + 77} stroke="#e2e8f0" strokeWidth="1" />
            <text x={x + 10} y={y + 93} fontSize="12" fontWeight="600" fill={poolNeg ? "#b91c1c" : "#15803d"}>
              步后资金池：{money2(step.cashPoolAfter)}{poolNeg ? "（缺口）" : ""}
            </text>
          </g>
        );
      })}
    </DiagramShell>
  );
}

function downloadHref(href: string, filename: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
}

export function RebalanceDiagram({
  planName,
  result,
  aside,
}: {
  planName: string;
  result: RebalancePlanResult;
  aside?: ReactNode;
}) {
  const [diagramMode, setDiagramMode] = useState<DiagramMode>("sankey");
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [feedback, setFeedback] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  // 宽屏把多余空间分给流带，缩放按钮只改变显示比例。
  const [flowWidth, setFlowWidth] = useState(960);
  const observeDiagram = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setFlowWidth(Math.max(760, Math.round(entry.contentRect.width)));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const hasFlow = result.validStepCount > 0 && result.totalFlowVolume > ZERO;
  const safeFileBase = (planName.trim() || "rebalance-plan").replace(/[^\w\u4e00-\u9fa5-]+/g, "_");
  const adjustZoom = (delta: number) => setZoomPercent((prev) => Math.max(60, Math.min(160, prev + delta)));

  function flashFeedback(message: string) {
    setFeedback(message);
    setTimeout(() => setFeedback(null), 2500);
  }

  function createSvgBlobUrl(svg: SVGSVGElement): string {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.style.removeProperty("width");
    return URL.createObjectURL(
      new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml;charset=utf-8" }),
    );
  }

  function exportSvg() {
    const svg = svgRef.current;
    if (!svg) return;
    const url = createSvgBlobUrl(svg);
    downloadHref(url, `${safeFileBase}-${diagramMode}.svg`);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportPng() {
    const svg = svgRef.current;
    if (!svg) return;
    const width = svg.viewBox.baseVal.width || 960;
    const height = svg.viewBox.baseVal.height || 300;
    const scale = 2;
    const url = createSvgBlobUrl(svg);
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
        downloadHref(canvas.toDataURL("image/png"), `${safeFileBase}-${diagramMode}.png`);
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
    try {
      await navigator.clipboard.writeText(buildTextChecklist(planName || "调仓计划", result));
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
          <p className="subtitle">包含调仓前后总仓位与杠杆率变化、资金流向及各标的摊薄单价变化</p>
        </div>
        <div className="rebal-diagram-controls">
          <div className="rebal-seg" role="tablist" aria-label="计划图视图">
            {(["sankey", "timeline"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={diagramMode === mode}
                className={diagramMode === mode ? "active" : ""}
                onClick={() => setDiagramMode(mode)}
              >
                {mode === "sankey" ? "资金流向图" : "分步执行图"}
              </button>
            ))}
          </div>
          <div className="rebal-zoom" role="group" aria-label="计划图缩放">
            <button type="button" disabled={!hasFlow || zoomPercent <= 60} title="缩小" onClick={() => adjustZoom(-10)}>
              −
            </button>
            <button type="button" className="rebal-zoom-val" disabled={!hasFlow} title="点击重置为 100%" onClick={() => setZoomPercent(100)}>
              {zoomPercent}%
            </button>
            <button type="button" disabled={!hasFlow || zoomPercent >= 160} title="放大" onClick={() => adjustZoom(10)}>
              +
            </button>
          </div>
          <button type="button" className="btn" disabled={!hasFlow} onClick={exportPng}>导出 PNG</button>
          <button type="button" className="btn" disabled={!hasFlow} onClick={exportSvg}>导出 SVG</button>
          <button type="button" className="btn" disabled={result.validStepCount === 0} onClick={() => void copyChecklist()}>
            {feedback ?? "复制清单"}
          </button>
        </div>
      </div>

      <div className={aside ? "rebal-diagram-body has-aside" : "rebal-diagram-body"}>
        {!hasFlow ? (
          <div className="rebal-empty-diagram">
            <p>在上方添加至少一条有效的卖出或买入步骤，这里会自动生成可导出的调仓计划图。</p>
          </div>
        ) : (
          <div className="rebal-svg-wrap" ref={observeDiagram}>
            {diagramMode === "sankey" ? (
              <SankeySvg width={flowWidth} planName={planName} result={result} zoomPercent={zoomPercent} svgRef={svgRef} />
            ) : (
              <TimelineSvg planName={planName} result={result} zoomPercent={zoomPercent} svgRef={svgRef} />
            )}
          </div>
        )}
        {aside}
      </div>
    </section>
  );
}
