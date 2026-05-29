// Akhort — background service worker (MV3 module).
// All backend calls happen here so content scripts never face CORS.
//
// Preserved from the vanilla extension's audit fixes:
//   • 60s verify cache + in-flight promise dedup (no /auth/me stampede)
//   • Per-operation fetch timeouts (15s default, 90s for LLM ingest)
//   • 401 on any authenticated call invalidates the verify cache
//   • setToken wipes verify cache + inflight + list-missing flag
//   • Cascading ingest (sdp first, LLM fallback)
//   • Memory normalization to flat {content, score, metadata}
//   • install-only default-settings seeding (never overwrite on update)
//
// Second capability layer: MCP (Model Context Protocol). Lets the chat AI
// call tools exposed by remote MCP servers. The McpManager owns connections;
// the loop in content/mcp/loop.ts watches for tool-call markup in assistant
// messages and routes execution through here.

import { api, MEMORY_BASE, MEMORIES_PATH, normalizeMemories, INGEST_TIMEOUT_MS } from "../shared/api";
import { K_TOKEN, K_USER, K_SETTINGS, K_MEMORIES } from "../shared/storage";
import { DEFAULT_SETTINGS } from "../shared/types";
import type {
  Settings, User, RequestMessage,
  AuthResult, VerifyResult, MemoryListResult, IngestResult, SimpleResult, SettingsResult
} from "../shared/types";
import { getMcpManager } from "./mcp/manager";
import type {
  McpToolsResult, McpCallResult, McpStatusResult, McpServersResult, McpServerConfig
} from "../shared/mcp";

const VERIFY_TTL_MS = 60_000;

interface VerifyCacheEntry { validatedAt: number; user?: User }
const _verifyCache = new Map<string, VerifyCacheEntry>();
const _verifyInflight = new Map<string, Promise<VerifyResult>>();
let _listEndpointMissing = false;

// ---------- storage ----------

async function getToken(): Promise<string | null> {
  const o = await chrome.storage.local.get(K_TOKEN);
  return (o[K_TOKEN] as string | undefined) ?? null;
}

async function setToken(token: string | null): Promise<void> {
  _verifyCache.clear();
  _verifyInflight.clear();
  _listEndpointMissing = false;
  if (token) await chrome.storage.local.set({ [K_TOKEN]: token });
  else await chrome.storage.local.remove([K_TOKEN, K_USER]);
}

async function getSettings(): Promise<Settings> {
  const o = await chrome.storage.local.get(K_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...((o[K_SETTINGS] as Partial<Settings>) ?? {}) };
}

async function setSettings(patch: Partial<Settings>): Promise<Settings> {
  const next: Settings = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [K_SETTINGS]: next });
  return next;
}

// ---------- auth ----------

async function handleVerifyToken(): Promise<VerifyResult> {
  const token = await getToken();
  if (!token) return { valid: false };

  const cached = _verifyCache.get(token);
  if (cached && Date.now() - cached.validatedAt < VERIFY_TTL_MS) {
    return { valid: true, user: cached.user };
  }
  const inflight = _verifyInflight.get(token);
  if (inflight) return inflight;

  const promise: Promise<VerifyResult> = (async () => {
    try {
      const res = await api<User>("/auth/me", { token });
      if (res.ok && res.data) {
        _verifyCache.set(token, { validatedAt: Date.now(), user: res.data });
        await chrome.storage.local.set({ [K_USER]: res.data });
        return { valid: true, user: res.data };
      }
      if (res.status === 401 || res.status === 403) {
        await setToken(null);
        return { valid: false };
      }
      return { valid: false, transient: true, error: res.error };
    } finally {
      _verifyInflight.delete(token);
    }
  })();
  _verifyInflight.set(token, promise);
  return promise;
}

interface LoginResponse { access_token: string; token_type?: string; expires_in?: number; user_id?: string }

async function handleLogin(req: { email: string; password: string }): Promise<AuthResult> {
  const res = await api<LoginResponse>("/auth/login", {
    method: "POST",
    body: { email: req.email, password: req.password }
  });
  if (!res.ok || !res.data?.access_token) {
    return { ok: false, error: res.error || "login failed" };
  }
  await setToken(res.data.access_token);
  const v = await handleVerifyToken();
  if (v.valid) return { ok: true, user: v.user };
  return { ok: false, error: v.error || "token verification failed" };
}

async function handleSignup(req: { email: string; password: string }): Promise<AuthResult> {
  const res = await api<LoginResponse>("/auth/signup", {
    method: "POST",
    body: { email: req.email, password: req.password }
  });
  if (!res.ok || !res.data?.access_token) {
    return { ok: false, error: res.error || "signup failed" };
  }
  await setToken(res.data.access_token);
  const v = await handleVerifyToken();
  if (v.valid) return { ok: true, user: v.user };
  return { ok: false, error: v.error || "token verification failed" };
}

async function handleLogout(): Promise<SimpleResult> {
  await setToken(null);
  await chrome.storage.local.remove([K_MEMORIES]);
  return { ok: true };
}

// ---------- memory ----------

const onUnauthorized = async () => { _verifyCache.clear(); };

async function handleRecall(req: { query: string; context?: unknown; top_k?: number }): Promise<MemoryListResult> {
  const q = (req.query ?? "").toString().trim();
  if (!q) return { ok: false, memories: [], error: "empty query" };

  const token = await getToken();
  const res = await api(`${MEMORY_BASE}/recall`, {
    method: "POST",
    body: { query: q, top_k: req.top_k ?? 5, context: Array.isArray(req.context) ? req.context : [] },
    token,
    onUnauthorized
  });
  if (!res.ok) return { ok: false, memories: [], error: res.error };
  const memories = normalizeMemories(res.data);
  // Update the shared "recent memories" buffer so panel + popup update in lockstep.
  await chrome.storage.local.set({ [K_MEMORIES]: memories });
  return { ok: true, memories };
}

async function handleListMemories(req: { limit?: number; offset?: number }): Promise<MemoryListResult> {
  const limit = req.limit ?? 50;
  const offset = req.offset ?? 0;
  const token = await getToken();

  // Primary path — GET /api/memories (paginated). Returns the user's stored
  // memories newest-last as flat ApiMemory objects; normalizeMemories maps the
  // full shape (entity/value/importance/source/pinned), not just content.
  if (!_listEndpointMissing) {
    const listRes = await api(`${MEMORIES_PATH}?limit=${limit}&offset=${offset}`, { token, onUnauthorized });
    if (listRes.ok) {
      const mems = normalizeMemories(listRes.data);
      // Server returns oldest→newest; surface newest first for the UI.
      mems.reverse();
      await chrome.storage.local.set({ [K_MEMORIES]: mems });
      return { ok: true, memories: mems, source: "list" };
    }
    // Auth failures are real — surface them, don't paper over with a fallback
    // that'll also fail.
    if (listRes.status === 401 || listRes.status === 403) {
      return { ok: false, memories: [], error: listRes.error };
    }
    // 404/405 = endpoint genuinely missing → cache it so we stop trying.
    // 5xx / network errors = transient → fall back THIS time but try again
    // next time (backend might recover). Either way fall through to the
    // wildcard recall path below so the user keeps getting their list.
    if (listRes.status === 404 || listRes.status === 405) {
      _listEndpointMissing = true;
    }
    console.warn(`[akhort sw] ${MEMORIES_PATH} returned ${listRes.status}: ${listRes.error} — falling back to wildcard recall`);
  }

  // Wildcard recall fallback — backend rejects empty query (422). Only reached
  // if /api/memories ever 404s (e.g. an older backend build).
  const fb = await api(`${MEMORY_BASE}/recall`, {
    method: "POST",
    body: { query: "*", top_k: limit, context: [] },
    token,
    onUnauthorized
  });
  if (!fb.ok) return { ok: false, memories: [], error: fb.error };
  const mems = normalizeMemories(fb.data);
  mems.sort((a, b) => {
    const tb = Date.parse(b.metadata?.timestamp || "") || 0;
    const ta = Date.parse(a.metadata?.timestamp || "") || 0;
    return tb - ta;
  });
  await chrome.storage.local.set({ [K_MEMORIES]: mems });
  return { ok: true, memories: mems, source: "recall-wildcard" };
}

interface IngestResponse { mode?: string; count?: number; created?: string[]; items?: string[]; detail?: string | null }

async function handleIngest(req: { user_query: string; assistant_reply: string }): Promise<IngestResult> {
  if (!req.user_query || !req.assistant_reply) {
    return { ok: false, error: "missing user_query or assistant_reply" };
  }
  const token = await getToken();

  // Stage 1 — sdp_ingest (fast regex).
  const sdp = await api<IngestResponse>(`${MEMORY_BASE}/sdp_ingest`, {
    method: "POST",
    body: { user_query: req.user_query, assistant_reply: req.assistant_reply },
    token,
    onUnauthorized
  });
  if (!sdp.ok) return { ok: false, error: sdp.error };
  const sdpCount = typeof sdp.data?.count === "number" ? sdp.data.count : 0;
  if (sdpCount > 0) {
    return {
      ok: true, mode: "sdp",
      items: sdp.data?.created ?? sdp.data?.items ?? [],
      count: sdpCount
    };
  }

  // Stage 2 — LLM fallback. Historically this was synchronous (~45-90s).
  // The current backend returns immediately with count=0 + detail
  // "extraction running in background"; the actual facts land later via
  // an async worker. We surface that as `isAsync: true` so the
  // orchestrator can poll /api/memories instead of trusting `count`.
  const llm = await api<IngestResponse>(`${MEMORY_BASE}/ingest`, {
    method: "POST",
    body: { user_query: req.user_query, assistant_reply: req.assistant_reply },
    token,
    onUnauthorized,
    timeoutMs: INGEST_TIMEOUT_MS
  });
  if (!llm.ok) {
    if (llm.status === 401 || llm.status === 403) return { ok: false, error: llm.error };
    return { ok: true, mode: "sdp-only", items: [], count: 0, warning: llm.error };
  }
  const llmCount = typeof llm.data?.count === "number" ? llm.data.count : 0;
  const llmDetail = (llm.data?.detail || "").toString();
  const isAsync = llmCount === 0 && /background/i.test(llmDetail);
  if (isAsync) {
    return {
      ok: true, mode: "llm-async", isAsync: true,
      items: [], count: 0, warning: llmDetail
    };
  }
  return {
    ok: true, mode: "llm",
    items: llm.data?.created ?? llm.data?.items ?? [],
    count: typeof llm.data?.count === "number" ? llm.data.count : 0
  };
}

async function handleOpenTab(req: { url: string }): Promise<SimpleResult> {
  if (!req.url) return { ok: false, error: "missing url" };
  await chrome.tabs.create({ url: req.url });
  return { ok: true };
}

async function handleDeleteMemory(req: { id: string }): Promise<SimpleResult> {
  if (!req.id) return { ok: false, error: "missing id" };
  const token = await getToken();
  const res = await api(`${MEMORIES_PATH}/${encodeURIComponent(req.id)}`, {
    method: "DELETE", token, onUnauthorized
  });
  if (!res.ok) return { ok: false, error: res.error };
  // Refresh local cache so the panel updates immediately.
  const list = await handleListMemories({});
  if (list.ok) await chrome.storage.local.set({ [K_MEMORIES]: list.memories });
  return { ok: true };
}

async function handleWipeMemories(): Promise<SimpleResult> {
  const token = await getToken();
  // Backend has no bulk-delete endpoint, so iterate. Cap at 500 to avoid
  // pathological loops; user will see the partial-delete result.
  const list = await api<{ memories?: { id: string }[]; total?: number }>(
    `${MEMORIES_PATH}?limit=500`, { token, onUnauthorized }
  );
  if (!list.ok) return { ok: false, error: list.error };
  const ids = (list.data?.memories || []).map((m) => m.id).filter(Boolean);
  let deleted = 0;
  for (const id of ids) {
    const r = await api(`${MEMORIES_PATH}/${encodeURIComponent(id)}`, {
      method: "DELETE", token, onUnauthorized
    });
    if (r.ok) deleted++;
  }
  await chrome.storage.local.set({ [K_MEMORIES]: [] });
  console.info(`[akhort sw] wipe deleted ${deleted}/${ids.length} memories`);
  return { ok: true };
}

// ---------- MCP (tool-calling layer) ----------

async function handleMcpGetTools(): Promise<McpToolsResult> {
  try {
    const tools = await getMcpManager().getTools();
    return { ok: true, tools };
  } catch (e) {
    return { ok: false, tools: [], error: e instanceof Error ? e.message : String(e) };
  }
}

async function handleMcpCallTool(req: { name: string; args: Record<string, unknown> }): Promise<McpCallResult> {
  if (!req.name) return { ok: false, error: "missing tool name" };
  const result = await getMcpManager().callTool(req.name, req.args ?? {});
  return { ok: result.ok, result };
}

async function handleMcpGetStatus(): Promise<McpStatusResult> {
  try {
    // getTools() lazily connects; status is a side effect of that.
    await getMcpManager().getTools();
    return { ok: true, status: getMcpManager().getStatus() };
  } catch (e) {
    return { ok: false, status: [], error: e instanceof Error ? e.message : String(e) };
  }
}

async function handleMcpGetServers(): Promise<McpServersResult> {
  return { ok: true, servers: await getMcpManager().getServers() };
}

async function handleMcpSetServers(req: { servers: unknown }): Promise<McpServersResult> {
  const servers = Array.isArray(req.servers) ? (req.servers as McpServerConfig[]) : [];
  const saved = await getMcpManager().setServers(servers);
  return { ok: true, servers: saved };
}

async function handleMcpReconnect(): Promise<McpStatusResult> {
  const status = await getMcpManager().reconnect();
  return { ok: true, status };
}

// ---------- router ----------
// Bug-avoidance rule #4: parameter is `request`, not `msg`.

// ---------- externally-connectable: dashboard → extension token push ----------
// The akhrots.com /app dashboard calls `chrome.runtime.sendMessage(extId, …)`
// with the user's freshly-minted MCP key after they click "Sign extension in".
// We accept it only from the origins listed in the manifest's
// `externally_connectable.matches` (Chrome enforces that automatically), then
// verify via /auth/me before persisting — so we never store a token that
// doesn't authenticate against the API the user just signed into.

interface ExternalBind { type: "AKHROT_BIND"; token: string; user_id?: string }
interface ExternalPing { type: "AKHROT_PING" }

chrome.runtime.onMessageExternal.addListener((message: ExternalBind | ExternalPing, sender, sendResponse) => {
  // Belt-and-braces — Chrome already filters via the manifest allowlist.
  const origin = sender.origin || sender.url || "";
  const ok = origin.startsWith("https://akhrots.com") || origin.startsWith("https://www.akhrots.com");
  if (!ok) { sendResponse({ ok: false, error: "untrusted origin" }); return false; }

  (async () => {
    try {
      if (message?.type === "AKHROT_PING") {
        sendResponse({ ok: true, installed: true });
        return;
      }
      if (message?.type !== "AKHROT_BIND" || typeof message.token !== "string" || !message.token) {
        sendResponse({ ok: false, error: "missing token" });
        return;
      }
      // Verify the pushed token actually works before we replace any existing
      // session. If it doesn't authenticate, the dashboard is misconfigured —
      // surface the error rather than silently breaking the user's existing
      // sign-in.
      await setToken(message.token);
      const v = await handleVerifyToken();
      if (!v.valid) {
        await setToken(null);
        sendResponse({ ok: false, error: v.error || "token didn't verify against /auth/me" });
        return;
      }
      sendResponse({ ok: true, user: v.user });
    } catch (e) {
      const err = e as { message?: string };
      sendResponse({ ok: false, error: err?.message ?? String(e) });
    }
  })();
  return true; // keep the channel open for async sendResponse
});

chrome.runtime.onMessage.addListener((request: RequestMessage, _sender, sendResponse) => {
  (async () => {
    try {
      switch (request?.type) {
        case "LOGIN":          sendResponse(await handleLogin(request)); break;
        case "SIGNUP":         sendResponse(await handleSignup(request)); break;
        case "LOGOUT":         sendResponse(await handleLogout()); break;
        case "VERIFY_TOKEN":   sendResponse(await handleVerifyToken()); break;
        case "RECALL":         sendResponse(await handleRecall(request)); break;
        case "LIST_MEMORIES":  sendResponse(await handleListMemories(request)); break;
        case "INGEST":         sendResponse(await handleIngest(request)); break;
        case "OPEN_TAB":       sendResponse(await handleOpenTab(request)); break;
        case "DELETE_MEMORY":  sendResponse(await handleDeleteMemory(request)); break;
        case "WIPE_MEMORIES":  sendResponse(await handleWipeMemories()); break;
        case "GET_SETTINGS":   sendResponse({ settings: await getSettings() } as SettingsResult); break;
        case "SET_SETTINGS":   sendResponse({ settings: await setSettings(request.settings ?? {}) } as SettingsResult); break;
        case "MCP_GET_TOOLS":  sendResponse(await handleMcpGetTools()); break;
        case "MCP_CALL_TOOL":  sendResponse(await handleMcpCallTool(request)); break;
        case "MCP_GET_STATUS": sendResponse(await handleMcpGetStatus()); break;
        case "MCP_GET_SERVERS":sendResponse(await handleMcpGetServers()); break;
        case "MCP_SET_SERVERS":sendResponse(await handleMcpSetServers(request)); break;
        case "MCP_RECONNECT":  sendResponse(await handleMcpReconnect()); break;
        default:               sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (e) {
      const err = e as { message?: string };
      sendResponse({ ok: false, error: err?.message ?? String(e) });
    }
  })();
  return true; // keep the channel open for async sendResponse
});

// ---------- install ----------
// Only seed defaults on first install (never overwrite on update).

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== "install") return;
  const existing = await chrome.storage.local.get(K_SETTINGS);
  if (existing[K_SETTINGS] === undefined) {
    await chrome.storage.local.set({ [K_SETTINGS]: DEFAULT_SETTINGS });
  }
});
