// Akhort — MCP tool-call parser.
//
// The model is instructed to emit tool calls as literal text in this shape
// (mirrors MCP SuperAssistant / Anthropic tags), usually inside a ```xml fence:
//
//   <function_calls>
//   <invoke name="FUNCTION_NAME" call_id="N">
//   <parameter name="P1">VALUE</parameter>
//   <parameter name="P2">{"json": true}</parameter>
//   </invoke>
//   </function_calls>
//
// We scrape the rendered assistant message text and pull out the call(s).
// Parsing is regex-based on purpose: the output "is not expected to be valid
// XML" — values may themselves contain angle brackets.

import type { ParsedToolCall } from "../../shared/mcp";

const DETECT_RE = /<function_calls>|<invoke\s+name=|<parameter\s+name=/;
const INVOKE_RE = /<invoke\s+name="([^"]+)"(?:\s+call_id="([^"]*)")?\s*>([\s\S]*?)<\/invoke>/g;
const PARAM_RE = /<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/g;

/** Quick gate: does this text contain anything that looks like a tool call? */
export function looksLikeToolCall(text: string): boolean {
  return !!text && DETECT_RE.test(text);
}

/** True once the block is fully streamed (has its closing tag). */
export function isComplete(text: string): boolean {
  return /<\/function_calls>/.test(text) || /<\/invoke>\s*$/.test(text.trim());
}

function coerceValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  // Lists/objects come through as JSON per the instructions; parse those.
  // Scalars are kept as raw strings here — the loop applies schema-aware
  // coercion (string→number/boolean) once it knows the tool's input types, so
  // we don't wrongly turn an all-digit string id into a number at parse time.
  const first = trimmed[0];
  if (first === "{" || first === "[") {
    try { return JSON.parse(trimmed); } catch { /* fall through to raw */ }
  }
  return raw; // preserve internal whitespace for multi-line scalar values
}

function signatureOf(name: string, params: Record<string, unknown>): string {
  const keys = Object.keys(params).sort();
  const norm = keys.map((k) => `${k}=${JSON.stringify(params[k])}`).join("&");
  return `${name}(${norm})`;
}

/**
 * Parse every <invoke> in the text. Each invoke may declare a call_id; when
 * absent we synthesise a stable one from its position so dedupe still works.
 */
export function parseToolCalls(text: string): ParsedToolCall[] {
  if (!looksLikeToolCall(text)) return [];
  const out: ParsedToolCall[] = [];

  INVOKE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = INVOKE_RE.exec(text)) !== null) {
    const name = m[1];
    const callId = (m[2] && m[2].length ? m[2] : String(idx + 1));
    const inner = m[3] || "";

    const params: Record<string, unknown> = {};
    PARAM_RE.lastIndex = 0;
    let p: RegExpExecArray | null;
    while ((p = PARAM_RE.exec(inner)) !== null) {
      params[p[1]] = coerceValue(p[2]);
    }

    out.push({ name, callId, params, signature: signatureOf(name, params) });
    idx++;
  }
  return out;
}
