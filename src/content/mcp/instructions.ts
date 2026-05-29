// Akhort — MCP instruction prompt generator + result formatter.
//
// generateInstructions() builds the system-prompt text the user inserts once per
// chat so the model knows (a) the exact tool-call format we can parse and (b)
// which tools exist. Ported from MCP SuperAssistant's instructionGenerator.ts,
// trimmed to the parts our parser actually relies on.

import type { McpTool, McpJsonSchema } from "../../shared/mcp";

const TEMPLATE_HEAD = `[Start Fresh Session from here][IMPORTANT]

<SYSTEM>
You are SuperAssistant, able to invoke functions to help answer the user's question. In this environment you have access to a set of tools. You do NOT have the ability to inspect files or interact with external resources except by invoking the functions listed below.

Function Call Structure:
- Wrap ALL function calls in an \`\`\`xml code block.
- Wrap all function calls in a single <function_calls> tag.
- Each function call uses an <invoke> tag with a "name" attribute and a "call_id" attribute.
- Parameters use <parameter> tags with a "name" attribute.
- String/scalar parameters are written directly as the value.
- List/object parameters MUST be written as valid JSON.
- Include all required parameters; include optional parameters only when needed.
- If a parameter value itself contains XML, write it directly (do NOT use CDATA).

About call_id="$CALL_ID":
- A unique identifier for the function call, a number incremented by 1 for each new call, starting at 1.

Rules:
1. ALWAYS analyze which function call is appropriate for the task.
2. ALWAYS format calls EXACTLY as specified below.
3. NEVER skip required parameters.
4. NEVER invent functions that are not listed under AVAILABLE TOOLS.
5. ALWAYS wait for the function result before continuing.
6. After invoking a function, STOP — do not write anything after the closing tag.
7. NEVER invoke more than one function in a single response.
8. NEVER generate or fabricate a <function_result> block yourself — it is provided to you.
9. Do NOT emit <function_calls> inside your reasoning; any such tag is executed.

Use this exact format:

\`\`\`xml
<function_calls>
<invoke name="$FUNCTION_NAME" call_id="$CALL_ID">
<parameter name="$PARAMETER_NAME">$PARAMETER_VALUE</parameter>
</invoke>
</function_calls>
\`\`\`

The output is not expected to be valid XML and is parsed with regular expressions. If the user gives an exact value for a parameter (e.g. in quotes), use it EXACTLY. Do not make up values for optional parameters.
</SYSTEM>`;

function typeLabel(schema?: McpJsonSchema): string {
  if (!schema) return "any";
  if (schema.enum && schema.enum.length) return `enum(${schema.enum.map((e) => JSON.stringify(e)).join(", ")})`;
  if (schema.type === "array") return `array<${typeLabel(schema.items)}>`;
  return schema.type || "any";
}

function renderParams(schema: McpJsonSchema | undefined, indent: string): string[] {
  if (!schema || !schema.properties) return [];
  const required = new Set(schema.required ?? []);
  const lines: string[] = [];
  for (const [name, prop] of Object.entries(schema.properties)) {
    const req = required.has(name) ? "required" : "optional";
    const desc = prop.description ? ` — ${prop.description}` : "";
    lines.push(`${indent}- ${name} (${typeLabel(prop)}, ${req})${desc}`);
    // One level of nesting is enough for a readable prompt.
    if (prop.type === "object" && prop.properties) {
      lines.push(...renderParams(prop, indent + "  "));
    }
  }
  return lines;
}

function renderTool(tool: McpTool): string {
  const lines: string[] = [`### ${tool.name}`];
  if (tool.description) lines.push(tool.description.trim());
  const params = renderParams(tool.inputSchema, "");
  if (params.length) {
    lines.push("Parameters:");
    lines.push(...params);
  } else {
    lines.push("Parameters: none");
  }
  return lines.join("\n");
}

export function generateInstructions(tools: McpTool[]): string {
  const toolBlock =
    tools.length === 0
      ? "(No tools are currently available — connect an MCP server first.)"
      : tools.map(renderTool).join("\n\n");

  return `${TEMPLATE_HEAD}

## AVAILABLE TOOLS

${toolBlock}`;
}

// ----- result wrapping (fed back to the model) -----

export function wrapFunctionResult(callId: string, content: string): string {
  return `<function_result call_id="${callId}">\n${content}\n</function_result>`;
}
