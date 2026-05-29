// Akhort — toolbar popup.
// Glassmorphic shell: soft purple blobs painted in the popup body, then a
// frosted card layered on top with backdrop-filter to pick them up. This
// matches the in-page panel's design language; popups have no "page behind"
// for backdrop-filter to blur, so we paint the scene ourselves.
//
// Sections (top → bottom):
//   • header (wordmark)
//   • greeting + email
//   • settings card (toggles: Enabled / Auto-inject / Show Panel / Ingest)
//   • MCP servers card (collapsible) — add/enable/disable/remove remote MCPs
//   • footer (sign out / Dashboard)

import { useState } from "react";
import { useExtensionState } from "../shared/state";
import type { ExtensionActions, ExtensionState } from "../shared/state";
import type { Settings } from "../shared/types";
import type { McpServerConfig, McpTransport } from "../shared/mcp";
import Wordmark from "../content/ui/Wordmark";

const DASHBOARD_URL = "https://akhrots.com/app";

export default function Popup() {
  const { state, actions } = useExtensionState();

  return (
    <div className="pop-scene">
      <div className="pop-blobs" aria-hidden />
      <div className="pop-glass-card">
        {!state.ready
          ? <div className="pop-loading">Loading…</div>
          : (!state.token || !state.user)
            ? <AuthForm actions={actions} />
            : <SignedInView state={state} actions={actions} />}
      </div>
    </div>
  );
}

function SignedInView({ state, actions }: { state: ExtensionState; actions: ExtensionActions }) {
  const firstName = deriveFirstName(state.user?.email);
  const update = <K extends keyof Settings>(key: K) => (val: boolean) =>
    actions.updateSettings({ [key]: val } as Partial<Settings>);

  return (
    <>
      <div className="pop-header">
        <Wordmark size={28} />
      </div>

      <div className="pop-user-row">
        <div className="pop-greeting">Hi, {firstName}</div>
        <div className="pop-email" title={state.user?.email}>{state.user?.email}</div>
      </div>
      <div className="pop-top-divider" />

      <div className="pop-scroll">
        <div className="pop-settings-card">
          <SettingRow label="Enabled"               value={state.settings.enabled}             onChange={update("enabled")} />
          <div className="pop-setting-divider" />
          <SettingRow label="Auto-inject on type"   value={state.settings.autoInject}          onChange={update("autoInject")} />
          <div className="pop-setting-divider" />
          <SettingRow label="Show Panel"            value={state.settings.showPanel}           onChange={update("showPanel")} />
          <div className="pop-setting-divider" />
          <SettingRow label="ingest after response" value={state.settings.ingestAfterResponse} onChange={update("ingestAfterResponse")} />
          <div className="pop-setting-divider" />
          <SettingRow label="Hallucination filter"  value={state.settings.hallucinationFilter} onChange={update("hallucinationFilter")} />
          <div className="pop-setting-divider" />
          <SettingRow label="Strict mode (high bar)" value={state.settings.strictMode}         onChange={update("strictMode")} />
        </div>

        <DangerZone actions={actions} />
        <McpServersSection state={state} actions={actions} />
      </div>

      <div className="pop-footer">
        <button className="pop-signout" type="button" onClick={() => actions.signOut()}>Sign out</button>
        <button className="pop-dashboard" type="button" onClick={() => actions.openTab(DASHBOARD_URL)}>
          <DashboardIcon />
          <span>Dashboard</span>
        </button>
      </div>
    </>
  );
}

function DangerZone({ actions }: { actions: ExtensionActions }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  async function doWipe() {
    setBusy(true);
    setMsg("");
    const r = await actions.wipeMemories();
    setBusy(false);
    setConfirm(false);
    setMsg(r.ok ? "All memories deleted." : `Failed: ${r.error}`);
    setTimeout(() => setMsg(""), 3000);
  }

  return (
    <div className="pop-danger">
      {!confirm ? (
        <button type="button" className="pop-danger-btn" onClick={() => setConfirm(true)} disabled={busy}>
          Wipe all memories
        </button>
      ) : (
        <div className="pop-danger-confirm">
          <span>Delete every memory in your account? This cannot be undone.</span>
          <div className="pop-danger-actions">
            <button type="button" className="pop-mcp-btn" onClick={() => setConfirm(false)} disabled={busy}>Cancel</button>
            <button type="button" className="pop-danger-btn-confirm" onClick={doWipe} disabled={busy}>
              {busy ? "Wiping…" : "Yes, wipe"}
            </button>
          </div>
        </div>
      )}
      {msg && <div className="pop-danger-msg">{msg}</div>}
    </div>
  );
}

function McpServersSection({ state, actions }: { state: ExtensionState; actions: ExtensionActions }) {
  const { mcpServers, mcpStatus } = state;
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<McpTransport>("http");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const connectedCount = mcpStatus.filter((s) => s.connected).length;
  const totalTools = mcpStatus.reduce((sum, s) => sum + (s.toolCount ?? 0), 0);

  function statusFor(id: string) {
    return mcpStatus.find((s) => s.serverId === id);
  }

  async function addServer() {
    setError("");
    let parsed: URL;
    try { parsed = new URL(url.trim()); } catch { setError("Enter a valid http(s) URL."); return; }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") { setError("URL must be http(s)."); return; }

    setBusy(true);
    try {
      // Host permission must be requested from a user gesture so the SW can
      // fetch the server origin (chrome.permissions.request only works inside
      // a click handler).
      const origin = `${parsed.protocol}//${parsed.host}/*`;
      const granted = await chrome.permissions.request({ origins: [origin] });
      if (!granted) { setError("Permission to access that server was denied."); return; }

      const cfg: McpServerConfig = {
        id: crypto.randomUUID(),
        name: name.trim() || parsed.host,
        url: url.trim(),
        transport,
        headers: token.trim() ? { Authorization: `Bearer ${token.trim()}` } : undefined,
        enabled: true
      };
      await actions.setMcpServers([...mcpServers, cfg]);
      setName(""); setUrl(""); setToken(""); setTransport("http"); setAdding(false);
    } finally {
      setBusy(false);
    }
  }

  async function removeServer(id: string) {
    await actions.setMcpServers(mcpServers.filter((s) => s.id !== id));
  }

  async function toggleServer(id: string) {
    await actions.setMcpServers(mcpServers.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)));
  }

  return (
    <div className={"pop-mcp-card" + (open ? " is-open" : "")}>
      <button className="pop-mcp-head" type="button" onClick={() => setOpen((v) => !v)}>
        <span className="pop-mcp-head-label">MCP servers</span>
        <span className="pop-mcp-head-status">
          {mcpServers.length === 0
            ? "none"
            : `${connectedCount}/${mcpServers.length} · ${totalTools} tools`}
        </span>
        <Chevron up={open} />
      </button>

      {open && (
        <div className="pop-mcp-body">
          {mcpServers.length === 0 && (
            <div className="pop-mcp-empty">No MCP servers configured.</div>
          )}
          {mcpServers.map((s) => {
            const st = statusFor(s.id);
            const dot = !s.enabled ? "off" : st?.connected ? "on" : st?.error ? "err" : "idle";
            return (
              <div key={s.id} className="pop-mcp-row">
                <span className="pop-mcp-dot" data-state={dot} title={st?.error || ""} />
                <div className="pop-mcp-meta">
                  <div className="pop-mcp-name">{s.name}</div>
                  <div className="pop-mcp-url">{s.transport} · {s.url}</div>
                  {st?.error && <div className="pop-mcp-err">{st.error}</div>}
                </div>
                <button className="pop-mcp-link" type="button" onClick={() => toggleServer(s.id)}>
                  {s.enabled ? "Off" : "On"}
                </button>
                <button className="pop-mcp-link" type="button" onClick={() => removeServer(s.id)}>×</button>
              </div>
            );
          })}

          {adding ? (
            <div className="pop-mcp-form">
              <input className="pop-mcp-input" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
              <input className="pop-mcp-input" placeholder="https://server/mcp" value={url} onChange={(e) => setUrl(e.target.value)} />
              <select className="pop-mcp-input" value={transport} onChange={(e) => setTransport(e.target.value as McpTransport)}>
                <option value="http">Streamable HTTP</option>
                <option value="sse">SSE</option>
              </select>
              <input className="pop-mcp-input" placeholder="bearer token (optional)" value={token} onChange={(e) => setToken(e.target.value)} />
              {error && <div className="pop-mcp-err">{error}</div>}
              <div className="pop-mcp-form-actions">
                <button className="pop-mcp-btn" type="button" onClick={() => { setAdding(false); setError(""); }} disabled={busy}>Cancel</button>
                <button className="pop-mcp-btn pop-mcp-btn-primary" type="button" onClick={addServer} disabled={busy || !url.trim()}>
                  {busy ? "…" : "Add"}
                </button>
              </div>
            </div>
          ) : (
            <div className="pop-mcp-actions">
              <button className="pop-mcp-btn" type="button" onClick={() => actions.reconnectMcp()}>Reconnect</button>
              <button className="pop-mcp-btn pop-mcp-btn-primary" type="button" onClick={() => setAdding(true)}>+ Add server</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Chevron({ up }: { up: boolean }) {
  return (
    <svg width="8" height="6" viewBox="0 0 8 6" style={{ transform: up ? "rotate(180deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}>
      <path d="M1 1 L4 4 L7 1" stroke="white" strokeWidth="1" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SettingRow({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="pop-setting-row">
      <div className="pop-setting-label">{label}</div>
      <Toggle value={value} onChange={onChange} ariaLabel={label} />
    </div>
  );
}

function Toggle({ value, onChange, ariaLabel }: { value: boolean; onChange: (v: boolean) => void; ariaLabel: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={ariaLabel}
      className={"pop-toggle" + (value ? " is-on" : "")}
      onClick={() => onChange(!value)}
    >
      <span className="pop-toggle-dot" />
    </button>
  );
}

function DashboardIcon() {
  return (
    <svg width="10" height="8" viewBox="0 0 10 8" aria-hidden>
      <rect x="0" y="0" width="2" height="8" rx="0.5" fill="white" />
      <rect x="4" y="2" width="2" height="6" rx="0.5" fill="white" />
      <rect x="8" y="4" width="2" height="4" rx="0.5" fill="white" />
    </svg>
  );
}

function deriveFirstName(email?: string): string {
  if (!email) return "there";
  const local = email.split("@")[0] ?? "";
  const m = local.match(/^[a-zA-Z]+/);
  const name = m ? m[0] : local;
  if (!name) return "there";
  return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
}

function AuthForm({ actions }: { actions: ExtensionActions }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!email || !password) { setError("Email and password required."); return; }
    setBusy(true);
    const res = mode === "signin" ? await actions.signIn(email, password) : await actions.signUp(email, password);
    setBusy(false);
    if (!res.ok) setError(res.error ?? "Auth failed.");
  }

  return (
    <>
      <div className="pop-header">
        <Wordmark size={28} />
      </div>

      <div className="pop-auth-tabs">
        <button
          type="button"
          className={"pop-auth-tab" + (mode === "signin" ? " is-active" : "")}
          onClick={() => { setMode("signin"); setError(""); }}
        >
          Sign in
        </button>
        <button
          type="button"
          className={"pop-auth-tab" + (mode === "signup" ? " is-active" : "")}
          onClick={() => { setMode("signup"); setError(""); }}
        >
          Create account
        </button>
      </div>

      <form className="pop-auth-form" onSubmit={submit}>
        <input
          className="pop-auth-input"
          type="email"
          placeholder="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          className="pop-auth-input"
          type="password"
          placeholder="password"
          autoComplete={mode === "signin" ? "current-password" : "new-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button type="submit" className="pop-auth-submit" disabled={busy}>
          {busy ? "…" : mode === "signin" ? "Sign in" : "Create account"}
        </button>
        {error && <div className="pop-auth-error">{error}</div>}
      </form>
    </>
  );
}
