// Akhort — MCP (Model Context Protocol) shared types.
//
// This is the second capability layer alongside the memory layer: it lets the
// LLM on a chat site actually call tools exposed by *remote* MCP servers.
//
// Scope decisions (locked with the user):
//   • Remote MCP only — the service worker talks directly to https MCP server
//     URLs over Streamable HTTP (primary) or SSE (fallback). No local proxy,
//     no stdio servers.
//   • Full-auto by default — detect call → execute → insert result → submit.
//
// Wire formats mirror MCP SuperAssistant so the model's tool-call output and
// our result wrapper are byte-compatible with that ecosystem:
//   call   → ```xml <function_calls><invoke name=".." call_id="N">
//              <parameter name="..">..</parameter></invoke></function_calls> ```
//   result → <function_result call_id="N"> .. </function_result>

export type McpTransport = "http" | "sse";

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  /** Extra request headers, e.g. { Authorization: "Bearer ..." }. */
  headers?: Record<string, string>;
  enabled: boolean;
}

/** A tool advertised by an MCP server (JSON-Schema input). */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: McpJsonSchema;
  /** Which server config this tool came from (filled in by the manager). */
  serverId?: string;
}

/** Minimal JSON-Schema shape we render in the instruction prompt. */
export interface McpJsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, McpJsonSchema>;
  items?: McpJsonSchema;
  required?: string[];
  enum?: unknown[];
  [k: string]: unknown;
}

export interface McpToolResult {
  ok: boolean;
  /** Flattened text content of the tool result. */
  content: string;
  isError?: boolean;
  error?: string;
}

export interface McpConnectionStatus {
  serverId: string;
  name: string;
  connected: boolean;
  toolCount: number;
  error?: string;
}

/** A single tool call parsed out of a rendered assistant message. */
export interface ParsedToolCall {
  name: string;
  callId: string;
  params: Record<string, unknown>;
  /** Stable signature (name + sorted params) used to dedupe re-renders. */
  signature: string;
}

// ----- runtime message protocol (extends shared/types RequestMessage) -----

export type McpRequestMessage =
  | { type: "MCP_GET_TOOLS" }
  | { type: "MCP_CALL_TOOL"; name: string; args: Record<string, unknown> }
  | { type: "MCP_GET_STATUS" }
  | { type: "MCP_GET_SERVERS" }
  | { type: "MCP_SET_SERVERS"; servers: McpServerConfig[] }
  | { type: "MCP_RECONNECT" };

export interface McpToolsResult {
  ok: boolean;
  tools: McpTool[];
  error?: string;
}

export interface McpCallResult {
  ok: boolean;
  result?: McpToolResult;
  error?: string;
}

export interface McpStatusResult {
  ok: boolean;
  status: McpConnectionStatus[];
  error?: string;
}

export interface McpServersResult {
  ok: boolean;
  servers: McpServerConfig[];
  error?: string;
}
