// Akhort — MCP manager (background service worker).
//
// Owns one McpClient per configured server, aggregates their tools into a flat
// list (remembering which server owns each tool name), routes tools/call to the
// owning server, and mirrors the live tool list + connection status into
// chrome.storage.local so the panel + popup update reactively.

import { McpClient } from "./client";
import type {
  McpServerConfig,
  McpTool,
  McpToolResult,
  McpConnectionStatus
} from "../../shared/mcp";
import { K_MCP_SERVERS, K_MCP_TOOLS, K_MCP_STATUS } from "../../shared/storage";

export class McpManager {
  private clients = new Map<string, McpClient>();
  private toolOwner = new Map<string, string>(); // toolName -> serverId
  private tools: McpTool[] = [];
  private status: McpConnectionStatus[] = [];
  private connecting: Promise<void> | null = null;

  // ---------- config ----------

  async getServers(): Promise<McpServerConfig[]> {
    const o = await chrome.storage.local.get(K_MCP_SERVERS);
    return (o[K_MCP_SERVERS] as McpServerConfig[] | undefined) ?? [];
  }

  async setServers(servers: McpServerConfig[]): Promise<McpServerConfig[]> {
    await chrome.storage.local.set({ [K_MCP_SERVERS]: servers });
    await this.reconnect();
    return servers;
  }

  // ---------- connections ----------

  /** (Re)build every client from the persisted config and refresh tools/status. */
  async reconnect(): Promise<McpConnectionStatus[]> {
    // Collapse concurrent reconnects.
    if (this.connecting) {
      await this.connecting;
      return this.status;
    }
    this.connecting = this.doConnect();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
    return this.status;
  }

  private async doConnect(): Promise<void> {
    for (const c of this.clients.values()) c.dispose();
    this.clients.clear();
    this.toolOwner.clear();

    const servers = (await this.getServers()).filter((s) => s.enabled);
    const tools: McpTool[] = [];
    const status: McpConnectionStatus[] = [];

    // Connect in parallel; one bad server must not block the others.
    await Promise.all(
      servers.map(async (server) => {
        const client = new McpClient(server);
        this.clients.set(server.id, client);
        try {
          const serverTools = await client.listTools();
          for (const t of serverTools) {
            // First server to claim a tool name wins; later dupes are skipped.
            if (this.toolOwner.has(t.name)) continue;
            this.toolOwner.set(t.name, server.id);
            tools.push(t);
          }
          status.push({
            serverId: server.id,
            name: server.name,
            connected: true,
            toolCount: serverTools.length
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          status.push({ serverId: server.id, name: server.name, connected: false, toolCount: 0, error: msg });
        }
      })
    );

    this.tools = tools;
    this.status = status;
    await chrome.storage.local.set({ [K_MCP_TOOLS]: tools, [K_MCP_STATUS]: status });
  }

  /** Connect lazily if we have configured servers but no live clients yet. */
  private async ensureConnected(): Promise<void> {
    if (this.clients.size === 0) {
      const servers = await this.getServers();
      if (servers.some((s) => s.enabled)) await this.reconnect();
    }
  }

  // ---------- tools ----------

  async getTools(): Promise<McpTool[]> {
    await this.ensureConnected();
    return this.tools;
  }

  getStatus(): McpConnectionStatus[] {
    return this.status;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    await this.ensureConnected();
    const serverId = this.toolOwner.get(name);
    if (!serverId) return { ok: false, content: "", isError: true, error: `unknown tool: ${name}` };
    const client = this.clients.get(serverId);
    if (!client) return { ok: false, content: "", isError: true, error: `server not connected for tool: ${name}` };
    try {
      return await client.callTool(name, args);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, content: "", isError: true, error: msg };
    }
  }
}

let _manager: McpManager | null = null;
export function getMcpManager(): McpManager {
  if (!_manager) _manager = new McpManager();
  return _manager;
}
