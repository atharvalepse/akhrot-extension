// Akhort — inline sign-in form for the in-page panel.
// Renders inside the expanded panel when the user isn't authenticated.
// Same backend as the popup auth form, just adapted to the dark panel theme.

import { useState } from "react";
import type { ExtensionActions } from "../../shared/state";

interface Props {
  actions: ExtensionActions;
}

export default function SignInForm({ actions }: Props) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!email || !password) { setError("Email + password required"); return; }
    setBusy(true);
    const res = mode === "signin"
      ? await actions.signIn(email, password)
      : await actions.signUp(email, password);
    setBusy(false);
    if (!res.ok) setError(res.error ?? "Auth failed");
  }

  return (
    <div className="akhort-signin">
      <div className="akhort-signin-tabs">
        <button
          type="button"
          className={"akhort-signin-tab" + (mode === "signin" ? " is-active" : "")}
          onClick={() => { setMode("signin"); setError(""); }}
        >
          Sign in
        </button>
        <button
          type="button"
          className={"akhort-signin-tab" + (mode === "signup" ? " is-active" : "")}
          onClick={() => { setMode("signup"); setError(""); }}
        >
          Create
        </button>
      </div>

      <form className="akhort-signin-form" onSubmit={submit}>
        <input
          className="akhort-signin-input"
          type="email"
          placeholder="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          className="akhort-signin-input"
          type="password"
          placeholder="password"
          autoComplete={mode === "signin" ? "current-password" : "new-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button className="akhort-signin-submit" type="submit" disabled={busy}>
          {busy ? "…" : mode === "signin" ? "Sign in" : "Create account"}
        </button>
        {error && <div className="akhort-signin-error">{error}</div>}
      </form>
    </div>
  );
}
