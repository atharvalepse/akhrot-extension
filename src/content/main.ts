// Akhort — content script entry. Detects supported site → mounts the React
// panel inside a Shadow DOM → starts the orchestrator loop.

import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { getAdapter } from "./adapters";
import { startOrchestrator } from "./orchestrator";
import { startMcpLoop } from "./mcp/loop";
import { createShadowMount } from "./shadow";
import Panel from "./ui/Panel";
import panelStyles from "./ui/styles.css?inline";

declare global {
  interface Window { __AKHORT_INITED?: boolean }
}

(function init() {
  if (window.__AKHORT_INITED) return;
  window.__AKHORT_INITED = true;

  const adapter = getAdapter();
  if (!adapter) return; // unsupported site

  const { mountPoint } = createShadowMount(panelStyles);
  const root = createRoot(mountPoint);
  root.render(createElement(Panel, { adapterName: adapter.name, hostname: location.hostname }));

  // Orchestrator runs alongside the React tree — it owns DOM observers and
  // writes recall results / saving flag into chrome.storage.local, which
  // useExtensionState() inside <Panel/> subscribes to.
  startOrchestrator(adapter);

  // MCP loop runs in parallel — detects tool calls in assistant messages and
  // executes them against remote MCP servers. Coordinates with the orchestrator
  // via the shared mcpBusy flag so they don't fight over the input box.
  startMcpLoop(adapter);
})();
