import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { dashboardStore } from "./store";
import "./styles.css";

void dashboardStore.loadInitial();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount node");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
