// Akhort — typed chrome.storage.local wrapper.
//
// Naming:
//   gml_token / gml_user → preserved for backward compatibility (existing
//                          signed-in testers stay signed in).
//   akhort_*             → new transient/UI flags introduced by this build.

import type { Memory, Settings, User } from "./types";
import type { McpServerConfig, McpTool, McpConnectionStatus } from "./mcp";

// Long-lived auth (kept under the legacy "gml_" prefix on purpose)
export const K_TOKEN     = "gml_token";
export const K_USER      = "gml_user";
export const K_SETTINGS  = "gml_settings";

// New flags (brand-aligned)
export const K_MEMORIES  = "akhort_recent_memories";
export const K_SAVING    = "akhort_saving";
export const K_DISMISSED = "akhort_dismissed";

// Hallucination defense state:
// Rolling vocabulary of distinct non-stopword content words from the user's
// last ~30 inputs across ALL sites. Used to filter recalled memories whose
// content has zero overlap with anything the user has actually said (catches
// memorized training phrases the backend leaks). Capped at ~500 words.
export const K_USER_VOCAB = "akhort_user_vocab";
// Set of memory IDs the user has explicitly pinned. Pinned memories bypass
// all client-side filters (confidence floor, overlap check, etc.).
export const K_PINNED     = "akhort_pinned_ids";

// MCP layer (tool-calling capability for the chat AI)
export const K_MCP_SERVERS = "akhort_mcp_servers";
export const K_MCP_TOOLS   = "akhort_mcp_tools";
export const K_MCP_STATUS  = "akhort_mcp_status";

export interface StoredAll {
  [K_TOKEN]?: string | null;
  [K_USER]?: User | null;
  [K_SETTINGS]?: Settings;
  [K_MEMORIES]?: Memory[];
  [K_SAVING]?: boolean;
  [K_DISMISSED]?: boolean;
  [K_USER_VOCAB]?: string[];
  [K_PINNED]?: string[];
  [K_MCP_SERVERS]?: McpServerConfig[];
  [K_MCP_TOOLS]?: McpTool[];
  [K_MCP_STATUS]?: McpConnectionStatus[];
}

export async function get<K extends keyof StoredAll>(key: K): Promise<StoredAll[K] | undefined> {
  const out = await chrome.storage.local.get(key);
  return out[key] as StoredAll[K] | undefined;
}

export async function getMany<K extends keyof StoredAll>(keys: K[]): Promise<Pick<StoredAll, K>> {
  const out = await chrome.storage.local.get(keys);
  return out as Pick<StoredAll, K>;
}

export async function set(patch: Partial<StoredAll>): Promise<void> {
  await chrome.storage.local.set(patch as Record<string, unknown>);
}

export async function remove(keys: (keyof StoredAll) | (keyof StoredAll)[]): Promise<void> {
  await chrome.storage.local.remove(keys as string | string[]);
}

export type StorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  area: chrome.storage.AreaName
) => void;

export function onChanged(listener: StorageListener): () => void {
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
