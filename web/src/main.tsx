import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { LocalLedger } from "../../shared/src/types";
import { App } from "./App";
import { apiUrl, bindLedgerSession, dashboardStore } from "./store";
import { rebalanceStore } from "./rebalanceStore";
import "@fontsource-variable/inter";
import "@fontsource-variable/outfit";
import "./styles.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Missing #root mount node");
const root = createRoot(rootEl);

function selectLedger(id: string) {
  sessionStorage.setItem("ledgerId", id);
  // Replace the entire store, file inputs, credential form and pending requests.
  window.location.reload();
}

async function start() {
  const response = await fetch(apiUrl("/api/ledgers"));
  if (!response.ok) throw new Error();
  const ledgers: LocalLedger[] = await response.json();
  const selected = ledgers.find(item => item.ledgerId === sessionStorage.getItem("ledgerId"));
  if (ledgers.length && !selected) {
    root.render(<main className="app-shell"><h1>选择本地账本</h1>
      <div className="toolbar">{ledgers.map(item =>
        <button key={item.ledgerId} onClick={() => selectLedger(item.ledgerId)}>
          {item.name} · {item.accountIds.join("、")}
        </button>)}</div></main>);
    return;
  }
  if (selected) {
    const result = await fetch(apiUrl("/api/ledger-session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ledger-Session": sessionStorage.getItem("ledgerSession") ?? "" },
      body: JSON.stringify({ ledgerId: selected.ledgerId }),
    });
    if (!result.ok) throw new Error();
    const { token } = await result.json();
    bindLedgerSession(token);
    sessionStorage.setItem("ledgerSession", token);
  }
  rebalanceStore.ensureLedger(selected?.ledgerId ?? "default");
  void dashboardStore.loadInitial();
  root.render(<StrictMode><App ledgers={ledgers} selected={selected} selectLedger={selectLedger} /></StrictMode>);
}

void start().catch(() => root.render(<p role="alert">无法打开本地账本，请检查服务和账本配置后刷新。</p>));
