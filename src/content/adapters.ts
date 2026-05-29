// Akhort — per-site DOM adapters.
// Ported line-for-line from the vanilla adapters.js — only TypeScript typing
// was added; internal selectors / inject logic / WeakMap prefix tracking are
// unchanged.

export interface ChatMessage { role: "user" | "assistant"; text: string }

export interface Adapter {
  name: string;
  label: string;
  url: string;
  contextWindow: number;
  matches: (host: string) => boolean;
  getInputBox(): HTMLElement | null;
  getSendButton(): HTMLElement | null;
  getMessages(): ChatMessage[];
  getLatestResponse(): string;
  injectIntoInput(box: HTMLElement, text: string): void;
  clearInjected(box: HTMLElement): void;
}

const injectedPrefixes = new WeakMap<HTMLElement, string>();

function readText(el: HTMLElement): string {
  if (!el) return "";
  const t = (el as HTMLElement).tagName;
  if (t === "TEXTAREA" || t === "INPUT") return (el as HTMLTextAreaElement).value || "";
  return ((el as HTMLElement).innerText || el.textContent || "").replace(/​/g, "");
}

function setTextareaValue(el: HTMLTextAreaElement | HTMLInputElement, value: string): void {
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

// ProseMirror (claude.ai, Gemini) intercepts beforeinput events and rebuilds
// the DOM from its own internal model. A naive `el.textContent = text` is
// reverted on the next reconciliation. `document.execCommand("insertText")`
// does work, but newlines get filtered out unless we split per line and
// fire `insertParagraph` between them. If even that fails (deprecated API
// disabled, Firefox), we fall back to direct child-paragraph rebuild +
// dispatching an InputEvent so editors that observe mutations sync up.
function setContentEditable(el: HTMLElement, text: string): void {
  el.focus();
  // Select all existing content so the upcoming insert replaces it.
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  const lines = text.split("\n");
  let inserted = false;
  try {
    // Wipe selection.
    document.execCommand("delete", false);
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) document.execCommand("insertParagraph", false);
      if (lines[i].length > 0) document.execCommand("insertText", false, lines[i]);
    }
    inserted = readText(el).length > 0;
  } catch {
    inserted = false;
  }

  if (!inserted) {
    // Fallback path — rebuild children as <p> nodes. Works for ProseMirror
    // through its mutation observer, and for plain contenteditable divs.
    while (el.firstChild) el.removeChild(el.firstChild);
    for (const line of lines) {
      const p = document.createElement("p");
      // Empty paragraphs collapse without a non-breaking space placeholder.
      p.textContent = line.length > 0 ? line : " ";
      el.appendChild(p);
    }
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertFromPaste",
      data: text
    }));
  }
}

function injectText(box: HTMLElement, text: string): void {
  if (!box) return;
  if (box.tagName === "TEXTAREA" || box.tagName === "INPUT") {
    setTextareaValue(box as HTMLTextAreaElement | HTMLInputElement, text);
  } else {
    setContentEditable(box, text);
  }
}

// ---- MCP helpers (used by the tool-call loop) ----

/**
 * Replace the input box content wholesale (no memory-prefix bookkeeping). Used
 * to drop a <function_result> or the MCP instruction block into the composer.
 * Resets the injected-prefix tracking so the memory layer doesn't mistake this
 * content for a stale recall prefix.
 */
export function setRawInput(box: HTMLElement, text: string): void {
  if (!box) return;
  injectedPrefixes.delete(box);
  injectText(box, text);
}

/** Read the current input text (raw, no stripping). */
export function readInput(box: HTMLElement): string {
  return readText(box);
}

/**
 * Try to attach `content` as a real file (named `filename`, MIME `mimeType`)
 * to the chat input via a synthetic drop event — then a paste event as a
 * fallback. Returns true if at least one of the two events was canceled by
 * the site's handler (which is how editors signal "I took this drop/paste").
 *
 * Why this is needed: Claude/ChatGPT/Gemini all expose drag-drop file upload
 * on their composers; injecting a `.md` or `.xml` file there gets the
 * context into the chat as an attachment chip instead of a wall of text
 * stuffed into the prompt itself. Token cost is comparable, but the
 * composer stays clean and the user's prompt isn't visually buried.
 *
 * If the site doesn't accept the synthetic event (no handler / not
 * cancelable / strict security), the caller falls back to text inject.
 */
export function attachAsFile(
  box: HTMLElement,
  content: string,
  filename: string,
  mimeType: string
): boolean {
  if (!box || !content) return false;

  let file: File;
  try {
    file = new File([content], filename, { type: mimeType });
  } catch {
    return false;
  }

  // Build a DataTransfer with the file. Some Chrome versions disallow the
  // DataTransfer constructor inside content scripts; if so, drop attaches
  // can't be simulated and we return false to trigger the text fallback.
  let dt: DataTransfer;
  try {
    dt = new DataTransfer();
    dt.items.add(file);
  } catch {
    return false;
  }

  // Pick a likely drop target — most editors register dragover/drop on a
  // wrapper that includes the input box, not the box itself. Walk up until
  // we find an element with role="textbox" or one of the known drop zones.
  // Falling back to the box element directly is fine for most sites.
  const target = box.closest('[data-testid*="composer"], [class*="DropZone"], [class*="dropzone"], fieldset, form') as HTMLElement | null
              || box;

  // Try drop event — primary path. If the page handler calls preventDefault()
  // (the signal that it consumed the drop), dispatchEvent returns false.
  //
  // Whatever happens, we MUST emit a matching `dragleave` + `dragend` so the
  // site's drop overlay clears. Without that, Claude/ChatGPT/Gemini see only
  // `dragenter`+`dragover` and keep their "Drop files here" indicator stuck
  // on screen — which is what the user reports as "asking for more files to
  // be dropped" forever.
  const clearOverlay = () => {
    try {
      target.dispatchEvent(new DragEvent("dragleave", { bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent("dragend",   { bubbles: true, cancelable: true }));
    } catch { /* ignore */ }
  };

  try {
    target.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("dragover",  { dataTransfer: dt, bubbles: true, cancelable: true }));
    const dropAccepted = !target.dispatchEvent(new DragEvent("drop",      { dataTransfer: dt, bubbles: true, cancelable: true }));
    if (dropAccepted) { clearOverlay(); return true; }
  } catch { /* dispatch threw — fall through to paste */ }

  // Fallback: synthetic paste event. ChatGPT and a few others handle file
  // pastes via the clipboard event instead of drop.
  try {
    const pasteAccepted = !target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
    );
    if (pasteAccepted) { clearOverlay(); return true; }
  } catch { /* ignore */ }

  // Neither drop nor paste was accepted — caller will fall back to text
  // injection. Either way, clear the overlay so the user isn't left staring
  // at a "Drop files here" prompt that nothing satisfies.
  clearOverlay();
  return false;
}

/** Click the adapter's send button (fallback: Enter on the input box). */
export function submitForm(adapter: Adapter): boolean {
  const btn = adapter.getSendButton?.();
  if (btn && !(btn as HTMLButtonElement).disabled) {
    btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    btn.click();
    return true;
  }
  const box = adapter.getInputBox();
  if (box) {
    box.focus();
    const opts = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 };
    box.dispatchEvent(new KeyboardEvent("keydown", opts));
    box.dispatchEvent(new KeyboardEvent("keyup", opts));
    return true;
  }
  return false;
}

export function stripGmlBlock(text: string): string {
  if (!text) return "";
  const re = /\[(?:GML|Akhort) Memory Context[\s\S]*?\[End (?:GML|Akhort) Context\]\s*/g;
  return text.replace(re, "").replace(/^\s+/, "");
}

function injectWithPrefixStrip(box: HTMLElement, block: string): void {
  if (!box) return;
  const current = readText(box);
  const prev = injectedPrefixes.get(box) || "";
  let userPart = current;
  if (prev && current.startsWith(prev)) {
    userPart = current.slice(prev.length).replace(/^\s+/, "");
  } else {
    userPart = stripGmlBlock(current);
  }
  const prefix = block.endsWith("\n\n") ? block : block + "\n\n";
  injectText(box, prefix + userPart);
  injectedPrefixes.set(box, prefix);
}

function clearPrefix(box: HTMLElement): void {
  if (!box) return;
  const current = readText(box);
  const prev = injectedPrefixes.get(box) || "";
  let userPart = current;
  if (prev && current.startsWith(prev)) {
    userPart = current.slice(prev.length).replace(/^\s+/, "");
  } else {
    userPart = stripGmlBlock(current);
  }
  injectText(box, userPart);
  injectedPrefixes.delete(box);
}

const adapters: Record<string, Adapter> = {
  claude: {
    name: "claude", label: "Claude", url: "https://claude.ai/", contextWindow: 200000,
    matches: (h) => h === "claude.ai" || h.endsWith(".claude.ai"),
    getInputBox: () =>
      document.querySelector<HTMLElement>('div[contenteditable="true"].ProseMirror') ||
      document.querySelector<HTMLElement>('div[contenteditable="true"][role="textbox"]') ||
      document.querySelector<HTMLElement>('div.ProseMirror[contenteditable]') ||
      document.querySelector<HTMLElement>('fieldset div[contenteditable="true"]') ||
      document.querySelector<HTMLElement>('div[contenteditable="true"]'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[aria-label="Send message"]') ||
      document.querySelector<HTMLElement>('button[aria-label="Send Message"]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Send" i]') ||
      document.querySelector<HTMLElement>('button[data-testid="send-button"]') ||
      document.querySelector<HTMLElement>('button[type="submit"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      // user messages — primary data-testid + class-name fallbacks
      const userSel = '[data-testid="user-message"], div[class*="user-message"], div[class*="UserMessage"]';
      document.querySelectorAll<HTMLElement>(userSel)
        .forEach((el) => {
          const t = (el.innerText || "").trim();
          if (t) out.push({ role: "user", text: t });
        });
      // assistant messages — primary + Claude's class-based fallbacks
      const aiSel = '[data-testid="assistant-message"], div[class*="font-claude-message"], div[class*="font-claude-response"], div.claude-message';
      document.querySelectorAll<HTMLElement>(aiSel)
        .forEach((el) => {
          const t = (el.innerText || "").trim();
          if (t) out.push({ role: "assistant", text: t });
        });
      return out;
    },
    getLatestResponse: () => {
      const sel = '[data-testid="assistant-message"], div[class*="font-claude-message"], div[class*="font-claude-response"], div.claude-message';
      const nodes = document.querySelectorAll<HTMLElement>(sel);
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  chatgpt: {
    name: "chatgpt", label: "ChatGPT", url: "https://chatgpt.com/", contextWindow: 128000,
    matches: (h) => h === "chatgpt.com" || h === "chat.openai.com" || h.endsWith(".openai.com"),
    getInputBox: () =>
      document.querySelector<HTMLElement>("#prompt-textarea") ||
      document.querySelector<HTMLElement>('div[contenteditable="true"]'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[data-testid="send-button"]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Send"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[data-message-author-role="user"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[data-message-author-role="assistant"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[data-message-author-role="assistant"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  gemini: {
    name: "gemini", label: "Gemini", url: "https://gemini.google.com/", contextWindow: 1000000,
    matches: (h) => h === "gemini.google.com",
    getInputBox: () =>
      document.querySelector<HTMLElement>('div.ql-editor[contenteditable="true"]') ||
      document.querySelector<HTMLElement>('rich-textarea div[contenteditable="true"]') ||
      document.querySelector<HTMLElement>('div[contenteditable="true"]'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[aria-label="Send message"]') ||
      document.querySelector<HTMLElement>('button.send-button'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>(".user-query-text, user-query .query-text")
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>(".model-response-text, model-response message-content")
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>(".model-response-text, model-response message-content");
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  perplexity: {
    name: "perplexity", label: "Perplexity", url: "https://www.perplexity.ai/", contextWindow: 128000,
    matches: (h) => h === "perplexity.ai" || h.endsWith(".perplexity.ai"),
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea[placeholder*="Ask"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[aria-label*="Submit"]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Send"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>(".user-query, [class*='UserQuery']")
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>(".answer-query, [class*='AnswerWrapper']")
        .forEach((el) => {
          const t = (el.innerText || "").trim();
          if (t) out.push({ role: "assistant", text: t });
        });
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>(".answer-query, [class*='AnswerWrapper']");
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  grok: {
    name: "grok", label: "Grok", url: "https://grok.com/", contextWindow: 128000,
    matches: (h) => h === "grok.com" || h.endsWith(".grok.com") || h === "x.com",
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea[placeholder*="Ask"]') ||
      document.querySelector<HTMLElement>('textarea[aria-label*="Ask"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[aria-label*="Submit"]') ||
      document.querySelector<HTMLElement>('button[type="submit"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[data-author="user"], [class*="message"][class*="user"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[data-author="assistant"], [class*="message"][class*="assistant"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[data-author="assistant"], [class*="message"][class*="assistant"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  copilot: {
    name: "copilot", label: "Copilot", url: "https://copilot.microsoft.com/", contextWindow: 128000,
    matches: (h) => h === "copilot.microsoft.com",
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea#userInput') ||
      document.querySelector<HTMLElement>('textarea[aria-label*="message"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[aria-label*="Submit"]') ||
      document.querySelector<HTMLElement>('button[data-testid="submit-button"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[data-content="user-message"], [class*="user-message"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[data-content="ai-message"], [class*="ai-message"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[data-content="ai-message"], [class*="ai-message"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  you: {
    name: "you", label: "You.com", url: "https://you.com/", contextWindow: 32000,
    matches: (h) => h === "you.com" || h.endsWith(".you.com"),
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea[data-testid="search-input-textarea"]') ||
      document.querySelector<HTMLElement>('textarea[placeholder*="Ask"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[data-testid="search-input-submit"]') ||
      document.querySelector<HTMLElement>('button[type="submit"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[data-testid="user-chat-message-content"], [class*="userChatMessage"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[data-testid="youchat-answer"], [class*="ChatAnswer"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[data-testid="youchat-answer"], [class*="ChatAnswer"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  poe: {
    name: "poe", label: "Poe", url: "https://poe.com/", contextWindow: 32000,
    matches: (h) => h === "poe.com",
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea[class*="GrowingTextArea"]') ||
      document.querySelector<HTMLElement>('textarea[placeholder*="Talk"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[class*="ChatMessageSendButton"]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Send"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[class*="Message_humanMessageBubble"], [class*="humanMessage"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[class*="Message_botMessageBubble"], [class*="botMessage"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[class*="Message_botMessageBubble"], [class*="botMessage"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  },

  huggingchat: {
    name: "huggingchat", label: "HuggingChat", url: "https://huggingface.co/chat/", contextWindow: 32000,
    matches: (h) => h === "huggingface.co",
    getInputBox: () =>
      document.querySelector<HTMLElement>('textarea[enterkeyhint="send"]') ||
      document.querySelector<HTMLElement>('textarea[placeholder*="Ask"]') ||
      document.querySelector<HTMLElement>('textarea'),
    getSendButton: () =>
      document.querySelector<HTMLElement>('button[type="submit"]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Send"]'),
    getMessages: () => {
      const out: ChatMessage[] = [];
      document.querySelectorAll<HTMLElement>('[class*="user-message"], [data-role="user"]')
        .forEach((el) => out.push({ role: "user", text: (el.innerText || "").trim() }));
      document.querySelectorAll<HTMLElement>('[class*="assistant-message"], [data-role="assistant"]')
        .forEach((el) => out.push({ role: "assistant", text: (el.innerText || "").trim() }));
      return out;
    },
    getLatestResponse: () => {
      const nodes = document.querySelectorAll<HTMLElement>('[class*="assistant-message"], [data-role="assistant"]');
      const last = nodes[nodes.length - 1];
      return last ? (last.innerText || "").trim() : "";
    },
    injectIntoInput: injectWithPrefixStrip,
    clearInjected: clearPrefix
  }
};

export const ALL_ADAPTERS: Adapter[] = Object.values(adapters);

export function getAdapter(host: string = location.hostname): Adapter | null {
  for (const a of ALL_ADAPTERS) {
    try { if (a.matches(host)) return a; } catch { /* defensive */ }
  }
  return null;
}
