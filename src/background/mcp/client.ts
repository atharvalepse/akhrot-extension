// Akhort — MCP client (background service worker).
//
// A hand-rolled JSON-RPC 2.0 client speaking the two remote MCP transports:
//   • "http" — Streamable HTTP (the modern transport): every request is a POST
//     to the single server URL; the reply comes back either as application/json
//     or as a one-shot text/event-stream containing the JSON-RPC response.
//   • "sse"  — the legacy HTTP+SSE transport: a long-lived GET stream delivers
//     an `endpoint` event (the POST URL) then `message` events carrying replies;
//     requests are POSTed to that endpoint and correlated back by id.
//
// We deliberately do NOT use @modelcontextprotocol/sdk: its SSE transport relies
// on the `EventSource` global, which does not exist inside an MV3 service worker.
// fetch + ReadableStream is available there, so we parse SSE frames ourselves.

import type {
  McpServerConfig,
  McpTool,
  McpToolResult,
  McpJsonSchema
} from "../../shared/mcp";

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "akhort", version: "0.1.0" };

const DEFAULT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolsListResult {
  tools?: Array<{ name: string; description?: string; inputSchema?: McpJsonSchema }>;
}

interface ToolCallResultRaw {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
}

interface PendingEntry {
  resolve: (r: JsonRpcResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class McpClient {
  readonly config: McpServerConfig;
  private nextId = 1;
  private sessionId: string | null = null;
  private initialized = false;

  // SSE-transport only:
  private sseEndpoint: string | null = null;
  private sseReady: Promise<void> | null = null;
  private pending = new Map<number, PendingEntry>();
  private sseAbort: AbortController | null = null;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  // ---------- public API ----------

  async ensureReady(): Promise<void> {
    if (this.initialized) return;
    if (this.config.transport === "sse") await this.openSseStream();
    await this.initialize();
  }

  async listTools(): Promise<McpTool[]> {
    await this.ensureReady();
    const res = await this.request("tools/list", {});
    if (res.error) throw new Error(res.error.message);
    const result = (res.result ?? {}) as ToolsListResult;
    return (result.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      serverId: this.config.id
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    await this.ensureReady();
    const res = await this.request("tools/call", { name, arguments: args ?? {} }, CALL_TIMEOUT_MS);
    if (res.error) {
      return { ok: false, content: "", isError: true, error: res.error.message };
    }
    const raw = (res.result ?? {}) as ToolCallResultRaw;
    const content = flattenContent(raw.content);
    return { ok: !raw.isError, content, isError: !!raw.isError };
  }

  dispose(): void {
    this.sseAbort?.abort();
    this.sseAbort = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("client disposed"));
    }
    this.pending.clear();
    this.initialized = false;
    this.sseEndpoint = null;
    this.sseReady = null;
    this.sessionId = null;
  }

  // ---------- handshake ----------

  private async initialize(): Promise<void> {
    const res = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO
    });
    if (res.error) throw new Error(`initialize failed: ${res.error.message}`);
    this.initialized = true;
    // Fire-and-forget the initialized notification (no response expected).
    await this.notify("notifications/initialized");
  }

  // ---------- transport-agnostic request dispatch ----------

  private request(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<JsonRpcResponse> {
    return this.config.transport === "sse"
      ? this.requestSse(method, params, timeoutMs)
      : this.requestHttp(method, params, timeoutMs);
  }

  private async notify(method: string, params?: unknown): Promise<void> {
    const body: JsonRpcRequest = { jsonrpc: "2.0", method, params };
    const target = this.config.transport === "sse" ? this.sseEndpoint : this.config.url;
    if (!target) return;
    try {
      await fetch(target, { method: "POST", headers: this.headers(), body: JSON.stringify(body) });
    } catch {
      /* notifications are best-effort */
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {})
    };
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    return h;
  }

  // ---------- Streamable HTTP transport ----------

  private async requestHttp(method: string, params: unknown, timeoutMs: number): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const body: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.config.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
    } catch (e) {
      clearTimeout(timer);
      const err = e as { name?: string; message?: string };
      throw new Error(err?.name === "AbortError" ? `timeout after ${timeoutMs}ms` : `network: ${err?.message ?? String(e)}`);
    }
    clearTimeout(timer);

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    }

    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/event-stream") && res.body) {
      const msg = await readSseForId(res.body, id);
      if (!msg) throw new Error("no JSON-RPC response in event stream");
      return msg;
    }
    return (await res.json()) as JsonRpcResponse;
  }

  // ---------- legacy HTTP+SSE transport ----------

  private openSseStream(): Promise<void> {
    if (this.sseReady) return this.sseReady;
    this.sseReady = new Promise<void>((resolveReady, rejectReady) => {
      this.sseAbort = new AbortController();
      fetch(this.config.url, {
        method: "GET",
        headers: { accept: "text/event-stream", ...(this.config.headers ?? {}) },
        signal: this.sseAbort.signal
      })
        .then((res) => {
          if (!res.ok || !res.body) {
            rejectReady(new Error(`SSE connect failed: HTTP ${res.status}`));
            return;
          }
          // Background read loop — resolves pending requests as messages arrive.
          this.pumpSse(res.body, resolveReady, rejectReady);
        })
        .catch((e) => rejectReady(e instanceof Error ? e : new Error(String(e))));
    });
    return this.sseReady;
  }

  private async pumpSse(
    body: ReadableStream<Uint8Array>,
    resolveReady: () => void,
    rejectReady: (e: Error) => void
  ): Promise<void> {
    try {
      for await (const evt of parseSseFrames(body)) {
        if (evt.event === "endpoint") {
          this.sseEndpoint = resolveUrl(this.config.url, evt.data.trim());
          resolveReady();
          continue;
        }
        // default + "message" events carry JSON-RPC payloads
        let msg: JsonRpcResponse | null = null;
        try { msg = JSON.parse(evt.data) as JsonRpcResponse; } catch { continue; }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            entry.resolve(msg);
          }
        }
      }
      // Stream ended.
      this.failAllPending(new Error("SSE stream closed"));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      rejectReady(err);
      this.failAllPending(err);
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
    this.initialized = false;
    this.sseReady = null;
  }

  private async requestSse(method: string, params: unknown, timeoutMs: number): Promise<JsonRpcResponse> {
    await this.openSseStream();
    if (!this.sseEndpoint) throw new Error("SSE endpoint not established");

    const id = this.nextId++;
    const body: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    const promise = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });

    const res = await fetch(this.sseEndpoint, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body)
    }).catch((e) => {
      const entry = this.pending.get(id);
      if (entry) { clearTimeout(entry.timer); this.pending.delete(id); }
      throw e instanceof Error ? e : new Error(String(e));
    });
    // Some servers reply on the POST itself rather than the stream.
    if (res && res.ok) {
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        const direct = (await res.json().catch(() => null)) as JsonRpcResponse | null;
        if (direct && typeof direct.id === "number" && direct.id === id) {
          const entry = this.pending.get(id);
          if (entry) { clearTimeout(entry.timer); this.pending.delete(id); }
          return direct;
        }
      }
    }
    return promise;
  }
}

// ---------- helpers ----------

function flattenContent(content: ToolCallResultRaw["content"]): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "image") return "[image content]";
      if (part.type === "resource") return "[resource content]";
      try { return JSON.stringify(part); } catch { return ""; }
    })
    .filter(Boolean)
    .join("\n");
}

function resolveUrl(base: string, maybeRelative: string): string {
  try { return new URL(maybeRelative, base).toString(); } catch { return maybeRelative; }
}

interface SseFrame { event: string; data: string }

/** Async-iterate SSE frames out of a byte stream (handles multi-line data). */
async function* parseSseFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      // Frames are separated by a blank line (\n\n). Tolerate \r\n.
      while ((sep = indexOfFrameEnd(buffer)) !== -1) {
        const rawFrame = buffer.slice(0, sep);
        buffer = buffer.slice(sep).replace(/^(\r?\n){1,2}/, "");
        yield parseFrame(rawFrame);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function indexOfFrameEnd(buf: string): number {
  const a = buf.indexOf("\n\n");
  const b = buf.indexOf("\r\n\r\n");
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

function parseFrame(raw: string): SseFrame {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith(":")) continue; // comment / heartbeat
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    const val = idx === -1 ? "" : line.slice(idx + 1).replace(/^ /, "");
    if (field === "event") event = val;
    else if (field === "data") dataLines.push(val);
  }
  return { event, data: dataLines.join("\n") };
}

/** One-shot: read an event-stream POST response for the JSON-RPC reply to `id`. */
async function readSseForId(stream: ReadableStream<Uint8Array>, id: number): Promise<JsonRpcResponse | null> {
  for await (const frame of parseSseFrames(stream)) {
    if (!frame.data) continue;
    let msg: JsonRpcResponse | null = null;
    try { msg = JSON.parse(frame.data) as JsonRpcResponse; } catch { continue; }
    // Skip server notifications (no id); return once our response arrives.
    if (msg && msg.id === id) return msg;
  }
  return null;
}
