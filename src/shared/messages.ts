// Akhort — typed runtime.sendMessage wrapper.
// Content scripts + popup both go through this so we have one place that
// (a) types the protocol and (b) normalizes errors.

import type {
  RequestMessage,
  AuthResult,
  VerifyResult,
  MemoryListResult,
  IngestResult,
  SettingsResult,
  SimpleResult
} from "./types";
import type {
  McpToolsResult,
  McpCallResult,
  McpStatusResult,
  McpServersResult
} from "./mcp";

type ResponseFor<R extends RequestMessage["type"]> =
  R extends "LOGIN" | "SIGNUP"  ? AuthResult :
  R extends "LOGOUT"            ? SimpleResult :
  R extends "VERIFY_TOKEN"      ? VerifyResult :
  R extends "RECALL"            ? MemoryListResult :
  R extends "LIST_MEMORIES"     ? MemoryListResult :
  R extends "INGEST"            ? IngestResult :
  R extends "DELETE_MEMORY"     ? SimpleResult :
  R extends "WIPE_MEMORIES"     ? SimpleResult :
  R extends "OPEN_TAB"          ? SimpleResult :
  R extends "GET_SETTINGS"      ? SettingsResult :
  R extends "SET_SETTINGS"      ? SettingsResult :
  R extends "MCP_GET_TOOLS"     ? McpToolsResult :
  R extends "MCP_CALL_TOOL"     ? McpCallResult :
  R extends "MCP_GET_STATUS"    ? McpStatusResult :
  R extends "MCP_GET_SERVERS"   ? McpServersResult :
  R extends "MCP_SET_SERVERS"   ? McpServersResult :
  R extends "MCP_RECONNECT"     ? McpStatusResult :
  never;

export function send<M extends RequestMessage>(msg: M): Promise<ResponseFor<M["type"]>> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message } as ResponseFor<M["type"]>);
          return;
        }
        resolve((res ?? { ok: false, error: "empty response" }) as ResponseFor<M["type"]>);
      });
    } catch (e) {
      const err = e as { message?: string };
      resolve({ ok: false, error: err?.message ?? String(e) } as ResponseFor<M["type"]>);
    }
  });
}
