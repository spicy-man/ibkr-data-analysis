import type { RebalanceAction, RebalanceStepMode } from "../../server/src/engine/rebalance";

export interface DraftRebalanceStep {
  readonly id: string;
  readonly action: RebalanceAction;
  readonly isNewPosition: boolean;
  readonly conid: string;
  readonly symbol: string;
  readonly mode: RebalanceStepMode;
  readonly valueText: string;
  readonly priceText: string;
  readonly feeText: string;
  readonly fractional: boolean;
  readonly note: string;
}

export interface RebalancePlanDraft {
  readonly id: string;
  readonly name: string;
  readonly updatedAt: string;
  readonly initialCashText: string;
  readonly steps: readonly DraftRebalanceStep[];
}

export interface RebalanceStoreState {
  readonly ledgerId: string;
  readonly plans: readonly RebalancePlanDraft[];
  readonly activePlanId: string;
}

const STORAGE_PREFIX = "ibkr_rebalance_plans_v1:";

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function createEmptyPlan(name = "默认调仓方案"): RebalancePlanDraft {
  return {
    id: makeId("plan"),
    name,
    updatedAt: new Date().toISOString(),
    initialCashText: "0",
    steps: [],
  };
}

function storageKey(ledgerId: string): string {
  return `${STORAGE_PREFIX}${ledgerId || "default"}`;
}

function loadLedgerPlans(ledgerId: string): RebalanceStoreState {
  const fallback = createEmptyPlan();
  if (typeof window === "undefined") {
    return { ledgerId, plans: [fallback], activePlanId: fallback.id };
  }
  try {
    const raw = window.localStorage.getItem(storageKey(ledgerId));
    if (!raw) {
      return { ledgerId, plans: [fallback], activePlanId: fallback.id };
    }
    const parsed = JSON.parse(raw) as { plans?: unknown; activePlanId?: unknown };
    if (!Array.isArray(parsed.plans) || parsed.plans.length === 0) {
      return { ledgerId, plans: [fallback], activePlanId: fallback.id };
    }
    const plans = parsed.plans
      .filter((item): item is RebalancePlanDraft => Boolean(item && typeof item === "object" && "id" in item))
      .map((item) => ({
        id: String(item.id),
        name: typeof item.name === "string" && item.name.trim() ? item.name : "未命名方案",
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        initialCashText: typeof item.initialCashText === "string" ? item.initialCashText : "0",
        steps: Array.isArray(item.steps)
          ? item.steps.map((s) => ({
              id: typeof s.id === "string" ? s.id : makeId("step"),
              action: s.action === "sell" ? ("sell" as const) : ("buy" as const),
              isNewPosition: Boolean(s.isNewPosition),
              conid: typeof s.conid === "string" ? s.conid : "",
              symbol: typeof s.symbol === "string" ? s.symbol : "",
              mode:
                s.mode === "amount" || s.mode === "targetCost" || s.mode === "shares"
                  ? s.mode
                  : ("shares" as const),
              valueText: typeof s.valueText === "string" ? s.valueText : "",
              priceText: typeof s.priceText === "string" ? s.priceText : "",
              feeText: typeof s.feeText === "string" ? s.feeText : "0",
              fractional: Boolean(s.fractional),
              note: typeof s.note === "string" ? s.note : "",
            }))
          : [],
      }));
    if (plans.length === 0) {
      return { ledgerId, plans: [fallback], activePlanId: fallback.id };
    }
    const activePlanId =
      typeof parsed.activePlanId === "string" && plans.some((p) => p.id === parsed.activePlanId)
        ? parsed.activePlanId
        : plans[0]!.id;
    return { ledgerId, plans, activePlanId };
  } catch {
    return { ledgerId, plans: [fallback], activePlanId: fallback.id };
  }
}

function persistState(next: RebalanceStoreState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(next.ledgerId),
      JSON.stringify({ plans: next.plans, activePlanId: next.activePlanId }),
    );
  } catch {
    // Ignore storage quota errors so planning stays usable.
  }
}

let state: RebalanceStoreState = loadLedgerPlans("default");
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function commit(next: RebalanceStoreState): void {
  state = next;
  persistState(next);
  emit();
}

function updateActivePlan(updater: (plan: RebalancePlanDraft) => RebalancePlanDraft): void {
  const now = new Date().toISOString();
  const plans = state.plans.map((p) =>
    p.id === state.activePlanId ? { ...updater(p), updatedAt: now } : p,
  );
  commit({ ...state, plans });
}

export const rebalanceStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): RebalanceStoreState {
    return state;
  },

  ensureLedger(ledgerId: string): void {
    const normalized = ledgerId || "default";
    if (state.ledgerId === normalized) return;
    state = loadLedgerPlans(normalized);
    emit();
  },

  selectPlan(planId: string): void {
    if (!state.plans.some((p) => p.id === planId)) return;
    commit({ ...state, activePlanId: planId });
  },

  createPlan(name?: string): void {
    const nextIndex = state.plans.length + 1;
    const plan = createEmptyPlan(name?.trim() || `调仓方案 ${nextIndex}`);
    commit({
      ...state,
      plans: [plan, ...state.plans],
      activePlanId: plan.id,
    });
  },

  duplicateActivePlan(): void {
    const current = state.plans.find((p) => p.id === state.activePlanId);
    if (!current) return;
    const copy: RebalancePlanDraft = {
      ...current,
      id: makeId("plan"),
      name: `${current.name} (副本)`,
      updatedAt: new Date().toISOString(),
      steps: current.steps.map((s) => ({ ...s, id: makeId("step") })),
    };
    commit({
      ...state,
      plans: [copy, ...state.plans],
      activePlanId: copy.id,
    });
  },

  deleteActivePlan(): void {
    if (state.plans.length <= 1) {
      const fresh = createEmptyPlan();
      commit({ ...state, plans: [fresh], activePlanId: fresh.id });
      return;
    }
    const remaining = state.plans.filter((p) => p.id !== state.activePlanId);
    commit({
      ...state,
      plans: remaining,
      activePlanId: remaining[0]!.id,
    });
  },

  renameActivePlan(name: string): void {
    updateActivePlan((p) => ({ ...p, name }));
  },

  setInitialCash(initialCashText: string): void {
    updateActivePlan((p) => ({ ...p, initialCashText }));
  },

  clearSteps(): void {
    updateActivePlan((p) => ({ ...p, steps: [] }));
  },

  addStep(step: Omit<DraftRebalanceStep, "id">): void {
    const created: DraftRebalanceStep = { ...step, id: makeId("step") };
    updateActivePlan((p) => ({ ...p, steps: [...p.steps, created] }));
  },

  updateStep(stepId: string, patch: Partial<Omit<DraftRebalanceStep, "id">>): void {
    updateActivePlan((p) => ({
      ...p,
      steps: p.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    }));
  },

  removeStep(stepId: string): void {
    updateActivePlan((p) => ({
      ...p,
      steps: p.steps.filter((s) => s.id !== stepId),
    }));
  },

  moveStep(stepId: string, direction: "up" | "down"): void {
    updateActivePlan((p) => {
      const idx = p.steps.findIndex((s) => s.id === stepId);
      if (idx < 0) return p;
      const targetIdx = direction === "up" ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= p.steps.length) return p;
      const next = [...p.steps];
      const [item] = next.splice(idx, 1);
      next.splice(targetIdx, 0, item!);
      return { ...p, steps: next };
    });
  },
};
