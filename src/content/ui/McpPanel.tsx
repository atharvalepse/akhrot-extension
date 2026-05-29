// Akhort — MCP inner view for the expanded panel.
// Shows server connection status, the aggregated tool list, an "Insert
// instructions" action, a reconnect control, and the auto-loop toggles.

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { useExtensionState } from "../../shared/state";
import { mcpInsertInstructions, mcpRunCall, subscribePending } from "../mcp/loop";
import type { ParsedToolCall } from "../../shared/mcp";

export default function McpPanel() {
  const { state, actions } = useExtensionState();
  const { mcpServers, mcpTools, mcpStatus, settings } = state;
  const [pending, setPending] = useState<ParsedToolCall[]>([]);

  // Kick a status/tool refresh whenever this view mounts.
  useEffect(() => { actions.refreshMcp(); }, [actions]);
  // Subscribe to this tab's detected-but-not-run calls (manual mode).
  useEffect(() => subscribePending(setPending), []);

  const connectedCount = mcpStatus.filter((s) => s.connected).length;
  const hasServers = mcpServers.length > 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.18 }}
      className="akhort-mcp"
    >
      <div className="akhort-mcp-statusbar">
        <span className="akhort-mcp-statusdot" data-on={connectedCount > 0} />
        <span className="akhort-mcp-statustext">
          {hasServers
            ? `${connectedCount}/${mcpServers.length} connected · ${mcpTools.length} tools`
            : "No MCP servers configured"}
        </span>
        <button type="button" className="akhort-mcp-mini" onClick={() => actions.reconnectMcp()}>
          Reconnect
        </button>
      </div>

      {!hasServers ? (
        <div className="akhort-empty">
          Add a remote MCP server in the Akhort toolbar popup to get started.
        </div>
      ) : (
        <>
          {mcpStatus.some((s) => !s.connected && s.error) && (
            <div className="akhort-mcp-errors">
              {mcpStatus.filter((s) => !s.connected && s.error).map((s) => (
                <div key={s.serverId} className="akhort-mcp-error">
                  <strong>{s.name}</strong>: {s.error}
                </div>
              ))}
            </div>
          )}

          {pending.length > 0 && (
            <div className="akhort-mcp-pending">
              <div className="akhort-mcp-pending-head">Pending tool calls</div>
              {pending.map((c) => (
                <div key={c.callId + c.signature} className="akhort-mcp-pending-row">
                  <span className="akhort-mcp-pending-name">{c.name}</span>
                  <button type="button" className="akhort-mcp-run" onClick={() => mcpRunCall(c)}>Run</button>
                </div>
              ))}
            </div>
          )}

          <div className="akhort-mcp-tools">
            {mcpTools.length === 0 ? (
              <div className="akhort-empty">No tools available</div>
            ) : (
              mcpTools.map((t) => (
                <div key={(t.serverId ?? "") + t.name} className="akhort-mcp-tool">
                  <div className="akhort-mcp-tool-name">{t.name}</div>
                  {t.description && <div className="akhort-mcp-tool-desc">{t.description}</div>}
                </div>
              ))
            )}
          </div>

          <button
            type="button"
            className="akhort-mcp-insert"
            onClick={() => mcpInsertInstructions()}
            disabled={mcpTools.length === 0}
          >
            Insert MCP instructions into chat
          </button>
        </>
      )}

      <div className="akhort-mcp-toggles">
        <Toggle
          label="MCP enabled"
          value={settings.mcpEnabled}
          onChange={(v) => actions.updateSettings({ mcpEnabled: v })}
        />
        <Toggle
          label="Auto-execute calls"
          value={settings.mcpAutoExecute}
          onChange={(v) => actions.updateSettings({ mcpAutoExecute: v })}
          disabled={!settings.mcpEnabled}
        />
        <Toggle
          label="Auto-insert result"
          value={settings.mcpAutoInsert}
          onChange={(v) => actions.updateSettings({ mcpAutoInsert: v })}
          disabled={!settings.mcpEnabled}
        />
        <Toggle
          label="Auto-submit"
          value={settings.mcpAutoSubmit}
          onChange={(v) => actions.updateSettings({ mcpAutoSubmit: v })}
          disabled={!settings.mcpEnabled || !settings.mcpAutoInsert}
        />
      </div>
    </motion.div>
  );
}

function Toggle({
  label,
  value,
  onChange,
  disabled
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={"akhort-mcp-toggle" + (value ? " is-on" : "") + (disabled ? " is-disabled" : "")}
      onClick={() => !disabled && onChange(!value)}
      disabled={disabled}
    >
      <span className="akhort-mcp-toggle-track"><span className="akhort-mcp-toggle-thumb" /></span>
      <span className="akhort-mcp-toggle-label">{label}</span>
    </button>
  );
}
