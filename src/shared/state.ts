// Akhort — shared React state hook.
// Source of truth = chrome.storage.local. The hook subscribes to onChanged so
// any surface (popup, panel in any tab) auto-rerenders within ~200ms of a write.

import { useEffect, useState, useCallback } from "react";
import {
  K_TOKEN, K_USER, K_SETTINGS, K_MEMORIES, K_SAVING, K_DISMISSED, K_PINNED,
  K_MCP_SERVERS, K_MCP_TOOLS, K_MCP_STATUS,
  getMany, set, remove, onChanged
} from "./storage";
import { send } from "./messages";
import type { Memory, Settings, User } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import type { McpServerConfig, McpTool, McpConnectionStatus } from "./mcp";

export interface ExtensionState {
  ready: boolean;
  token: string | null;
  user: User | null;
  memories: Memory[];
  settings: Settings;
  saving: boolean;
  dismissed: boolean;
  pinnedIds: string[];
  mcpServers: McpServerConfig[];
  mcpTools: McpTool[];
  mcpStatus: McpConnectionStatus[];
}

export interface ExtensionActions {
  signIn: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  signUp: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  signOut: () => Promise<void>;
  refreshMemories: () => Promise<void>;
  injectMemory: (memory: Memory) => Promise<void>;
  deleteMemory: (id: string) => Promise<{ ok: boolean; error?: string }>;
  wipeMemories: () => Promise<{ ok: boolean; error?: string }>;
  togglePin: (id: string) => Promise<void>;
  dismissCard: () => Promise<void>;
  restoreCard: () => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  openTab: (url: string) => Promise<void>;
  refreshMcp: () => Promise<void>;
  setMcpServers: (servers: McpServerConfig[]) => Promise<void>;
  reconnectMcp: () => Promise<void>;
}

const INITIAL: ExtensionState = {
  ready: false,
  token: null,
  user: null,
  memories: [],
  settings: DEFAULT_SETTINGS,
  saving: false,
  dismissed: false,
  pinnedIds: [],
  mcpServers: [],
  mcpTools: [],
  mcpStatus: []
};

export function useExtensionState(): { state: ExtensionState; actions: ExtensionActions } {
  const [state, setState] = useState<ExtensionState>(INITIAL);

  // Initial hydrate + subscribe.
  useEffect(() => {
    let mounted = true;

    (async () => {
      const s = await getMany([
        K_TOKEN, K_USER, K_SETTINGS, K_MEMORIES, K_SAVING, K_DISMISSED, K_PINNED,
        K_MCP_SERVERS, K_MCP_TOOLS, K_MCP_STATUS
      ]);
      if (!mounted) return;
      setState({
        ready: true,
        token: s[K_TOKEN] ?? null,
        user: s[K_USER] ?? null,
        memories: s[K_MEMORIES] ?? [],
        settings: { ...DEFAULT_SETTINGS, ...(s[K_SETTINGS] ?? {}) },
        saving: !!s[K_SAVING],
        dismissed: !!s[K_DISMISSED],
        pinnedIds: s[K_PINNED] ?? [],
        mcpServers: s[K_MCP_SERVERS] ?? [],
        mcpTools: s[K_MCP_TOOLS] ?? [],
        mcpStatus: s[K_MCP_STATUS] ?? []
      });
    })();

    const unsub = onChanged((changes, area) => {
      if (area !== "local") return;
      setState((prev) => {
        const next = { ...prev };
        if (K_TOKEN     in changes) next.token     = (changes[K_TOKEN].newValue as string | null | undefined) ?? null;
        if (K_USER      in changes) next.user      = (changes[K_USER].newValue as User | null | undefined) ?? null;
        if (K_MEMORIES  in changes) next.memories  = (changes[K_MEMORIES].newValue as Memory[] | undefined) ?? [];
        if (K_SETTINGS  in changes) next.settings  = { ...DEFAULT_SETTINGS, ...(changes[K_SETTINGS].newValue as Partial<Settings> | undefined ?? {}) };
        if (K_SAVING    in changes) next.saving    = !!changes[K_SAVING].newValue;
        if (K_DISMISSED in changes) next.dismissed = !!changes[K_DISMISSED].newValue;
        if (K_PINNED in changes) next.pinnedIds = (changes[K_PINNED].newValue as string[] | undefined) ?? [];
        if (K_MCP_SERVERS in changes) next.mcpServers = (changes[K_MCP_SERVERS].newValue as McpServerConfig[] | undefined) ?? [];
        if (K_MCP_TOOLS   in changes) next.mcpTools   = (changes[K_MCP_TOOLS].newValue as McpTool[] | undefined) ?? [];
        if (K_MCP_STATUS  in changes) next.mcpStatus  = (changes[K_MCP_STATUS].newValue as McpConnectionStatus[] | undefined) ?? [];
        return next;
      });
    });

    return () => { mounted = false; unsub(); };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const res = await send({ type: "LOGIN", email, password });
    if (res.ok && res.user) await set({ [K_USER]: res.user });
    return res.ok ? { ok: true as const } : { ok: false as const, error: res.error };
  }, []);

  const signUp = useCallback(async (email: string, password: string) => {
    const res = await send({ type: "SIGNUP", email, password });
    if (res.ok && res.user) await set({ [K_USER]: res.user });
    return res.ok ? { ok: true as const } : { ok: false as const, error: res.error };
  }, []);

  const signOut = useCallback(async () => {
    await send({ type: "LOGOUT" });
    await remove([K_USER, K_MEMORIES, K_DISMISSED, K_SAVING]);
  }, []);

  const refreshMemories = useCallback(async () => {
    const res = await send({ type: "LIST_MEMORIES", limit: 50 });
    if (res.ok) await set({ [K_MEMORIES]: res.memories });
  }, []);

  const deleteMemory = useCallback(async (id: string) => {
    const res = await send({ type: "DELETE_MEMORY", id });
    return res.ok ? { ok: true as const } : { ok: false as const, error: res.error };
  }, []);

  const wipeMemories = useCallback(async () => {
    const res = await send({ type: "WIPE_MEMORIES" });
    return res.ok ? { ok: true as const } : { ok: false as const, error: res.error };
  }, []);

  const togglePin = useCallback(async (id: string) => {
    setState((prev) => {
      const has = prev.pinnedIds.includes(id);
      const next = has ? prev.pinnedIds.filter((x) => x !== id) : [...prev.pinnedIds, id];
      set({ [K_PINNED]: next }).catch(() => {});
      return { ...prev, pinnedIds: next };
    });
  }, []);

  const injectMemory = useCallback(async (memory: Memory) => {
    // Two contexts use this hook: the popup (separate document, has
    // chrome.tabs) and the panel (runs INSIDE the content script, where
    // chrome.tabs is undefined per MV3). Branch on context:
    //   • Content script  → call the orchestrator's window-global directly.
    //   • Popup           → message the active tab's content script.
    type WithInject = Window & { __AKHORT_inject?: (m: Memory) => boolean };
    const w = window as WithInject;
    if (typeof w.__AKHORT_inject === "function") {
      w.__AKHORT_inject(memory);
      return;
    }
    if (typeof chrome.tabs !== "undefined") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;
      chrome.tabs.sendMessage(tab.id, { type: "AKHORT_INJECT_MEMORY", memory }).catch(() => {});
    }
  }, []);

  const dismissCard = useCallback(async () => {
    await set({ [K_DISMISSED]: true });
  }, []);

  const restoreCard = useCallback(async () => {
    await set({ [K_DISMISSED]: false });
  }, []);

  const updateSettings = useCallback(async (patch: Partial<Settings>) => {
    const res = await send({ type: "SET_SETTINGS", settings: patch });
    if (res.settings) await set({ [K_SETTINGS]: res.settings });
  }, []);

  const openTab = useCallback(async (url: string) => {
    await send({ type: "OPEN_TAB", url });
  }, []);

  const refreshMcp = useCallback(async () => {
    // MCP_GET_STATUS lazily connects + writes K_MCP_TOOLS/K_MCP_STATUS,
    // which flows back here via onChanged.
    await send({ type: "MCP_GET_STATUS" });
  }, []);

  const setMcpServers = useCallback(async (servers: McpServerConfig[]) => {
    await send({ type: "MCP_SET_SERVERS", servers });
  }, []);

  const reconnectMcp = useCallback(async () => {
    await send({ type: "MCP_RECONNECT" });
  }, []);

  return {
    state,
    actions: {
      signIn, signUp, signOut, refreshMemories, injectMemory,
      deleteMemory, wipeMemories, togglePin,
      dismissCard, restoreCard,
      updateSettings, openTab, refreshMcp, setMcpServers, reconnectMcp
    }
  };
}
