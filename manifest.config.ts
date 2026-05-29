import { defineManifest } from "@crxjs/vite-plugin";
import pkg from "./package.json" with { type: "json" };

// Remote MCP servers are user-configured at runtime; their origins are requested
// on demand from the popup via chrome.permissions.request(). The CRXJS beta
// types don't yet model `optional_host_permissions`, so it's spread in to skip
// the excess-property check while still landing in the emitted manifest.
const optionalHostPermissions = {
  optional_host_permissions: ["https://*/*", "http://*/*"]
};

export default defineManifest({
  manifest_version: 3,
  name: "Akhort",
  short_name: "Akhort",
  description: "Cross-AI memory layer — recall, inject, persist across every AI you use.",
  version: pkg.version,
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
    "http://34.44.188.233:8000/*",      // direct memory backend
    "http://34.44.188.233:8080/*",      // local MCP relay (LAN/VM)
    "http://127.0.0.1:8080/*"         // local MCP relay (laptop)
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
