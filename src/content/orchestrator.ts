// Akhort — recall + inject + ingest orchestrator.
// Runs alongside the React panel, owns the input observer + response observer,
// writes recall results and the saving flag into chrome.storage.local so the
// panel UI updates reactively via useExtensionState().

import type { Adapter } from "./adapters";
import { stripGmlBlock } from "./adapters";
import { isMcpBusy } from "./mcp/loop";
import { translate } from "./translator";
import type { TranslateResult } from "./translator";
import { send } from "../shared/messages";
import {
  set as setStorage, get as getStorage, remove as removeStorage,
  K_SAVING, K_DISMISSED, K_MEMORIES, K_USER_VOCAB, K_PINNED, K_SETTINGS
} from "../shared/storage";
import { DEFAULT_SETTINGS } from "../shared/types";
import type { Memory, Settings } from "../shared/types";

// Markers that mean "this is a tool-call turn, not a real user/assistant
// message — keep the memory orchestrator's hands off it."
const MCP_MARKERS_RE = /<function_calls>|<function_result|<invoke\s+name=/;

interface OrchestratorState {
  lastQuery: string;
  lastInjectedQuery: string;
  injected: boolean;
  pendingQuery: string;
  /** Count of assistant messages at the moment pendingQuery was captured.
   *  Any increase past this count means a new response has started. */
  assistantCountAtCapture: number;
  lastIngestedResponse: string;
  lastResponseText: string;
  lastResponseChangedAt: number;
}

const RESP_QUIET_MS = 2500;
// Short enough that recall + inject typically lands before the user hits
// Enter. 800ms left too much room for the race where the user sent first
// and the late inject landed in the cleared input.
const TEXT_DEBOUNCE_MS = 250;
// Hard ceiling on how long Pac-Man stays in "saving" mode. Originally 60s
// to give the LLM extractor every chance to surface a fact, but in practice
// either (a) SDP returns matches in ~1s and pac-man stops, or (b) the LLM
// path runs in the background and Pac-Man chomps with nothing to show. 12s
// is a better trade-off: long enough for SDP + the first wave of LLM facts,
// short enough that the spinner doesn't outlast the user's interest.
const SAVING_FALLBACK_MS = 12_000;

export function startOrchestrator(adapter: Adapter): () => void {
  const state: OrchestratorState = {
    lastQuery: "",
    lastInjectedQuery: "",
    injected: false,
    pendingQuery: "",
    assistantCountAtCapture: 0,
    lastIngestedResponse: "",
    lastResponseText: "",
    lastResponseChangedAt: 0
  };

  let attachedInput: HTMLElement | null = null;
  let attachedSendBtn: HTMLElement | null = null;
  let attachedForm: HTMLElement | null = null;
  let textDebounce: ReturnType<typeof setTimeout> | null = null;
  let respDebounce: ReturnType<typeof setTimeout> | null = null;
  let mutPending = false;

  // Hallucination defense — rolling window of words the user has actually
  // typed. Used in translate() to drop recalled memories whose content
  // shares zero overlap with anything the user has said (= likely a
  // memorized training phrase the backend leaked).
  const VOCAB_MAX = 500;
  let userVocab: Set<string> = new Set();
  let pinnedIds: Set<string> = new Set();
  let cachedSettings: Settings = DEFAULT_SETTINGS;

  function addToVocab(text: string): void {
    const STOP = new Set(["with","this","that","they","them","their","there","were","been","have","has","had","into","from","than","just","very","such","also","each","when","which","being","what","where","while","then","more","over","most","some","like","because","through","other","much","know","want","make","made","said","saying","does","done","goes","comes","took","gone","could","would","should","might","need","time","year","years","month","week","weeks","right","good","both","another","place","things","thing","stuff","conversation","assistant","user","sentence","input","output","background"]);
    const words = (text.toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOP.has(w));
    let changed = false;
    for (const w of words) { if (!userVocab.has(w)) { userVocab.add(w); changed = true; } }
    if (userVocab.size > VOCAB_MAX) {
      // FIFO trim — Sets preserve insertion order
      const arr = Array.from(userVocab);
      userVocab = new Set(arr.slice(arr.length - VOCAB_MAX));
      changed = true;
    }
    if (changed) setStorage({ [K_USER_VOCAB]: Array.from(userVocab) }).catch(() => {});
  }

  // Hydrate vocab + pinned + settings from storage on start; refresh
  // whenever they change in storage (popup writes settings, panel writes
  // pinned).
  (async () => {
    const v = await getStorage(K_USER_VOCAB);
    if (Array.isArray(v)) userVocab = new Set(v);
    const p = await getStorage(K_PINNED);
    if (Array.isArray(p)) pinnedIds = new Set(p);
    const s = await getStorage(K_SETTINGS);
    if (s && typeof s === "object") cachedSettings = { ...DEFAULT_SETTINGS, ...s };
  })();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[K_USER_VOCAB]?.newValue) userVocab = new Set(changes[K_USER_VOCAB].newValue as string[]);
    if (changes[K_PINNED]?.newValue)     pinnedIds = new Set(changes[K_PINNED].newValue as string[]);
    if (changes[K_SETTINGS]?.newValue)   cachedSettings = { ...DEFAULT_SETTINGS, ...(changes[K_SETTINGS].newValue as Partial<Settings>) };
  });

  function defenseOptions() {
    const floor = cachedSettings.strictMode ? 0.80 : (cachedSettings.minConfidence ?? 0.65);
    return {
      minConfidence: floor,
      userVocab: cachedSettings.hallucinationFilter ? userVocab : undefined,
      pinnedIds
    };
  }

  function getUserTextStripped(box: HTMLElement): string {
    const t = box.tagName;
    const raw = (t === "TEXTAREA" || t === "INPUT")
      ? (box as HTMLTextAreaElement).value || ""
      : (box.innerText || "");
    return stripGmlBlock(raw).trim();
  }

  function countAssistantMessages(): number {
    try {
      const msgs = adapter.getMessages?.() || [];
      let n = 0;
      for (const m of msgs) if (m.role === "assistant") n++;
      return n;
    } catch { return 0; }
  }

  /**
   * Inject the translator's output into the chat. Tries file-attach first
   * (drops a .md / .xml file into the composer, picked per-AI by the
   * translator). If the site doesn't accept the synthetic drop/paste
   * (some editors lock down DataTransfer), falls back to the legacy text
   * inject so the user still gets context — never silently drops the
   * memory.
   */
  function injectTranslated(box: HTMLElement, t: TranslateResult): "file" | "text" {
    const summary = `${t.facts} fact(s) in ${t.clusters} cluster(s), ${t.tokenEstimate} tokens, ${t.format}`;
    // We previously tried to drop the context as a synthetic file
    // (`attachAsFile`). On ChatGPT in particular, the composer DID accept
    // the drop — but then ChatGPT showed its "you can add 5 more files"
    // attachment overlay, which read to users as "the extension is asking
    // me for more files". The same behaviour broke on Gemini's newer
    // composer. Text injection works on every site we support, costs the
    // same number of tokens, and never trips the attachment chrome.
    adapter.injectIntoInput(box, t.block);
    console.info(`[akhort] inject → pasted as text (${summary})`);
    return "text";
  }

  function pairMessages(messages: { role: string; text: string }[]) {
    const out: { user: string; assistant: string }[] = [];
    let u: string | null = null;
    for (const m of messages) {
      if (m.role === "user") u = m.text;
      else if (m.role === "assistant" && u != null) { out.push({ user: u, assistant: m.text }); u = null; }
    }
    return out;
  }

  // ---- recall cache ----
  // Re-typing the same prompt (or backspace + retype) was hitting the
  // backend on every debounce expiry. 30s TTL covers the typical "user
  // edits their prompt" window without serving stale context after they
  // ingest a new fact (which clears the cache via cacheBust).
  type RecallCacheEntry = { memories: Memory[]; expiresAt: number };
  const RECALL_TTL_MS = 30_000;
  const RECALL_CACHE_MAX = 20;
  const recallCache = new Map<string, RecallCacheEntry>();
  function cacheKey(q: string): string { return q.trim().toLowerCase().replace(/\s+/g, " "); }
  function cacheGet(q: string): Memory[] | null {
    const k = cacheKey(q);
    const e = recallCache.get(k);
    if (!e) return null;
    if (Date.now() > e.expiresAt) { recallCache.delete(k); return null; }
    // touch for LRU
    recallCache.delete(k); recallCache.set(k, e);
    return e.memories;
  }
  function cachePut(q: string, memories: Memory[]): void {
    const k = cacheKey(q);
    recallCache.set(k, { memories, expiresAt: Date.now() + RECALL_TTL_MS });
    while (recallCache.size > RECALL_CACHE_MAX) {
      const first = recallCache.keys().next().value;
      if (first === undefined) break;
      recallCache.delete(first);
    }
  }
  function cacheBust(): void { recallCache.clear(); }

  async function doRecall(query: string) {
    state.lastQuery = query;
    const messages = adapter.getMessages ? adapter.getMessages() : [];
    const context = pairMessages(messages).slice(-5);

    // Cache fast-path: same query within 30s, skip the backend roundtrip.
    const cached = cacheGet(query);
    let memories: Memory[];
    if (cached) {
      console.info(`[akhort] recall ⇢ cache hit (${cached.length} memories, key="${query.slice(0, 40)}")`);
      memories = cached;
    } else {
      console.info("[akhort] recall →", query.slice(0, 60));
      const res = await send({ type: "RECALL", query, context, top_k: 5 });
      if (!res.ok) { console.warn("[akhort] recall failed:", res.error); return; }
      memories = res.memories || [];
      console.info(`[akhort] recall ← ${memories.length} memories`);
      cachePut(query, memories);
    }
    if (memories.length === 0) return;

    const box = adapter.getInputBox();
    if (!box) { console.warn("[akhort] recall: no input box"); return; }

    // Race guard: if the user already pressed Enter / clicked send before
    // recall returned, the input is empty (or already holds the next
    // prompt). Injecting the context block now would dump it into the
    // wrong message. Bail unless the user's typed text is still there.
    const currentText = getUserTextStripped(box);
    const probe = query.slice(0, Math.min(20, query.length));
    if (!currentText || !currentText.includes(probe)) {
      console.info("[akhort] recall: skipping inject — input changed (sent or cleared)");
      return;
    }

    // Translate WITH the client-side defenses applied — confidence floor,
    // input-overlap filter, pinned pass-through. Catches the backend's
    // currently-leaking hallucinations before they reach the chat AI.
    const t = translate(memories, adapter.name, defenseOptions());
    if (!t.block) {
      console.info(`[akhort] recall: defenses filtered all ${memories.length} memories — nothing to inject`);
      return;
    }
    injectTranslated(box, t);
    state.injected = true;
    state.lastInjectedQuery = query;
  }

  function onTextChange() {
    if (!attachedInput) return;
    // While the MCP loop is inserting a <function_result>, leave the box alone.
    if (isMcpBusy()) return;
    // Don't recall on MCP tool-call / result / instruction text — those aren't
    // user prompts even if they sit in the input.
    const raw = (attachedInput.tagName === "TEXTAREA" || attachedInput.tagName === "INPUT")
      ? (attachedInput as HTMLTextAreaElement).value || ""
      : (attachedInput.innerText || "");
    if (MCP_MARKERS_RE.test(raw)) return;

    const text = getUserTextStripped(attachedInput);
    if (textDebounce) clearTimeout(textDebounce);
    textDebounce = setTimeout(() => {
      if (text.length < 5) return;
      if (state.injected && state.lastInjectedQuery === text) return;
      if (state.lastQuery === text) return;
      doRecall(text);
    }, TEXT_DEBOUNCE_MS);
  }

  function capturePendingQuery() {
    if (!attachedInput) return;
    // A submit driven by the MCP loop carries a <function_result> / instruction
    // block, not a real user query — don't capture it for ingest.
    if (isMcpBusy()) return;
    // Drop any pending recall debounce — if recall hasn't fired by the
    // moment the user sends, we don't want it to land in the cleared input.
    // (The race guard inside doRecall is a second line of defence for the
    // case where recall is already in flight on the network.)
    if (textDebounce) { clearTimeout(textDebounce); textDebounce = null; }
    const stripped = getUserTextStripped(attachedInput);
    if (MCP_MARKERS_RE.test(stripped)) return;
    if (stripped) {
      // Feed the user's actual words into the rolling vocabulary so the
      // hallucination filter can validate future recalls against them.
      addToVocab(stripped);
      state.pendingQuery = stripped;
      state.assistantCountAtCapture = countAssistantMessages();
      try { state.lastIngestedResponse = adapter.getLatestResponse?.() || ""; } catch { /* noop */ }
      state.injected = false;
      state.lastInjectedQuery = "";
      state.lastResponseText = "";
      state.lastResponseChangedAt = 0;
      console.info(
        `[akhort] captured pendingQuery (@${state.assistantCountAtCapture} prior assistant msgs):`,
        stripped.slice(0, 60)
      );
    }
  }

  function onKeydown(ev: KeyboardEvent) {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) capturePendingQuery();
  }

  function attachInputListeners(box: HTMLElement) {
    if (box === attachedInput) return;
    attachedInput = box;
    box.addEventListener("input", onTextChange);
    box.addEventListener("keydown", onKeydown as EventListener, true);
    // Some compositors fire only `keypress`; safe to add as belt-and-braces.
    box.addEventListener("keypress", onKeydown as EventListener, true);
    console.info(`[akhort] input listener attached (${box.tagName})`);
  }

  function attachSendButtonListener() {
    const btn = adapter.getSendButton?.();
    if (!btn || btn === attachedSendBtn) return;
    attachedSendBtn = btn;
    btn.addEventListener("mousedown", capturePendingQuery, true);
    btn.addEventListener("pointerdown", capturePendingQuery, true);
    btn.addEventListener("click", capturePendingQuery, true);
    console.info(`[akhort] send-button listener attached (${btn.getAttribute?.("aria-label") || btn.tagName})`);
  }

  function attachFormListener() {
    // Last-resort capture: most chat UIs wrap the input in a <form> and
    // submit on Enter. Catching submit gives us the prompt even when the
    // explicit send-button has been rebuilt mid-stream.
    if (!attachedInput) return;
    const form = attachedInput.closest("form") as HTMLElement | null;
    if (!form || form === attachedForm) return;
    attachedForm = form;
    form.addEventListener("submit", capturePendingQuery, true);
    console.info("[akhort] form submit listener attached");
  }

  // Poll-id token so a newer ingest can invalidate an older still-polling
  // run. Increment on each ingest; older loops abort when they see it move.
  let ingestPollId = 0;
  // Async LLM extraction often surfaces a fact within 5-10s; if it hasn't by
  // 12s, the user has almost certainly moved on. Match SAVING_FALLBACK_MS
  // so Pac-Man doesn't outlive the poll loop. The memory still lands in
  // the background — the panel picks it up on its next /api/memories
  // refresh — we just stop pretending we're "still saving".
  const ASYNC_POLL_INTERVAL_MS = 3_000;
  const ASYNC_POLL_TIMEOUT_MS  = 12_000;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  async function ingestNow(userQuery: string, reply: string) {
    const myId = ++ingestPollId;
    console.info("[akhort] ingest →", userQuery.slice(0, 60));

    // Pac-Man eats for the real duration of the save. K_SAVING stays ON
    // until either (a) facts arrive in /api/memories, or (b) the 60s
    // fallback fires. The new backend's LLM ingest is ASYNC — it returns
    // in ~300ms with count=0, then a background worker populates
    // /api/memories some seconds later. Treating that 300ms response as
    // "save complete" would stop Pac-Man before the user has any
    // confirmation their memory was actually stored.
    await setStorage({ [K_SAVING]: true });
    await removeStorage(K_DISMISSED);
    const fallback = setTimeout(() => {
      console.warn("[akhort] ingest fallback timer fired — clearing saving flag");
      setStorage({ [K_SAVING]: false }).catch(() => {});
    }, SAVING_FALLBACK_MS);

    // Record the pre-ingest memory count. If async extraction lands, the
    // list will grow past this baseline.
    let baseline = 0;
    try {
      const pre = await send({ type: "LIST_MEMORIES", limit: 50 });
      if (pre.ok) baseline = (pre.memories || []).length;
    } catch { /* tolerate */ }

    try {
      const res = await send({ type: "INGEST", user_query: userQuery, assistant_reply: reply });
      console.info("[akhort] ingest result", res);
      // New memories exist → any cached recall results are stale. Drop the
      // whole cache so the next recall fetches fresh context.
      cacheBust();

      if (res.ok && res.isAsync) {
        // Backend deferred extraction. Poll /api/memories every 5s up to
        // 60s. Stop as soon as a new fact lands OR a newer ingest takes
        // over (myId !== ingestPollId).
        const t0 = Date.now();
        let landed = false;
        while (Date.now() - t0 < ASYNC_POLL_TIMEOUT_MS && myId === ingestPollId) {
          await wait(ASYNC_POLL_INTERVAL_MS);
          if (myId !== ingestPollId) break;
          const list = await send({ type: "LIST_MEMORIES", limit: 50 });
          if (list.ok && (list.memories || []).length > baseline) {
            await setStorage({ [K_MEMORIES]: list.memories });
            console.info(`[akhort] async ingest landed after ${((Date.now() - t0) / 1000).toFixed(1)}s (${(list.memories || []).length - baseline} new facts)`);
            landed = true;
            break;
          }
        }
        if (!landed && myId === ingestPollId) {
          console.warn("[akhort] async ingest poll timed out — no new facts after 60s");
        }
      } else {
        // Sync path (sdp produced facts, or legacy LLM sync). Refresh once.
        const list = await send({ type: "LIST_MEMORIES", limit: 50 });
        if (list.ok) await setStorage({ [K_MEMORIES]: list.memories });
      }
    } catch (e) {
      console.warn("[akhort] ingest failed", e);
    } finally {
      clearTimeout(fallback);
      // Only this run's `finally` clears the flag IF it's still the
      // active poll. A newer ingest has its own lifecycle.
      if (myId === ingestPollId) {
        await setStorage({ [K_SAVING]: false }).catch(() => {});
      }
    }
  }

  // Direct in-process inject — called from the panel (which runs inside this
  // same content script and CAN'T use chrome.tabs.sendMessage). Exposed on
  // window so the React shared-state hook can find it.
  function injectMemoryDirect(memory: Memory): boolean {
    const box = adapter.getInputBox();
    if (!box) { console.warn("[akhort] inject: no input box"); return false; }
    // User-driven inject (panel click) — they explicitly chose this memory
    // so we skip defenses entirely (their choice overrides filters).
    const t = translate([memory], adapter.name);
    if (!t.block) return false;
    injectTranslated(box, t);
    state.injected = true;
    return true;
  }

  // Force-ingest the most recent visible user+assistant exchange. Bypasses
  // pendingQuery/response-observer entirely — use this from the panel's
  // "Save now" button when the auto-detection didn't fire.
  async function forceIngestLatest(): Promise<{ ok: boolean; error?: string }> {
    const messages = adapter.getMessages?.() || [];
    const pairs = pairMessages(messages);
    const last = pairs[pairs.length - 1];
    if (!last) {
      console.warn("[akhort] forceIngest: no user+assistant pair found");
      return { ok: false, error: "no message pair found in this conversation" };
    }
    console.info("[akhort] forceIngest →", last.user.slice(0, 60));
    await ingestNow(last.user, last.assistant);
    return { ok: true };
  }

  // Live debug helper. Run window.__AKHORT_status() in the page console.
  function status() {
    const box = adapter.getInputBox();
    const sendBtn = adapter.getSendButton?.();
    const latest = adapter.getLatestResponse?.() || "";
    const messages = adapter.getMessages?.() || [];
    const s = {
      adapter: adapter.name,
      hostname: location.hostname,
      hasInputBox: !!box,
      inputBoxTag: box?.tagName,
      hasSendButton: !!sendBtn,
      sendButtonAria: sendBtn?.getAttribute?.("aria-label"),
      hasForm: !!attachedForm,
      visibleMessages: messages.length,
      assistantCount: countAssistantMessages(),
      latestResponseLen: latest.length,
      latestResponsePreview: latest.slice(0, 80),
      pendingQuery: state.pendingQuery,
      assistantCountAtCapture: state.assistantCountAtCapture,
      lastQuery: state.lastQuery,
      injected: state.injected,
      lastIngestedResponseLen: state.lastIngestedResponse.length
    };
    console.table(s);
    return s;
  }

  type W = Window & {
    __AKHORT_inject?: (m: Memory) => boolean;
    __AKHORT_forceIngest?: () => Promise<{ ok: boolean; error?: string }>;
    __AKHORT_status?: () => unknown;
  };
  (window as unknown as W).__AKHORT_inject = injectMemoryDirect;
  (window as unknown as W).__AKHORT_forceIngest = forceIngestLatest;
  (window as unknown as W).__AKHORT_status = status;

  function checkResponse() {
    if (!state.pendingQuery) return;

    // Strong signal: a NEW assistant message has appeared past the count at
    // capture time. We don't even need lastIngestedResponse to differ — count
    // changing is unambiguous.
    const currentCount = countAssistantMessages();
    const newMessageArrived = currentCount > state.assistantCountAtCapture;

    const latest = adapter.getLatestResponse?.() || "";
    if (!latest || latest.length < 20) return;
    if (!newMessageArrived && latest === state.lastIngestedResponse) return;
    // Don't memorialize a tool-call turn — it's a function invocation, not an
    // answer worth ingesting. The MCP loop handles it instead.
    if (MCP_MARKERS_RE.test(latest)) return;

    if (latest !== state.lastResponseText) {
      state.lastResponseText = latest;
      state.lastResponseChangedAt = Date.now();
      if (respDebounce) clearTimeout(respDebounce);
      respDebounce = setTimeout(checkResponse, RESP_QUIET_MS + 100);
      return;
    }
    if (Date.now() - state.lastResponseChangedAt < RESP_QUIET_MS) {
      if (respDebounce) clearTimeout(respDebounce);
      respDebounce = setTimeout(checkResponse, RESP_QUIET_MS + 100);
      return;
    }
    const userQuery = state.pendingQuery;
    const reply = latest.slice(0, 2000);
    state.pendingQuery = "";
    state.lastIngestedResponse = latest;
    state.assistantCountAtCapture = currentCount;
    ingestNow(userQuery, reply);
  }

  const observer = new MutationObserver(() => {
    if (mutPending) return;
    mutPending = true;
    requestAnimationFrame(() => {
      mutPending = false;
      const box = adapter.getInputBox();
      if (box) attachInputListeners(box);
      attachSendButtonListener();
      attachFormListener();
      checkResponse();
    });
  });

  // Handle "inject this memory" requests from the POPUP (separate document,
  // uses chrome.tabs.sendMessage to reach us here).
  const msgListener = (
    request: { type?: string; memory?: Memory },
    _sender: chrome.runtime.MessageSender,
    sendResponse: (r: { ok: boolean; error?: string }) => void
  ) => {
    if (request?.type === "AKHORT_INJECT_MEMORY" && request.memory) {
      const ok = injectMemoryDirect(request.memory);
      sendResponse(ok ? { ok: true } : { ok: false, error: "input box not found" });
    }
  };
  chrome.runtime.onMessage.addListener(msgListener);

  // Initial attach if input already present.
  const initBox = adapter.getInputBox();
  if (initBox) attachInputListeners(initBox);
  attachSendButtonListener();
  attachFormListener();
  observer.observe(document.body, { childList: true, subtree: true });

  console.info(`[akhort] orchestrator started on ${adapter.name} (host: ${location.hostname})`);

  return () => {
    observer.disconnect();
    chrome.runtime.onMessage.removeListener(msgListener);
    if (textDebounce) clearTimeout(textDebounce);
    if (respDebounce) clearTimeout(respDebounce);
    delete (window as unknown as { __AKHORT_inject?: unknown }).__AKHORT_inject;
  };
}
