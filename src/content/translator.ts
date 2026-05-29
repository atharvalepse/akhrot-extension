// Akhort — client-side context translator.
//
// Pipeline: backend recall returns the top-K most relevant memories →
// translate() dedupes them, clusters by entity (using metadata.entity from
// the SDP/LLM ingest pipeline), and emits ONE coherent file per target AI.
//
// Output forms (one file per call, never N files):
//   Claude / Copilot     → akhort-context.xml  (entity-grouped <fact> tags)
//   ChatGPT / Gemini / others → akhort-context.md   (entity headings + bullets)
//   Numbered fallback     → flat deduped list (sites with no good doc format)

import type { Memory } from "../shared/types";

export type Format = "xml" | "markdown" | "json" | "numbered";

export interface TranslateResult {
  block: string;
  tokenEstimate: number;
  format: Format;
  /** Suggested file form when injecting as an attachment instead of text.
   *  Picked per-AI for best parse efficiency: Claude/Copilot like .xml,
   *  most others like .md. Token cost is essentially identical to the
   *  inline text — the win is a cleaner composer UI. */
  file: {
    name: string;
    mimeType: string;
    extension: "md" | "xml" | "json" | "txt";
  };
  /** Diagnostic — how many distinct entity clusters the document carries. */
  clusters: number;
  /** Diagnostic — how many memories survived dedupe + budget truncation. */
  facts: number;
}

const FORMAT_BY_SITE: Record<string, Format> = {
  claude: "xml",
  chatgpt: "markdown",
  gemini: "json",
  perplexity: "numbered",
  grok: "markdown",
  copilot: "xml",
  you: "numbered",
  poe: "numbered",
  huggingchat: "numbered"
};

// Per-AI file extension picked for native readability. .md works on every
// frontier model (Anthropic/OpenAI/Google all parse markdown cleanly); .xml
// for the two sites whose models are trained heavily on XML tags.
type FileExt = "md" | "xml" | "json" | "txt";
const FILE_EXT_BY_SITE: Record<string, FileExt> = {
  claude:      "xml",
  copilot:     "xml",
  gemini:      "md",   // override the JSON inline format — md is more compact in a file
  chatgpt:     "md",
  perplexity:  "md",
  grok:        "md",
  you:         "md",
  poe:         "md",
  huggingchat: "md"
};
const MIME_BY_EXT: Record<FileExt, string> = {
  md:   "text/markdown",
  xml:  "application/xml",
  json: "application/json",
  txt:  "text/plain"
};

const CONTEXT_WINDOW_BY_SITE: Record<string, number> = {
  claude: 200000,
  chatgpt: 128000,
  gemini: 1000000,
  perplexity: 128000,
  grok: 128000,
  copilot: 128000,
  you: 32000,
  poe: 32000,
  huggingchat: 32000
};

const OPEN_TAG  = "[Akhort Memory Context — background knowledge from prior conversations]";
const CLOSE_TAG = "[End Akhort Context]";

function estimateTokens(s: string): number { return Math.ceil((s || "").length / 4); }

function escapeXml(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function trimContent(content: string, maxTokens: number): string {
  const maxChars = Math.max(40, maxTokens * 4);
  if (content.length <= maxChars) return content;
  return content.slice(0, maxChars - 12).trimEnd() + "…[trimmed]";
}

// ---------- clustering ----------

interface Cluster { entity: string; facts: Memory[] }

function normalizeFact(s: string): string {
  return (s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeEntity(s: string | undefined | null): string {
  const e = (s || "").toString().trim().toLowerCase();
  if (!e || e === "null" || e === "none") return "general";
  return e;
}

/** ALWAYS use the canonical `content`. `summary_short` is the backend's
 *  optional 1-line trim — using it as the primary representation would
 *  silently drop detail the LLM needs. Only fall back to summary_short if
 *  content is somehow empty (defensive: shouldn't happen post-normalize). */
function factText(m: Memory): string {
  const c = (m.content || "").trim();
  if (c) return c;
  const s = (m.metadata?.summary_short || "").toString().trim();
  return s;
}

/** Combined rank: backend importance × backend confidence × retrieval score
 *  × recency boost. Each factor defaults to 0.5 so missing metadata doesn't
 *  zero out a memory.
 *
 *  Recency boost: facts created in the last 7 days get a small multiplier
 *  (up to 1.2x at fresh, decaying to 1.0x at 7+ days). This biases the
 *  model toward the user's most-recent context — and demotes old
 *  hallucinations that accumulated in early DB poisoning. */
function rank(m: Memory): number {
  const imp  = (m.metadata?.importance  ?? 0.5);
  const conf = (m.metadata?.confidence  ?? 0.5);
  const sc   = (m.score                 ?? 0.5);
  // Recency: 1.2x at age 0, linearly down to 1.0x at age 7 days.
  let recency = 1.0;
  const ts = m.metadata?.timestamp;
  if (ts) {
    const ageDays = Math.max(0, (Date.now() - Date.parse(ts)) / (1000 * 60 * 60 * 24));
    recency = ageDays >= 7 ? 1.0 : 1.0 + 0.2 * (1 - ageDays / 7);
  }
  return imp * conf * sc * recency;
}

/**
 * Dedupe → bucket by entity → rank.
 *
 * Dedupe key: backend `id` first (canonical — same id = same row), then
 * normalized content as a fallback (catches near-duplicates the backend
 * happened to store twice). NOT keyed on summary_short — two memories
 * with the same trim but different content would collide and we'd lose
 * detail.
 *
 * Bucketing: prefers backend `cluster_id` when every memory carries one
 * (the backend's own clustering is presumably better than ours). Falls
 * back to `metadata.entity` otherwise. Memories with neither land in
 * "general" which the renderers print last.
 *
 * Ranking: importance × confidence × score (each defaults 0.5 if missing,
 * so a memory with full content but no metadata still ranks above empty).
 */
function cluster(memories: Memory[]): Cluster[] {
  // Step 1: dedupe by id; fall back to normalized content for memories
  // without an id (defensive — backend always supplies one).
  const byKey = new Map<string, Memory>();
  for (const m of memories) {
    if (!m || !factText(m)) continue;
    const key = (m.metadata?.id || "").trim() || `c:${normalizeFact(factText(m))}`;
    const existing = byKey.get(key);
    if (!existing || rank(m) > rank(existing)) byKey.set(key, m);
  }

  // Step 2: pick the bucketing signal. If every memory has a backend
  // cluster_id, use those buckets — the backend already did the work.
  // Otherwise fall back to entity-based grouping.
  const all = Array.from(byKey.values());
  const everyoneHasClusterId = all.length > 0 && all.every(
    (m) => typeof m.metadata?.cluster_id === "number"
  );

  const buckets = new Map<string, Memory[]>();
  for (const m of all) {
    const key = everyoneHasClusterId
      ? `c${m.metadata?.cluster_id}`        // synthetic cluster name
      : normalizeEntity(m.metadata?.entity);
    const list = buckets.get(key) ?? [];
    list.push(m);
    buckets.set(key, list);
  }

  // Step 3: sort facts inside each cluster + label cluster with the most
  // common entity (so "c12" reads as the actual entity name in the file).
  const out: Cluster[] = [];
  for (const [bucketKey, facts] of buckets) {
    facts.sort((a, b) => rank(b) - rank(a));
    let label = bucketKey;
    if (everyoneHasClusterId) {
      // Use the entity of the highest-ranked fact in the cluster (already
      // first after the sort above).
      label = normalizeEntity(facts[0].metadata?.entity);
    }
    out.push({ entity: label, facts });
  }

  // Step 4: order clusters — "general" goes last; named entities sorted
  // by their top fact's rank.
  out.sort((a, b) => {
    if (a.entity === "general") return 1;
    if (b.entity === "general") return -1;
    return rank(b.facts[0]) - rank(a.facts[0]);
  });
  return out;
}

// ---------- renderers ----------

/** Short ISO date (YYYY-MM-DD) from any ISO timestamp; empty on parse fail. */
function shortDate(ts: string | undefined): string {
  if (!ts) return "";
  const i = ts.indexOf("T");
  return i > 0 ? ts.slice(0, i) : ts.slice(0, 10);
}

/** Compact provenance tail — every signal the LLM might use to weigh the
 *  fact, in 1–3 char keys to keep tokens tight:
 *    c=confidence  i=importance  s=source  t=YYYY-MM-DD  pinned
 *  Plus the `why` reasoning if the backend supplied one with recall.
 *  Skipped entirely when every field is missing. */
function provenance(m: Memory): string {
  const md = m.metadata ?? {};
  const bits: string[] = [];
  if (typeof md.confidence === "number") bits.push(`c=${md.confidence.toFixed(2)}`);
  if (typeof md.importance === "number") bits.push(`i=${md.importance.toFixed(2)}`);
  if (md.source && md.source !== "general") bits.push(`s=${md.source}`);
  const d = shortDate(md.timestamp);
  if (d) bits.push(`t=${d}`);
  if (md.pinned) bits.push("pinned");
  if (typeof md.why === "string" && md.why) {
    // Truncate why to keep tokens reasonable; full reasoning lives in the
    // panel UI / dashboard for inspection.
    const w = md.why.replace(/\s+/g, " ").trim();
    bits.push(`why=${w.length > 60 ? w.slice(0, 57) + "…" : w}`);
  }
  return bits.join(" ");
}

/** When the backend supplies a structured (entity, attribute, value) triple,
 *  surface it as XML attrs so the LLM can use it directly. Empty string
 *  when none are populated. */
function eavAttrs(m: Memory): string {
  const md = m.metadata ?? {};
  const attrs: string[] = [];
  if (md.entity)    attrs.push(`entity="${escapeXml(String(md.entity))}"`);
  if (md.attribute) attrs.push(`attr="${escapeXml(String(md.attribute))}"`);
  if (md.value)     attrs.push(`val="${escapeXml(String(md.value))}"`);
  return attrs.length ? " " + attrs.join(" ") : "";
}

function renderXml(memories: Memory[]): string {
  const clusters = cluster(memories);
  const lines = [
    `<!-- Background context from prior conversations. -->`,
    `<!-- Each <fact> carries: entity/attr/val (when structured), and meta=`,
    `     c=confidence i=importance s=source t=date why=reason. Higher c/i = more reliable. -->`,
    `<akhort-context>`
  ];
  for (const c of clusters) {
    if (c.entity === "general") {
      for (const f of c.facts) {
        const meta = provenance(f);
        const metaAttr = meta ? ` meta="${escapeXml(meta)}"` : "";
        lines.push(`  <fact${eavAttrs(f)}${metaAttr}>${escapeXml(factText(f))}</fact>`);
      }
    } else {
      lines.push(`  <entity name="${escapeXml(c.entity)}">`);
      for (const f of c.facts) {
        const meta = provenance(f);
        const metaAttr = meta ? ` meta="${escapeXml(meta)}"` : "";
        // entity is already on the wrapper — don't repeat it on every fact;
        // still surface attr/val if present so the LLM gets the structured pair.
        const md = f.metadata ?? {};
        const eav: string[] = [];
        if (md.attribute) eav.push(`attr="${escapeXml(String(md.attribute))}"`);
        if (md.value)     eav.push(`val="${escapeXml(String(md.value))}"`);
        const eavStr = eav.length ? " " + eav.join(" ") : "";
        lines.push(`    <fact${eavStr}${metaAttr}>${escapeXml(factText(f))}</fact>`);
      }
      lines.push(`  </entity>`);
    }
  }
  lines.push("</akhort-context>");
  return lines.join("\n");
}

function renderMarkdown(memories: Memory[]): string {
  const clusters = cluster(memories);
  const lines = [
    "## Akhort Context",
    "_Background knowledge from prior conversations. Each fact is tagged with c=confidence i=importance s=source — higher = more reliable._",
    ""
  ];
  for (const c of clusters) {
    if (c.entity === "general") {
      for (const f of c.facts) {
        const meta = provenance(f);
        const tail = meta ? `  _(${meta})_` : "";
        lines.push(`- ${factText(f).replace(/\s*\n+\s*/g, " ")}${tail}`);
      }
    } else {
      lines.push("");
      lines.push(`### ${c.entity}`);
      for (const f of c.facts) {
        const meta = provenance(f);
        const tail = meta ? `  _(${meta})_` : "";
        lines.push(`- ${factText(f).replace(/\s*\n+\s*/g, " ")}${tail}`);
      }
    }
  }
  return lines.join("\n");
}

function renderJson(memories: Memory[]): string {
  const clusters = cluster(memories);
  const obj: Record<string, Array<{ fact: string; c?: number; i?: number; s?: string }>> = {};
  for (const c of clusters) {
    obj[c.entity] = c.facts.map((f) => {
      const md = f.metadata ?? {};
      const row: { fact: string; c?: number; i?: number; s?: string } = { fact: factText(f) };
      if (typeof md.confidence === "number") row.c = +md.confidence.toFixed(2);
      if (typeof md.importance === "number") row.i = +md.importance.toFixed(2);
      if (md.source && md.source !== "general") row.s = md.source;
      return row;
    });
  }
  return "```json\n" + JSON.stringify({ context: obj }, null, 2) + "\n```";
}

function renderNumbered(memories: Memory[]): string {
  // Flat list — sites that get this format (perplexity, you, poe,
  // huggingchat) don't render headings well in their composers. We still
  // dedupe + cluster-rank even though we flatten the output.
  const clusters = cluster(memories);
  const flat: string[] = [];
  for (const c of clusters) {
    for (const f of c.facts) flat.push(factText(f).replace(/\s*\n+\s*/g, " "));
  }
  return flat.map((t, i) => `${i + 1}. ${t}`).join("\n");
}

function renderByFormat(format: Format, memories: Memory[]): string {
  switch (format) {
    case "xml":      return renderXml(memories);
    case "markdown": return renderMarkdown(memories);
    case "json":     return renderJson(memories);
    case "numbered": return renderNumbered(memories);
  }
}

function wrap(body: string): string {
  return `${OPEN_TAG}\n${body}\n${CLOSE_TAG}`;
}

function countClusters(memories: Memory[]): number {
  return cluster(memories).length;
}

function fitToBudget(format: Format, memories: Memory[], budgetTokens: number) {
  const sorted = memories.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
  const current = sorted.slice();

  while (current.length > 0) {
    const block = wrap(renderByFormat(format, current));
    const tokens = estimateTokens(block);
    if (tokens <= budgetTokens) return { items: current, block, tokens };
    current.pop();
  }
  if (sorted.length === 0) {
    const empty = wrap(renderByFormat(format, []));
    return { items: [] as Memory[], block: empty, tokens: estimateTokens(empty) };
  }
  const best = sorted[0];
  const overhead = estimateTokens(wrap(renderByFormat(format, [{ ...best, content: "" }])));
  const room = Math.max(20, budgetTokens - overhead);
  const truncated: Memory = { ...best, content: trimContent(best.content || "", room) };
  const block = wrap(renderByFormat(format, [truncated]));
  return { items: [truncated], block, tokens: estimateTokens(block) };
}

// ---------- defense filters ----------
//
// The backend is currently shipping ~47% hallucinated facts (most landing
// at default confidence 0.60, with content unrelated to anything the user
// has actually said). Until the backend FT is fixed, these client-side
// filters keep the worst of it from reaching the chat AI.

export interface DefenseOptions {
  /** Drop facts with confidence below this. */
  minConfidence?: number;
  /** Drop facts whose content shares ZERO non-stopword words with any
   *  word in this set (the user's recent vocabulary). Catches leaked
   *  training phrases. Pass undefined to disable. */
  userVocab?: Set<string>;
  /** Memory IDs the user explicitly pinned — these BYPASS all filters. */
  pinnedIds?: Set<string>;
}

const STOPWORDS = new Set([
  "with","this","that","they","them","their","there","were","been","have","has","had","into","from","than",
  "just","very","such","also","each","when","which","being","what","where","while","then","more","over","most",
  "some","like","because","through","other","much","know","want","make","made","said","saying","does","done",
  "goes","comes","took","gone","could","would","should","might","need","time","year","years","month","week",
  "weeks","right","good","both","another","place","things","thing","stuff","conversation","assistant","user",
  "sentence","input","output","background","running","using","used","prefer","prefers","based","work","works",
  "working","content","akhort"
]);

function contentWords(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOPWORDS.has(w));
}

/** Apply confidence floor + input-overlap filter. Pinned memories pass
 *  through untouched. Returns the filtered list AND a tally of why each
 *  rejection happened — useful for the panel debug log. */
export function applyDefenses(
  memories: Memory[],
  opts: DefenseOptions
): { kept: Memory[]; rejected: Array<{ memory: Memory; reason: string }> } {
  const kept: Memory[] = [];
  const rejected: Array<{ memory: Memory; reason: string }> = [];
  const floor = opts.minConfidence ?? 0;
  const vocab = opts.userVocab;
  const pinned = opts.pinnedIds;

  for (const m of memories) {
    const id = (m.metadata?.id || "").trim();
    if (pinned && id && pinned.has(id)) { kept.push(m); continue; }

    const conf = m.metadata?.confidence ?? 1;
    if (conf < floor) {
      rejected.push({ memory: m, reason: `conf ${conf.toFixed(2)} < floor ${floor}` });
      continue;
    }

    if (vocab && vocab.size > 0) {
      const words = contentWords(m.content);
      const overlap = words.some((w) => vocab.has(w));
      if (words.length > 0 && !overlap) {
        rejected.push({ memory: m, reason: "zero word overlap with user's recent input vocabulary" });
        continue;
      }
    }

    kept.push(m);
  }
  return { kept, rejected };
}

export function translate(
  memories: Memory[],
  targetSite: string,
  defenses: DefenseOptions = {}
): TranslateResult {
  let list = Array.isArray(memories) ? memories.filter((m) => m && m.content) : [];

  // Layered defense: confidence floor → overlap filter → recency-aware
  // ranking happens later inside cluster() via rank().
  if (defenses.minConfidence != null || defenses.userVocab || defenses.pinnedIds) {
    const { kept, rejected } = applyDefenses(list, defenses);
    if (rejected.length) {
      console.info(`[akhort translator] dropped ${rejected.length} fact(s):`);
      for (const r of rejected) console.info(`  • ${r.reason} — "${r.memory.content.slice(0, 60)}"`);
    }
    list = kept;
  }

  const format = FORMAT_BY_SITE[targetSite] || "numbered";
  const ext = FILE_EXT_BY_SITE[targetSite] || "md";
  const file = { name: `akhort-context.${ext}`, mimeType: MIME_BY_EXT[ext], extension: ext };
  const contextWindow = CONTEXT_WINDOW_BY_SITE[targetSite] || 32000;
  const budget = Math.min(2000, Math.floor(contextWindow * 0.1));
  if (list.length === 0) {
    return { block: "", tokenEstimate: 0, format, file, clusters: 0, facts: 0 };
  }
  const fit = fitToBudget(format, list, budget);
  return {
    block: fit.block,
    tokenEstimate: fit.tokens,
    format,
    file,
    clusters: countClusters(fit.items),
    facts: fit.items.length
  };
}

export const TRANSLATE_META = { FORMAT_BY_SITE, CONTEXT_WINDOW_BY_SITE, OPEN_TAG, CLOSE_TAG };
