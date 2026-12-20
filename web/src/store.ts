import type {
  DailyCalendarEntry,
  FlexPurpose,
  FlexStatus,
  ImportRecord,
  RecoveryDashboard,
  ImportSummary,
  ImportPreview,
  PendingImportPreview,
  PortfolioSummary,
  Reconciliation,
  SymbolLedgerEvent,
} from "../../shared/src/types.js";

export type ActiveTab = "open" | "closed" | "calendar" | "imports";

export interface DashboardState extends FlexStatus {
  readonly savingPurpose: FlexPurpose | null;
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly deleting: boolean;
  readonly importing: boolean;
  readonly previewQueue: readonly PendingImportPreview[];
  readonly confirming: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly cutoffDate: string;
  readonly activeTab: ActiveTab;
  readonly portfolio: (PortfolioSummary & Partial<Pick<RecoveryDashboard, "recovery">>) | null;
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
  deleting: false,
  importing: false,
  previewQueue: [],
  confirming: false,
  error: null,
  notice: null,
  hasFlexCredentials: false,
  hasNavCredentials: false,
  savingPurpose: null,
  flexCooldownUntil: null,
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

let refreshId = 0;
let ledgerRequest = 0;
let credentialRevision = 0;
let cooldownTimer: ReturnType<typeof setTimeout> | undefined;

function patch(partial: Partial<DashboardState>): void {
  if ("flexCooldownUntil" in partial) {
    clearTimeout(cooldownTimer);
    if (partial.flexCooldownUntil) {
      const delay = Date.parse(partial.flexCooldownUntil) - Date.now();
      cooldownTimer = setTimeout(() => patch({ flexCooldownUntil: null }), Math.max(0, delay));
    }
  }
  state = { ...state, ...partial };
  emit();
}

let ledgerSession = "";

export function bindLedgerSession(token: string) {
  if (!token || ledgerSession) throw new Error("请刷新页面重新选择账本");
  ledgerSession = token;
}

function request(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (ledgerSession) headers.set("X-Ledger-Session", ledgerSession);
  return fetch(url, { ...init, headers });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await request(url, init);
  const body = (await resp.json()) as T & { error?: string };
  if (!resp.ok) {
    throw new Error(body.error ?? `HTTP ${resp.status}`);
  }
  return body;
}

export const dashboardStore = {
  previewRecovery(cutoffDate: string | null) {
    return fetchJson<RecoveryDashboard>("/api/recovery-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cutoffDate }),
    });
  },
  reconcile(confirm?: string) {
    return fetchJson<Reconciliation>("/api/reconciliation", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm }),
    });
  },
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
    ++ledgerRequest;
    patch({ selectedConid: null, selectedSymbol: null, ledgerEvents: [], ledgerLoading: false });
  },

  async loadInitial(): Promise<void> {
    patch({ loading: true, error: null });
    try {
      const revision = credentialRevision;
      const [health, settings] = await Promise.all([
        fetchJson<FlexStatus>("/api/health"),
        fetchJson<{ cutoffDate: string | null }>("/api/settings"),
      ]);
      const cutoffDate = settings.cutoffDate ?? "";
      patch({
        ...(revision === credentialRevision && {
          hasFlexCredentials: health.hasFlexCredentials,
          hasNavCredentials: health.hasNavCredentials,
          flexCooldownUntil: health.flexCooldownUntil,
        }),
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

  async validateSimulation(underlyingConid: string, kind: "single" | "batches") {
    const portfolio = state.portfolio;
    if (!portfolio?.version || portfolio.recovery) return false;
    try {
      const result = await fetchJson<{ version: string }>("/api/simulation-basis", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlyingConid, version: portfolio.version, kind }),
      });
      if (result.version !== portfolio.version) throw new Error("推演版本已过期");
      return state.portfolio === portfolio;
    } catch (error) {
      if (state.portfolio === portfolio) patch({ portfolio: null, calendar: [],
        error: error instanceof Error ? error.message : "推演校验失败，请刷新" });
      return false;
    }
  },

  async refreshData(cutoffOverride?: string): Promise<void> {
    const id = ++refreshId;
    this.closeLedger();
    const wasRecovered = !!state.portfolio?.recovery;
    patch({ portfolio: null, imports: [], calendar: [], loading: true, error: null,
      notice: wasRecovered ? null : state.notice });
    const cutoff = cutoffOverride ?? state.cutoffDate;
    const qs = cutoff || wasRecovered ? `?cutoffDate=${encodeURIComponent(cutoff)}` : "";
    try {
      const [portfolioResponse, importsResp] = await Promise.all([
        request(`/api/portfolio${qs}`),
        fetchJson<{ imports: ImportRecord[] }>("/api/imports"),
      ]);
      const body = await portfolioResponse.json() as PortfolioSummary & { error?: string };
      if (id !== refreshId) return;
      if (!portfolioResponse.ok && !(portfolioResponse.status === 409 && body.integrity?.unavailable))
        throw new Error(body.error ?? "持仓加载失败");
      if ((body.cutoffDate ?? "") !== cutoff) throw new Error("统计区间已变化，请刷新");
      if (body.integrity?.legacy) {
        const copy = await this.previewRecovery(cutoff || null);
        if (id !== refreshId) return;
        if (!copy.recovery) throw new Error("本地服务版本过旧，请重启服务并刷新页面");
        if (copy.version !== body.version || copy.cutoffDate !== body.cutoffDate)
          throw new Error("副本版本或统计区间已变化，请刷新");
        patch({ loading: false, portfolio: copy, calendar: copy.recovery.calendar,
          imports: importsResp.imports, error: null });
        return;
      }
      const calendar = await fetchJson<{ entries: DailyCalendarEntry[]; excluded: DailyCalendarEntry[]; version: string }>(
        `/api/calendar${qs}`);
      if (id !== refreshId) return;
      if (body.version !== calendar.version) throw new Error("账本版本已变化，请刷新");
      patch({
        loading: false,
        portfolio: body,
        calendar: [...calendar.entries, ...calendar.excluded.map(e => ({ ...e, excluded: true }))],
        imports: importsResp.imports,
        error: null,
      });
    } catch (err) {
      if (id !== refreshId) return;
      patch({
        loading: false,
        portfolio: null,
        error: err instanceof Error ? err.message : "刷新数据失败",
      });
    }
  },

  async updateCutoffDate(nextDate: string): Promise<void> {
    if (state.loading || state.confirming || state.deleting || !state.portfolio) return;
    if (state.portfolio.recovery) {
      patch({ cutoffDate: nextDate });
      await this.refreshData(nextDate);
      return;
    }
    ++refreshId;
    this.closeLedger();
    patch({ portfolio: null, calendar: [], cutoffDate: nextDate, loading: true, error: null, notice: null });
    try {
      await fetchJson<{ cutoffDate: string | null }>("/api/settings/cutoff-date", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cutoffDate: nextDate || null }),
      });
      await this.refreshData(nextDate);
      if (state.error) return;
      patch({
        notice: nextDate
          ? `已切换起始计算日为 ${nextDate} 并重算全部摊薄成本`
          : "已清除起始日期限制，按已导入区间统计",
      });
    } catch (err) {
      patch({
        loading: false,
        error: err instanceof Error ? err.message : "更新起始日期失败",
      });
    }
  },

  async openLedger(underlyingConid: string, underlyingSymbol: string, accountId?: string): Promise<void> {
    const requestId = ++ledgerRequest;
    const own = (event: SymbolLedgerEvent) => !accountId || event.accountId === accountId;
    const recovery = state.portfolio?.recovery;
    if (recovery) {
      const ledger = recovery.ledgers.find(item => item.underlyingConid === underlyingConid);
      patch({ selectedConid: underlyingConid, selectedSymbol: underlyingSymbol, ledgerLoading: false,
        ledgerEvents: ledger?.events.filter(own) ?? [], error: null });
      return;
    }
    patch({
      selectedConid: underlyingConid,
      selectedSymbol: underlyingSymbol,
      ledgerLoading: true,
      ledgerEvents: [],
      error: null,
    });
    const qs = state.cutoffDate ? `?cutoffDate=${encodeURIComponent(state.cutoffDate)}` : "";
    try {
      const resp = await fetchJson<{ events: SymbolLedgerEvent[]; excluded: SymbolLedgerEvent[]; version: string }>(
        `/api/symbols/${encodeURIComponent(underlyingConid)}/ledger${qs}`,
      );
      if (requestId !== ledgerRequest) return;
      if (resp.version !== state.portfolio?.version) throw new Error("流水版本已变化，请刷新");
      patch({ ledgerLoading: false, ledgerEvents: [...resp.events, ...resp.excluded.map(e => ({ ...e, excluded: true }))].filter(own) });
    } catch (err) {
      if (requestId !== ledgerRequest) return;
      patch({
        ledgerLoading: false,
        error: err instanceof Error ? err.message : "加载标的下钻流水失败",
      });
    }
  },

  async deleteImport(record: ImportRecord): Promise<void> {
    if (state.deleting || state.loading || state.importing || state.syncing || state.previewQueue.length) return;
    patch({ deleting: true, notice: null, error: null });
    try {
      await fetchJson(`/api/imports/${record.importId}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha256: record.sha256 }),
      });
      this.closeLedger();
      patch({ imports: [], calendar: [], portfolio: null, loading: true,
        notice: `已删除导入 #${record.importId}，本地原始 XML 仍保留` });
      await this.refreshData();
    } catch (err) {
      patch({ error: err instanceof Error ? err.message : "删除失败" });
    } finally {
      patch({ deleting: false });
    }
  },

  async importXmlFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    patch({ importing: true, error: null, notice: null });
    try {
      const queued: PendingImportPreview[] = [];
      for (const file of Array.from(files)) {
        const xmlText = await file.text();
        const res = await fetchJson<{ pendingId: string; preview: ImportPreview }>(
          "/api/imports/preview",
          { method: "POST", headers: { "Content-Type": "application/xml" }, body: xmlText },
        );
        queued.push({ pendingId: res.pendingId, label: file.name, preview: res.preview });
      }
      patch({ importing: false, previewQueue: [...state.previewQueue, ...queued] });
    } catch (err) {
      patch({
        importing: false,
        error: err instanceof Error ? err.message : "解析 XML 失败",
      });
    }
  },

  async confirmPreview(overwrite: boolean): Promise<void> {
    const current = state.previewQueue[0];
    if (!current || state.confirming) return;
    patch({ confirming: true, error: null });
    try {
      const response = await request("/api/imports/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pendingId: current.pendingId, overwrite }),
      });
      if (response.status === 409) {
        const next = await response.json() as PendingImportPreview;
        patch({ confirming: false, previewQueue: [{ ...next, label: current.label }, ...state.previewQueue.slice(1)],
          error: "账本已更新，请核对新预览并重新确认" });
        return;
      }
      const summary = await response.json() as ImportSummary & { error?: string };
      if (!response.ok) throw new Error(summary.error ?? "导入失败");
      await this.refreshData();
      patch({
        confirming: false,
        previewQueue: state.previewQueue.slice(1),
        notice: `已导入「${current.label}」：新增成交 ${summary.tradesInserted} 笔、现金流水 ${summary.cashTxInserted} 笔，覆盖更新 ${summary.tradesUpdated + summary.cashTxUpdated} 条`,
      });
    } catch (err) {
      patch({ confirming: false, error: err instanceof Error ? err.message : "导入失败" });
    }
  },

  async skipPreview(): Promise<void> {
    const current = state.previewQueue[0];
    if (!current || state.confirming) return;
    patch({ previewQueue: state.previewQueue.slice(1) });
    try {
      await request(`/api/imports/pending/${encodeURIComponent(current.pendingId)}`, { method: "DELETE" });
    } catch {
      // 暂存项会在服务端自动过期，忽略清理失败。
    }
  },

  async saveFlexCredentials(purpose: FlexPurpose, token: string, queryId: string): Promise<boolean> {
    if (state.savingPurpose || state.loading) return false;
    patch({ savingPurpose: purpose, notice: null, error: null });
    try {
      const { flexCooldownUntil } = await fetchJson<{ flexCooldownUntil: string | null }>("/api/settings/flex-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ purpose, token, queryId }),
      });
      if (purpose === "nav") {
        patch({ hasNavCredentials: true, notice: "净值查询配置已保存到本地" });
      } else {
        credentialRevision++;
        patch({ hasFlexCredentials: true, flexCooldownUntil, notice: "持仓分析查询配置已保存到本地" });
      }
      return true;
    } catch (err) {
      patch({ error: err instanceof Error ? err.message : "保存失败" });
      return false;
    } finally {
      patch({ savingPurpose: null });
    }
  },

  async syncFlex(): Promise<void> {
    patch({ syncing: true, error: null, notice: null });
    try {
      const res = await fetchJson<{ pendingId: string; preview: ImportPreview }>(
        "/api/sync/flex/preview",
        { method: "POST" },
      );
      patch({
        syncing: false,
        previewQueue: [
          ...state.previewQueue,
          { pendingId: res.pendingId, label: "Flex API 最新报表", preview: res.preview },
        ],
      });
    } catch (err) {
      const revision = credentialRevision;
      let flexCooldownUntil = state.flexCooldownUntil;
      try {
        const health = await fetchJson<{ flexCooldownUntil: string | null }>("/api/health");
        flexCooldownUntil = health.flexCooldownUntil;
      } catch {
        // 健康检查失败时保留原冷却状态。
      }
      if (revision !== credentialRevision) {
        patch({ syncing: false });
        return;
      }
      patch({
        syncing: false,
        flexCooldownUntil,
        error: err instanceof Error ? err.message : "Flex 同步失败",
      });
    }
  },
};
