// Akhort — MCP tool-call loop (content script).
//
// Runs alongside the memory orchestrator in the SAME content-script context as
// the React panel, so the panel calls into this module directly (no messaging —
// content scripts can't chrome.tabs.sendMessage to themselves).
//
// Flow: watch the latest assistant message; when the model emits a *complete*
// <function_calls> block, either auto-execute it (full-auto mode) or surface it
// to the panel as a pending call with a Run button. Executing a call runs the
// tool via the background McpManager, wraps the result in <function_result>,
// drops it into the composer, and (auto-submit) sends — looping until the model
// stops emitting calls.

import type { Adapter } from "../adapters";
import { setRawInput, submitForm } from "../adapters";
import { parseToolCalls, isComplete, looksLikeToolCall } from "./parser";
import { wrapFunctionResult, generateInstructions } from "./instructions";
import { send } from "../../shared/messages";
import { get as getStorage, onChanged, K_SETTINGS } from "../../shared/storage";
import { DEFAULT_SETTINGS } from "../../shared/types";
import type { Settings } from "../../shared/types";
import type { ParsedToolCall, McpTool, McpJsonSchema } from "../../shared/mcp";

const RESP_QUIET_MS = 2500;   // wait for the response to stop streaming
const SUBMIT_DELAY_MS = 600;  // let the editor settle before submitting

// ---------- module-level controller state (one chat page = one loop) ----------

let activeAdapter: Adapter | null = null;
let settings: Settings = DEFAULT_SETTINGS;
const processed = new Set<string>();              // dedupe: callId::signature
const toolSchemas = new Map<string, McpJsonSchema | undefined>();

// Shared with the memory orchestrator: while true, memory recall/inject pauses
// so the two features don't fight over the input box.
let mcpBusy = false;
export function isMcpBusy(): boolean { return mcpBusy; }

// Pending (detected-but-not-executed) calls, kept in memory so they stay scoped
// to THIS tab. The panel subscribes to render Run buttons.
let pending: ParsedToolCall[] = [];
const pendingListeners = new Set<(p: ParsedToolCall[]) => void>();

export function subscribePending(cb: (p: ParsedToolCall[]) => void): () => void {
  pendingListeners.add(cb);
  cb(pending);
  return () => { pendingListeners.delete(cb); };
}

function setPending(next: ParsedToolCall[]): void {
  pending = next;
  for (const l of pendingListeners) l(pending);
}

// ---------- public actions (called directly by the in-page panel) ----------

export async function mcpInsertInstructions(): Promise<void> {
  if (!activeAdapter) return;
  const res = await send({ type: "MCP_GET_TOOLS" });
  const tools = (res.ok ? res.tools : []) as McpTool[];
  const box = activeAdapter.getInputBox();
  if (box) setRawInput(box, generateInstructions(tools));
}

export async function mcpRunCall(call: ParsedToolCall): Promise<void> {
  processed.add(keyOf(call));
  setPending(pending.filter((c) => keyOf(c) !== keyOf(call)));
  await executeCall(call, { insert: true, submit: settings.mcpAutoSubmit });
}

// ---------- core ----------

function keyOf(call: ParsedToolCall): string {
  return `${call.callId}::${call.signature}`;
}

async function refreshToolSchemas(): Promise<void> {
  const res = await send({ type: "MCP_GET_TOOLS" });
  if (!res.ok) return;
  toolSchemas.clear();
  for (const t of res.tools as McpTool[]) toolSchemas.set(t.name, t.inputSchema);
}

/** Coerce raw string scalars to the types the tool's input schema declares. */
function coerceArgs(name: string, params: Record<string, unknown>): Record<string, unknown> {
  const props = toolSchemas.get(name)?.properties;
  if (!props) return params;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) out[k] = coerceScalar(v, props[k]?.type);
  return out;
}

async function executeCall(call: ParsedToolCall, opts: { insert: boolean; submit: boolean }): Promise<void> {
  if (!activeAdapter) return;
  mcpBusy = true;
  try {
    if (toolSchemas.size === 0) await refreshToolSchemas();
    const args = coerceArgs(call.name, call.params);
    const res = await send({ type: "MCP_CALL_TOOL", name: call.name, args });
    const content = res.ok && res.result
      ? (res.result.isError ? `Error: ${res.result.content || res.result.error || "tool error"}` : res.result.content)
      : `Error: ${res.error || res.result?.error || "tool call failed"}`;

    if (!opts.insert) return;
    const box = activeAdapter.getInputBox();
    if (!box) return;
    setRawInput(box, wrapFunctionResult(call.callId, content || "(empty result)"));

    if (opts.submit) {
      await delay(SUBMIT_DELAY_MS);
      submitForm(activeAdapter);
    }
  } finally {
    // Release shortly after so the post-submit input clear doesn't trigger a
    // memory recall on the (now empty / streaming) box.
    setTimeout(() => { mcpBusy = false; }, 400);
  }
}

export function startMcpLoop(adapter: Adapter): () => void {
  activeAdapter = adapter;

  let lastResponseText = "";
  let lastChangedAt = 0;
  let respDebounce: ReturnType<typeof setTimeout> | null = null;
  let mutPending = false;

  // ----- settings -----
  (async () => {
    const s = await getStorage(K_SETTINGS);
    if (s) settings = { ...DEFAULT_SETTINGS, ...s };
  })();
  const unsubSettings = onChanged((changes, area) => {
    if (area === "local" && K_SETTINGS in changes) {
      settings = { ...DEFAULT_SETTINGS, ...(changes[K_SETTINGS].newValue as Partial<Settings> ?? {}) };
    }
  });

  // Warm the tool schema cache.
  refreshToolSchemas();

  function scheduleRecheck(): void {
    if (respDebounce) clearTimeout(respDebounce);
    respDebounce = setTimeout(checkResponse, RESP_QUIET_MS + 100);
  }

  function checkResponse(): void {
    if (!settings.mcpEnabled || mcpBusy) return;

    const latest = adapter.getLatestResponse?.() || "";
    if (!looksLikeToolCall(latest)) return;

    // Settle: only act once streaming has paused for RESP_QUIET_MS.
    if (latest !== lastResponseText) {
      lastResponseText = latest;
      lastChangedAt = Date.now();
      scheduleRecheck();
      return;
    }
    if (Date.now() - lastChangedAt < RESP_QUIET_MS) {
      scheduleRecheck();
      return;
    }
    if (!isComplete(latest)) return;

    const fresh = parseToolCalls(latest).filter((c) => !processed.has(keyOf(c)));
    if (fresh.length === 0) return;

    if (settings.mcpAutoExecute) {
      // Execute one at a time (the instructions tell the model to emit one).
      const call = fresh[0];
      processed.add(keyOf(call));
      executeCall(call, { insert: settings.mcpAutoInsert, submit: settings.mcpAutoSubmit });
    } else {
      // Surface for manual Run in the panel (don't mark processed yet).
      const have = new Set(pending.map(keyOf));
      const merged = pending.concat(fresh.filter((c) => !have.has(keyOf(c))));
      if (merged.length !== pending.length) setPending(merged);
    }
  }

  const observer = new MutationObserver(() => {
    if (mutPending) return;
    mutPending = true;
    requestAnimationFrame(() => {
      mutPending = false;
      checkResponse();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });

  return () => {
    observer.disconnect();
    unsubSettings();
    if (respDebounce) clearTimeout(respDebounce);
    if (activeAdapter === adapter) activeAdapter = null;
  };
}

// ---------- helpers ----------

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Convert a raw string scalar to the JSON-schema-declared type. */
function coerceScalar(value: unknown, type: string | undefined): unknown {
  if (typeof value !== "string" || !type) return value;
  const t = value.trim();
  switch (type) {
    case "number":
    case "integer":
      return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : value;
    case "boolean":
      if (t === "true") return true;
      if (t === "false") return false;
      return value;
    case "null":
      return t === "null" ? null : value;
    default:
      return value; // string / unknown — leave as-is
  }
}
