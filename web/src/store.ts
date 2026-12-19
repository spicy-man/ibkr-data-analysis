import type {
  DailyCalendarEntry,
  ImportRecord,
  ImportSummary,
  PortfolioSummary,
  SymbolLedgerEvent,
} from "../../shared/src/types";

export type ActiveTab = "open" | "closed" | "calendar" | "imports";

export interface DashboardState {
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly importing: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly hasFlexCredentials: boolean;
  readonly cutoffDate: string;
  readonly activeTab: ActiveTab;
  readonly portfolio: PortfolioSummary | null;
  readonly calendar: readonly DailyCalendarEntry[];
  readonly imports: readonly ImportRecord[];
  readonly selectedConid: string | null;
  readonly selectedSymbol: string | null;
  readonly ledgerLoading: boolean;
  readonly ledgerEvents: readonly SymbolLedgerEvent[];
}

const initialState: DashboardState = {
  loading: true,
  syncing: false,
  importing: false,
  error: null,
  notice: null,
  hasFlexCredentials: false,
  cutoffDate: "",
  activeTab: "open",
  portfolio: null,
  calendar: [],
  imports: [],
  selectedConid: null,
  selectedSymbol: null,
  ledgerLoading: false,
  ledgerEvents: [],
};

let state: DashboardState = initialState;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function patch(partial: Partial<DashboardState>): void {
  state = { ...state, ...partial };
  emit();
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  const body = (await resp.json()) as T & { error?: string };
  if (!resp.ok) {
    throw new Error(body.error ?? `HTTP ${resp.status}`);
  }
  return body;
}

export const dashboardStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): DashboardState {
    return state;
  },

  setTab(tab: ActiveTab): void {
    patch({ activeTab: tab });
  },

  clearNotice(): void {
    patch({ notice: null, error: null });
  },

  closeLedger(): void {
    patch({ selectedConid: null, selectedSymbol: null, ledgerEvents: [], ledgerLoading: false });
  },

  async loadInitial(): Promise<void> {
    patch({ loading: true, error: null });
    try {
      const [health, settings] = await Promise.all([
        fetchJson<{ hasFlexCredentials: boolean }>("/api/health"),
        fetchJson<{ cutoffDate: string | null }>("/api/settings"),
      ]);
      const cutoffDate = settings.cutoffDate ?? "";
      patch({
        hasFlexCredentials: health.hasFlexCredentials,
        cutoffDate,
      });
      await this.refreshData(cutoffDate);
    } catch (err) {
      patch({
        loading: false,
        error: err instanceof Error ? err.message : "加载失败",
      });
    }
  },

  async refreshData(cutoffOverride?: string): Promise<void> {
    const cutoff = cutoffOverride ?? state.cutoffDate;
    const qs = cutoff ? `?cutoffDate=${encodeURIComponent(cutoff)}` : "";
    try {
      const [portfolio, calendarResp, importsResp] = await Promise.all([
        fetchJson<PortfolioSummary>(`/api/portfolio${qs}`),
        fetchJson<{ entries: DailyCalendarEntry[] }>(`/api/calendar${qs}`),
        fetchJson<{ imports: ImportRecord[] }>("/api/imports"),
      ]);
      patch({
        loading: false,
        portfolio,
        calendar: calendarResp.entries,
        imports: importsResp.imports,
        error: null,
      });
    } catch (err) {
      patch({
        loading: false,
        error: err instanceof Error ? err.message : "刷新数据失败",
      });
    }
  },

  async updateCutoffDate(nextDate: string): Promise<void> {
    patch({ cutoffDate: nextDate, loading: true, error: null, notice: null });
    try {
      await fetchJson<{ cutoffDate: string | null }>("/api/settings/cutoff-date", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cutoffDate: nextDate || null }),
      });
      await this.refreshData(nextDate);
      if (state.selectedConid && state.selectedSymbol) {
        await this.openLedger(state.selectedConid, state.selectedSymbol);
      }
      patch({
        notice: nextDate
          ? `已切换起始计算日为 ${nextDate} 并重算全部摊薄成本`
          : "已清除起始日期限制，统计全部历史流水",
      });
    } catch (err) {
      patch({
        loading: false,
        error: err instanceof Error ? err.message : "更新起始日期失败",
      });
    }
  },

  async openLedger(underlyingConid: string, underlyingSymbol: string): Promise<void> {
    patch({
      selectedConid: underlyingConid,
      selectedSymbol: underlyingSymbol,
      ledgerLoading: true,
      ledgerEvents: [],
      error: null,
    });
    const qs = state.cutoffDate ? `?cutoffDate=${encodeURIComponent(state.cutoffDate)}` : "";
    try {
      const resp = await fetchJson<{ events: SymbolLedgerEvent[] }>(
        `/api/symbols/${encodeURIComponent(underlyingConid)}/ledger${qs}`,
      );
      patch({ ledgerLoading: false, ledgerEvents: resp.events });
    } catch (err) {
      patch({
        ledgerLoading: false,
        error: err instanceof Error ? err.message : "加载标的下钻流水失败",
      });
    }
  },

  async importXmlFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    patch({ importing: true, error: null, notice: null });
    let insertedTrades = 0;
    let insertedCash = 0;
    let skippedDup = 0;
    try {
      for (const file of Array.from(files)) {
        const xmlText = await file.text();
        const summary = await fetchJson<ImportSummary>("/api/imports/xml", {
          method: "POST",
          headers: { "Content-Type": "application/xml" },
          body: xmlText,
        });
        if (summary.alreadyImported) skippedDup += 1;
        insertedTrades += summary.tradesInserted;
        insertedCash += summary.cashTxInserted;
      }
      await this.refreshData();
      patch({
        importing: false,
        notice: `导入完成：新增成交 ${insertedTrades} 笔、现金流水 ${insertedCash} 笔（跳过重复文件 ${skippedDup} 份）`,
      });
    } catch (err) {
      patch({
        importing: false,
        error: err instanceof Error ? err.message : "导入 XML 失败",
      });
    }
  },

  async saveFlexCredentials(token: string, queryId: string): Promise<void> {
    try {
      await fetchJson("/api/settings/flex-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, queryId }),
      });
      patch({ hasFlexCredentials: true, error: null, notice: "Flex 凭证已保存到本地 .env" });
    } catch (err) {
      patch({ error: err instanceof Error ? err.message : "保存失败" });
    }
  },

  async syncFlex(): Promise<void> {
    patch({ syncing: true, error: null, notice: null });
    try {
      const summary = await fetchJson<ImportSummary>("/api/sync/flex", { method: "POST" });
      await this.refreshData();
      patch({
        syncing: false,
        notice: summary.alreadyImported
          ? "Flex 同步完成：无新增报文（幂等跳过）"
          : `Flex 同步完成：新增成交 ${summary.tradesInserted} 笔、现金流水 ${summary.cashTxInserted} 笔`,
      });
    } catch (err) {
      patch({
        syncing: false,
        error: err instanceof Error ? err.message : "Flex 同步失败",
      });
    }
  },
};
