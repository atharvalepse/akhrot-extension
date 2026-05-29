// Akhort — shared domain types.
//
// NOTE on storage keys: the brand is "Akhort" but the JWT/user keys remain
// gml_token / gml_user for backward compatibility with already-signed-in
// testers. The new transient/UI flags use the akhort_* prefix.

export interface User {
  user_id: string;
  email: string;
  is_master?: boolean;
}

export interface MemoryMetadata {
  id?: string;
  timestamp?: string;
  entity?: string | null;
  attribute?: string | null;
  value?: string | null;
  source?: string;
  confidence?: number;
  importance?: number;
  pinned?: boolean;
  /** Backend's own clustering id — same cluster_id = backend already grouped
   *  these as the same topic. We prefer this over our client-side entity
   *  grouping when present. */
  cluster_id?: number | null;
  /** Backend's optional 1-line distillation. Used only as a fallback if
   *  `content` is missing; never as a replacement (would lose detail). */
  summary_short?: string | null;
  /** Retrieval rationale from /api/memory/recall — backend's explanation of
   *  why this memory matched the query. Helps the LLM trust the context. */
  why?: unknown;
}

/** Flat shape used everywhere in the UI. */
export interface Memory {
  content: string;
  score: number;
  metadata: MemoryMetadata;
}

export interface Settings {
  enabled: boolean;
  autoInject: boolean;
  showPanel: boolean;
  ingestAfterResponse: boolean;
  // ----- hallucination defenses (extension-side) -----
  /** Drop memories with confidence < this BEFORE they reach the chat AI.
   *  Backend's default-confidence hallucinations land at c=0.60, so 0.65
   *  filters most of them out. Pinned memories bypass the floor. */
  minConfidence: number;
  /** Strict mode raises minConfidence to 0.80 (much aggressive). */
  strictMode: boolean;
  /** Drop recalled memories whose content shares ZERO non-stopword words
   *  with anything the user has actually typed in the last N inputs on
   *  this site. Catches memorized training phrases that have nothing to
   *  do with the user's actual conversation history. */
  hallucinationFilter: boolean;
  // ----- MCP (tool-calling) layer -----
  /** Master switch for the MCP detect/execute loop. */
  mcpEnabled: boolean;
  /** Auto-run a detected tool call (vs. waiting for a manual RUN). */
  mcpAutoExecute: boolean;
  /** Auto-insert the <function_result> into the input after execution. */
  mcpAutoInsert: boolean;
  /** Auto-submit the chat after inserting the result. */
  mcpAutoSubmit: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  autoInject: true,
  showPanel: true,
  ingestAfterResponse: true,
  // Defaults tuned to the confidence distribution the backend actually
  // produces: SDP extractions land at 0.50–0.60 and LLM-extracted facts
  // at 0.60+. The previous 0.65 floor + always-on overlap filter dropped
  // every memory client-side, so cross-AI recall looked completely broken
  // (memory saved on Claude, queried on ChatGPT → filtered locally before
  // it reached the prompt). The backend's vector search + reranker already
  // handles relevance; the client doesn't need a second over-conservative
  // pass. Users who want the strict filter can enable it from Settings.
  minConfidence: 0.4,
  strictMode: false,
  hallucinationFilter: false,
  // Full-auto by default (matches MCP SuperAssistant's UX expectations).
  mcpEnabled: true,
  mcpAutoExecute: true,
  mcpAutoInsert: true,
  mcpAutoSubmit: true
};

export type AIProviderId =
  | "claude"
  | "claude-code"
  | "chatgpt"
  | "gemini"
  | "grok";

export interface AIProvider {
  id: AIProviderId;
  label: string;
  url: string;
  /** Hostnames this provider should be hidden FOR (i.e. we're already on it). */
  hostMatches: (host: string, pathname: string) => boolean;
}

export const AI_PROVIDERS: AIProvider[] = [
  {
    id: "claude",
    label: "Claude ai",
    url: "https://claude.ai",
    hostMatches: (h) => h === "claude.ai" || h.endsWith(".claude.ai")
  },
  {
    id: "claude-code",
    label: "Claude Code",
    url: "https://claude.ai/code",
    hostMatches: (h) => h === "claude.ai" || h.endsWith(".claude.ai")
  },
  {
    id: "chatgpt",
    label: "Chat GPT",
    url: "https://chatgpt.com",
    hostMatches: (h) =>
      h === "chatgpt.com" || h === "chat.openai.com" || h.endsWith(".openai.com")
  },
  {
    id: "gemini",
    label: "Gemini",
    url: "https://gemini.google.com",
    hostMatches: (h) => h === "gemini.google.com"
  },
  {
    id: "grok",
    label: "Grock ai",
    url: "https://grok.com",
    hostMatches: (h, p) =>
      h === "grok.com" || h.endsWith(".grok.com") || (h === "x.com" && p.startsWith("/i/grok"))
  }
];

// ----- runtime message protocol -----

import type { McpRequestMessage } from "./mcp";

export type RequestMessage =
  | { type: "LOGIN"; email: string; password: string }
  | { type: "SIGNUP"; email: string; password: string }
  | { type: "LOGOUT" }
  | { type: "VERIFY_TOKEN" }
  | { type: "RECALL"; query: string; context?: { user: string; assistant: string }[]; top_k?: number }
  | { type: "LIST_MEMORIES"; limit?: number; offset?: number }
  | { type: "INGEST"; user_query: string; assistant_reply: string }
  | { type: "DELETE_MEMORY"; id: string }
  | { type: "WIPE_MEMORIES" }
  | { type: "OPEN_TAB"; url: string }
  | { type: "GET_SETTINGS" }
  | { type: "SET_SETTINGS"; settings: Partial<Settings> }
  | McpRequestMessage;

export interface AuthOk { ok: true; user?: User }
export interface AuthErr { ok: false; error: string }
export type AuthResult = AuthOk | AuthErr;

export interface VerifyResult {
  valid: boolean;
  user?: User;
  transient?: boolean;
  error?: string;
}

export interface MemoryListResult {
  ok: boolean;
  memories: Memory[];
  source?: string;
  error?: string;
}

export interface IngestResult {
  ok: boolean;
  /** `sdp`     — fast regex path created facts synchronously.
   *  `llm`     — LLM extraction completed synchronously (old behaviour).
   *  `llm-async` — backend returned immediately ("extraction running in
   *               background"); actual facts will land later. The
   *               orchestrator polls /api/memories to detect completion.
   *  `sdp-only` — sdp produced facts; LLM was skipped or failed. */
  mode?: "sdp" | "llm" | "llm-async" | "sdp-only";
  count?: number;
  items?: string[];
  warning?: string;
  error?: string;
  /** True when the backend deferred extraction; the orchestrator must
   *  poll instead of trusting `count` at this point. */
  isAsync?: boolean;
}

export interface SettingsResult { settings: Settings }
export interface SimpleResult { ok: boolean; error?: string }
