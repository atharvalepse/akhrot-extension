// Akhort — backend HTTP wrappers.
// Used inside the service worker (where host_permissions bypass CORS).

import type { Memory } from "./types";

// The production API is fronted by nginx + Let's Encrypt at akhrots.com
// (which proxies /api/* and /auth/* to FastAPI on :8000). Talking to the raw
// VM IP over HTTP technically works but is brittle — no TLS, pinned to one
// machine, and Chrome's Private Network Access could start blocking it from
// extension contexts in a future version. The host_permissions entry already
// allows https://akhrots.com/* so we just talk to the public hostname.
export const API_BASE = "https://akhrots.com";
// The live backend mounts memory routes under /api. Bare /memory/* returns 404
// even with a valid token (the 401 you see without one comes from the auth
// middleware short-circuiting before route resolution — misleading).
//   • MEMORY_BASE   → action routes: /api/memory/{recall,ingest,sdp_ingest}
//   • MEMORIES_PATH → the listing/CRUD collection: GET /api/memories (paginated)
// These are genuinely different prefixes on the server (singular vs plural).
export const MEMORY_BASE = "/api/memory";
export const MEMORIES_PATH = "/api/memories";

export const FETCH_TIMEOUT_MS = 15_000;
// LLM ingest goes through Ollama + the cross-encoder. Live test on the new
// backend (34.44.188.233) clocked 74s for a 2-sentence pair; 90s left no
// margin for anything heavier. 120s gives the LLM path real headroom.
export const INGEST_TIMEOUT_MS = 120_000;

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  token?: string | null;
  timeoutMs?: number;
  onUnauthorized?: () => void | Promise<void>;
}

export async function api<T = unknown>(
  path: string,
  opts: ApiOptions = {}
): Promise<ApiResult<T>> {
  const {
    method = "GET",
    body,
    token = null,
    timeoutMs = FETCH_TIMEOUT_MS,
    onUnauthorized
  } = opts;

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
  } catch (e: unknown) {
    clearTimeout(timer);
    const err = e as { name?: string; message?: string };
    if (err?.name === "AbortError") {
      return { ok: false, status: 0, data: null, error: `timeout after ${timeoutMs}ms` };
    }
    return { ok: false, status: 0, data: null, error: `network: ${err?.message ?? String(e)}` };
  }
  clearTimeout(timer);

  let data: T | null = null;
  const ct = res.headers.get("content-type") || "";
  try {
    if (ct.includes("application/json")) data = (await res.json()) as T;
    else data = (await res.text()) as unknown as T;
  } catch {
    data = null;
  }

  if (token && res.status === 401 && onUnauthorized) {
    try { await onUnauthorized(); } catch { /* swallow */ }
  }

  if (!res.ok) {
    const d = data as { detail?: string; error?: string } | string | null;
    const detail =
      d && typeof d === "object"
        ? (d.detail || d.error || JSON.stringify(d))
        : typeof d === "string"
          ? d
          : "";
    return { ok: false, status: res.status, data, error: detail || res.statusText };
  }
  return { ok: true, status: res.status, data };
}

// ---- memory normalization ----
//
// The backend speaks TWO shapes:
//   A) Recall response:  {results: [{memory: ApiMemory, score, why}, …]}
//      → memory fields are NESTED under .memory; score + why are alongside.
//   B) List response:    {total, limit, offset, memories: ApiMemory[]}
//      → ApiMemory fields are FLAT at the top level; no score, no why.
//
// Both produce the same canonical {content, score, metadata{…}} the rest of
// the extension consumes. Every backend field is preserved (id, entity,
// attribute, value, cluster_id, source, confidence, importance, pinned,
// timestamp, summary_short, why) — earlier versions dropped most of them on
// the flat branch, which silently weakened the panel UI and the inject file.

interface ApiMemoryShape {
  id?: string;
  content?: string;
  summary_short?: string | null;
  text?: string;                  // legacy
  entity?: string | null;
  attribute?: string | null;
  value?: string | null;
  timestamp?: string;
  source?: string;
  confidence?: number;
  importance?: number;
  pinned?: boolean;
  cluster_id?: number | null;
}

interface RawMemoryItem extends ApiMemoryShape {
  // nested-shape additions (recall response)
  memory?: ApiMemoryShape;
  score?: number;
  why?: unknown;
  // legacy escape hatches
  metadata?: Memory["metadata"];
}

function toMemory(item: RawMemoryItem): Memory | null {
  if (!item || typeof item !== "object") return null;

  // The recall shape wraps ApiMemory inside `.memory`; the list shape puts
  // all ApiMemory fields at the top level. Either way: extract the field
  // bag, then carry everything across.
  const m: ApiMemoryShape = (item.memory && typeof item.memory === "object")
    ? item.memory
    : item;

  const content = (m.content || m.text || "").trim();
  if (!content) return null;

  return {
    content,
    score: typeof item.score === "number" ? item.score : 0,
    metadata: {
      id: m.id,
      timestamp: m.timestamp,
      entity: m.entity,
      attribute: m.attribute,
      value: m.value,
      source: m.source,
      confidence: m.confidence,
      importance: m.importance,
      pinned: m.pinned,
      cluster_id: m.cluster_id,
      summary_short: m.summary_short,
      why: item.why
    }
  };
}

export function normalizeMemories(data: unknown): Memory[] {
  if (!data) return [];
  let raw: RawMemoryItem[] = [];
  const d = data as Record<string, unknown>;
  if (Array.isArray(data))                    raw = data as RawMemoryItem[];
  else if (Array.isArray(d.results))          raw = d.results as RawMemoryItem[];
  else if (Array.isArray(d.memories))         raw = d.memories as RawMemoryItem[];
  else if (Array.isArray(d.items))            raw = d.items as RawMemoryItem[];

  const out: Memory[] = [];
  for (const item of raw) {
    const mem = toMemory(item);
    if (mem) out.push(mem);
  }
  return out;
}
