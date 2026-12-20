import type {
  DailyCalendarEntry,
  EquitySyncSummary,
  FlexPurpose,
  FlexStatus,
  ImportPreview,
  ImportRecord,
  ImportSummary,
  PendingImportPreview,
  PortfolioSummary,
  SymbolLedgerEvent,
} from "../../shared/src/types.js";

export type ActiveTab = "open" | "rebalance" | "closed" | "calendar";
export type SimMode = "single" | "batch" | "zeroCost";

export interface DashboardState extends FlexStatus {
  readonly savingPurpose: FlexPurpose | null;
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly syncingEquity: boolean;
  readonly deleting: boolean;
  readonly importing: boolean;
  readonly previewQueue: readonly PendingImportPreview[];
  readonly confirming: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly cutoffDate: string;
  readonly activeTab: ActiveTab;
  readonly simConid: string | null;
  readonly simMode: SimMode;
  readonly portfolio: PortfolioSummary | null;
  readonly calendar: readonly DailyCalendarEntry[];
  readonly imports: readonly ImportRecord[];
  readonly selectedConid: string | null;
  readonly selectedSymbol: string | null;
  readonly ledgerLoading: boolean;
  readonly ledgerEvents: readonly SymbolLedgerEvent[];
}

let state: DashboardState = {
  loading: true,
  syncing: false,
  syncingEquity: false,
  deleting: false,
  importing: false,
  previewQueue: [],
  confirming: false,
  error: null,
  notice: null,
  hasFlexToken: false,
  hasFlexCredentials: false,
  hasNavCredentials: false,
  savingPurpose: null,
  flexCooldownUntil: null,
  navCooldownUntil: null,
  cutoffDate: "",
  activeTab: "open",
  simConid: null,
  simMode: "single",
  portfolio: null,
  calendar: [],
  imports: [],
  selectedConid: null,
  selectedSymbol: null,
  ledgerLoading: false,
  ledgerEvents: [],
};

const listeners = new Set<() => void>();
const timers: Partial<Record<"flexCooldownUntil" | "navCooldownUntil", ReturnType<typeof setTimeout>>> = {};
let credentialRevision = 0;
let navCredentialRevision = 0;
let ledgerSession = "";

const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function patch(partial: Partial<DashboardState>): void {
  for (const key of ["flexCooldownUntil", "navCooldownUntil"] as const) {
    if (key in partial) {
      clearTimeout(timers[key]);
      const until = partial[key];
      if (until) {
        timers[key] = setTimeout(() => patch({ [key]: null }), Math.max(0, Date.parse(until) - Date.now()));
      }
    }
  }
  state = { ...state, ...partial };
  for (const listener of listeners) listener();
}

export function bindLedgerSession(token: string) {
  if (!token || ledgerSession) throw new Error("请刷新页面重新选择账本");
  ledgerSession = token;
}

export function apiUrl(path: string): string {
  const base = ((import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL || "/").replace(/\/+$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

function request(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (ledgerSession) headers.set("X-Ledger-Session", ledgerSession);
  return fetch(apiUrl(url), { ...init, headers });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await request(url, init);
  const body = (await resp.json()) as T & { error?: string; message?: string };
  if (!resp.ok) throw new Error(body.error ?? body.message ?? `HTTP ${resp.status}`);
  return body;
}

async function refreshCooldownOnError(
  key: "flexCooldownUntil" | "navCooldownUntil",
  flag: "syncing" | "syncingEquity",
  revisionAtStart: number,
  getRevision: () => number,
  err: unknown,
  fallback: string,
): Promise<void> {
  let cooldownUntil = state[key];
  try {
    const health = await fetchJson<FlexStatus>("/api/health");
    cooldownUntil = health[key];
  } catch {
    // 健康检查失败时保留原冷却状态。
  }
  if (revisionAtStart !== getRevision()) {
    patch({ [flag]: false });
    return;
  }
  patch({ [flag]: false, [key]: cooldownUntil, error: errMsg(err, fallback) });
}

export const dashboardStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: (): DashboardState => state,
  setTab: (activeTab: ActiveTab) => patch({ activeTab }),
  openSimulation: (simConid: string, mode?: SimMode) => patch({ simConid, ...(mode ? { simMode: mode } : {}) }),
  closeSimulation: () => patch({ simConid: null }),
  setSimConid: (simConid: string) => patch({ simConid }),
  setSimMode: (simMode: SimMode) => patch({ simMode }),
  clearNotice: () => patch({ notice: null, error: null }),
  closeLedger: () => patch({ selectedConid: null, selectedSymbol: null, ledgerEvents: [], ledgerLoading: false }),

  async loadInitial(): Promise<void> {
    patch({ loading: true, error: null });
    try {
      const revision = credentialRevision;
      const navRevision = navCredentialRevision;
      const [health, settings] = await Promise.all([
        fetchJson<FlexStatus>("/api/health"),
        fetchJson<{ cutoffDate: string | null }>("/api/settings"),
      ]);
      const cutoffDate = settings.cutoffDate ?? "";
      patch({
        ...(revision === credentialRevision && {
          hasFlexToken: health.hasFlexToken,
          hasFlexCredentials: health.hasFlexCredentials,
          flexCooldownUntil: health.flexCooldownUntil,
        }),
        ...(navRevision === navCredentialRevision && {
          hasNavCredentials: health.hasNavCredentials,
          navCooldownUntil: health.navCooldownUntil,
        }),
        cutoffDate,
      });
      await this.refreshData(cutoffDate);
    } catch (err) {
      patch({ loading: false, error: errMsg(err, "加载失败") });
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
      patch({ loading: false, portfolio, calendar: calendarResp.entries, imports: importsResp.imports, error: null });
    } catch (err) {
      patch({ loading: false, error: errMsg(err, "刷新数据失败") });
    }
  },

  async updateCutoffDate(nextDate: string): Promise<void> {
    patch({ cutoffDate: nextDate, loading: true, error: null, notice: null });
    try {
      await fetchJson<{ cutoffDate: string | null }>("/api/settings/cutoff-date", jsonInit("PUT", { cutoffDate: nextDate || null }));
      await this.refreshData(nextDate);
      if (state.selectedConid && state.selectedSymbol) {
        await this.openLedger(state.selectedConid, state.selectedSymbol);
      }
      patch({
        notice: nextDate ? `已切换起始计算日为 ${nextDate} 并重算全部摊薄成本` : "已清除起始日期限制，统计全部历史流水",
      });
    } catch (err) {
      patch({ loading: false, error: errMsg(err, "更新起始日期失败") });
    }
  },

  async openLedger(underlyingConid: string, underlyingSymbol: string): Promise<void> {
    patch({ selectedConid: underlyingConid, selectedSymbol: underlyingSymbol, ledgerLoading: true, ledgerEvents: [], error: null });
    const qs = state.cutoffDate ? `?cutoffDate=${encodeURIComponent(state.cutoffDate)}` : "";
    try {
      const resp = await fetchJson<{ events: SymbolLedgerEvent[] }>(`/api/symbols/${encodeURIComponent(underlyingConid)}/ledger${qs}`);
      patch({ ledgerLoading: false, ledgerEvents: resp.events });
    } catch (err) {
      patch({ ledgerLoading: false, error: errMsg(err, "加载标的下钻流水失败") });
    }
  },

  async deleteImport(record: ImportRecord): Promise<void> {
    if (state.deleting || state.loading || state.importing || state.syncing || state.syncingEquity || state.previewQueue.length) return;
    patch({ deleting: true, notice: null, error: null });
    try {
      await fetchJson(`/api/imports/${record.importId}`, jsonInit("DELETE", { sha256: record.sha256 }));
      this.closeLedger();
      patch({ imports: [], calendar: [], portfolio: null, loading: true, notice: `已删除导入 #${record.importId}，本地原始 XML 仍保留` });
      await this.refreshData();
    } catch (err) {
      patch({ error: errMsg(err, "删除失败") });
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
        const res = await fetchJson<{ pendingId: string; preview: ImportPreview }>("/api/imports/preview", {
          method: "POST",
          headers: { "Content-Type": "application/xml" },
          body: await file.text(),
        });
        queued.push({ pendingId: res.pendingId, label: file.name, preview: res.preview });
      }
      patch({ importing: false, previewQueue: [...state.previewQueue, ...queued] });
    } catch (err) {
      patch({ importing: false, error: errMsg(err, "解析 XML 失败") });
    }
  },

  async confirmPreview(overwrite: boolean): Promise<void> {
    const current = state.previewQueue[0];
    if (!current) return;
    patch({ confirming: true, error: null });
    try {
      const summary = await fetchJson<ImportSummary>("/api/imports/confirm", jsonInit("POST", { pendingId: current.pendingId, overwrite }));
      await this.refreshData();
      patch({
        confirming: false,
        previewQueue: state.previewQueue.slice(1),
        notice: `已导入「${current.label}」：新增成交 ${summary.tradesInserted} 笔、现金流水 ${summary.cashTxInserted} 笔，覆盖更新 ${summary.tradesUpdated + summary.cashTxUpdated} 条`,
      });
    } catch (err) {
      patch({ confirming: false, error: errMsg(err, "导入失败") });
    }
  },

  async skipPreview(): Promise<void> {
    const current = state.previewQueue[0];
    if (!current) return;
    patch({ previewQueue: state.previewQueue.slice(1) });
    try {
      await request(`/api/imports/pending/${encodeURIComponent(current.pendingId)}`, { method: "DELETE" });
    } catch { /* 暂存项会在服务端自动过期，忽略清理失败。 */ }
  },

  async saveFlexConfig(token: string, analysisQueryId: string, navQueryId: string): Promise<boolean> {
    if (state.savingPurpose || state.loading) return false;
    const t = token.trim(), aq = analysisQueryId.trim(), nq = navQueryId.trim();
    if (!t && !aq && !nq) {
      patch({ error: "请至少填写一项需要更新的凭证" });
      return false;
    }
    const updateAnalysis = Boolean(aq || (t && state.hasFlexCredentials));
    const updateNav = Boolean(nq || (t && state.hasNavCredentials));
    if (!updateAnalysis && !updateNav) {
      patch({ error: "首次配置请同时填写至少一个 Query ID" });
      return false;
    }
    patch({ savingPurpose: updateAnalysis ? "analysis" : "nav", notice: null, error: null });
    try {
      if (updateAnalysis) {
        const res = await fetchJson<{ flexCooldownUntil?: string | null }>("/api/settings/flex-credentials", jsonInit("PUT", { purpose: "analysis", token: t, queryId: aq }));
        credentialRevision++;
        patch({ hasFlexToken: true, hasFlexCredentials: true, flexCooldownUntil: res.flexCooldownUntil ?? null });
      }
      if (updateNav) {
        const res = await fetchJson<{ navCooldownUntil?: string | null }>("/api/settings/flex-credentials", jsonInit("PUT", { purpose: "nav", token: t, queryId: nq }));
        navCredentialRevision++;
        patch({ hasFlexToken: true, hasNavCredentials: true, navCooldownUntil: res.navCooldownUntil ?? null });
      }
      patch({ notice: "Flex 凭证配置已保存" });
      return true;
    } catch (err) {
      patch({ error: errMsg(err, "保存失败") });
      return false;
    } finally {
      patch({ savingPurpose: null });
    }
  },

  async syncEquity(): Promise<void> {
    if (state.syncingEquity) return;
    const revision = navCredentialRevision;
    patch({ syncingEquity: true, error: null, notice: null });
    try {
      const summary = await fetchJson<EquitySyncSummary>("/api/sync/equity", { method: "POST" });
      await this.refreshData();
      patch({
        syncingEquity: false,
        notice: `已同步 NAV 净清算：更新 ${summary.snapshotsUpserted} 条（最新日期 ${summary.latestReportDate ?? "--"}）`,
      });
    } catch (err) {
      await refreshCooldownOnError("navCooldownUntil", "syncingEquity", revision, () => navCredentialRevision, err, "同步 NAV 失败");
    }
  },

  async syncFlex(): Promise<void> {
    const revision = credentialRevision;
    patch({ syncing: true, error: null, notice: null });
    try {
      const res = await fetchJson<{ pendingId: string; preview: ImportPreview }>("/api/sync/flex/preview", { method: "POST" });
      patch({
        syncing: false,
        previewQueue: [...state.previewQueue, { pendingId: res.pendingId, label: "Flex API 最新报表", preview: res.preview }],
      });
    } catch (err) {
      await refreshCooldownOnError("flexCooldownUntil", "syncing", revision, () => credentialRevision, err, "Flex 同步失败");
    }
  },
};
