import { defineManifest } from "@crxjs/vite-plugin";
import pkg from "./package.json" with { type: "json" };

// Remote MCP servers are user-configured at runtime; their origins are requested
// on demand from the popup via chrome.permissions.request(). The CRXJS beta
// types don't yet model `optional_host_permissions`, so it's spread in to skip
// the excess-property check while still landing in the emitted manifest.
const optionalHostPermissions = {
  optional_host_permissions: ["https://*/*", "http://*/*"]
};

// Stable extension id (derived from the bundled public key below). Without
// this, every Load-Unpacked install produces a different random id, which
// breaks the dashboard's "Sign in to extension" button — that button calls
// `chrome.runtime.sendMessage(EXTENSION_ID, …)` and needs a fixed target.
// Public key is fine to ship; the matching private key (scripts/ext-key.pem)
// is gitignored — only needed if we later sign a .crx.
const STABLE_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApg8izxYK18lFphL0XNQLKmLqjsUVESutfFVnkdNjyTUfDw6X3AQrXH+53uA6VFGGT3MgmB9V7NkOgPKenMFnW7IECZhAfjGr7ZCQ9X8ohNo7NfcRU9yls0qInr94mHO5yhuFK/2tqQ9lmMFVDxJs9wVuT/90PlzsmTtoQL/D0X+/44D26bu8wXgat5D9CH9KC2jloYVkwjJA1sm+wvHJBzvBM6eE4DQP+9sXNfpQn/Gqj0rZhqrnc3Xup4i2F0Ese3eB+oPFRVGolm7T9JiiOVjk6TrR8CTkwjsUMgT/1IFjGYK6wvDLPhJ6d5XWPb6/HeEhpq52a1fwK82b0gf1DwIDAQAB";

// akhrots.com (and the local dev server) are allowed to push the user's API
// key into the installed extension via `chrome.runtime.sendMessage`. The
// service worker listens via `chrome.runtime.onMessageExternal`. This is the
// SSO-style flow: "Sign in to extension" on /app forwards the token here so
// the user never copy-pastes anything.
const externallyConnectable = {
  externally_connectable: {
    matches: ["https://akhrots.com/*", "https://www.akhrots.com/*"],
    ids: [],
  },
};

export default defineManifest({
  manifest_version: 3,
  name: "Akhort",
  short_name: "Akhort",
  description: "Cross-AI memory layer — recall, inject, persist across every AI you use.",
  version: pkg.version,
  key: STABLE_KEY,
  ...externallyConnectable,
  action: {
    default_title: "Akhort",
    default_popup: "src/popup/index.html",
    default_icon: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png"
    }
  },
  icons: {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png"
  },
  background: {
    service_worker: "src/background/service-worker.ts",
    type: "module"
  },
  permissions: ["storage", "tabs"],
  host_permissions: [
    "https://akhrots.com/*",            // production API + MCP relay
    "http://34.44.188.233:8000/*",      // direct memory backend (LAN/VM)
    "http://34.44.188.233:8080/*",      // local MCP relay (LAN/VM)
    "http://127.0.0.1:8080/*"           // local MCP relay (laptop)
  ],
  ...optionalHostPermissions,
  content_scripts: [
    {
      matches: [
        "*://claude.ai/*",
        "*://chatgpt.com/*",
        "*://chat.openai.com/*",
        "*://gemini.google.com/*",
        "*://perplexity.ai/*",
        "*://*.perplexity.ai/*",
        "*://grok.com/*",
        "*://*.grok.com/*",
        "*://copilot.microsoft.com/*",
        "*://you.com/*",
        "*://*.you.com/*",
        "*://poe.com/*",
        "*://huggingface.co/chat/*"
      ],
      js: ["src/content/main.ts"],
      run_at: "document_idle",
      all_frames: false
    }
  ]
});
