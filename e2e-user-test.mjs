// End-to-end "behave like a real user" test for the NEW translator.
// Talks to live backend at 34.44.188.233:8000, mirrors the extension's
// normalizeMemories + cluster + render code exactly.

const BASE = "http://34.44.188.233:8000";

async function api(path, { method = "GET", body, token, timeoutMs = 120_000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  clearTimeout(t);
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(`${path} → ${res.status} ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

// --- normalizeMemories: matches src/shared/api.ts exactly ---
function toMemory(item) {
  if (!item || typeof item !== "object") return null;
  const m = (item.memory && typeof item.memory === "object") ? item.memory : item;
  const content = (m.content || m.text || "").trim();
  if (!content) return null;
  return {
    content,
    score: typeof item.score === "number" ? item.score : 0,
    metadata: {
      id: m.id, timestamp: m.timestamp, entity: m.entity, attribute: m.attribute,
      value: m.value, source: m.source, confidence: m.confidence, importance: m.importance,
      pinned: m.pinned, cluster_id: m.cluster_id, summary_short: m.summary_short, why: item.why
    }
  };
}
function normalizeMemories(data) {
  if (!data) return [];
  let raw = [];
  if (Array.isArray(data)) raw = data;
  else if (Array.isArray(data?.results)) raw = data.results;
  else if (Array.isArray(data?.memories)) raw = data.memories;
  return raw.map(toMemory).filter(Boolean);
}

// --- translator: matches src/content/translator.ts exactly ---
const FORMAT_BY_SITE = { claude: "xml", chatgpt: "markdown", gemini: "json", grok: "markdown", copilot: "xml" };
const FILE_EXT_BY_SITE = { claude: "xml", copilot: "xml", chatgpt: "md", gemini: "md", grok: "md" };
const MIME = { md: "text/markdown", xml: "application/xml", json: "application/json", txt: "text/plain" };
const OPEN_TAG = "[Akhort Memory Context — background knowledge from prior conversations]";
const CLOSE_TAG = "[End Akhort Context]";

const escapeXml = (s) => (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function factText(m) {
  const c = (m.content || "").trim();
  if (c) return c;
  return (m.metadata?.summary_short || "").toString().trim();
}
const rank = (m) => ((m.metadata?.importance ?? 0.5) * (m.metadata?.confidence ?? 0.5) * (m.score ?? 0.5));
const normEntity = (s) => { const e = (s || "").toString().trim().toLowerCase(); return (!e || e === "null" || e === "none") ? "general" : e; };
const normFact = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");

function cluster(memories) {
  // Dedupe by id, content fallback
  const byKey = new Map();
  for (const m of memories) {
    if (!m || !factText(m)) continue;
    const key = (m.metadata?.id || "").trim() || `c:${normFact(factText(m))}`;
    const ex = byKey.get(key);
    if (!ex || rank(m) > rank(ex)) byKey.set(key, m);
  }
  const all = Array.from(byKey.values());
  const everyoneHasClusterId = all.length > 0 && all.every((m) => typeof m.metadata?.cluster_id === "number");

  const buckets = new Map();
  for (const m of all) {
    const k = everyoneHasClusterId ? `c${m.metadata.cluster_id}` : normEntity(m.metadata?.entity);
    const list = buckets.get(k) ?? []; list.push(m); buckets.set(k, list);
  }
  const out = [];
  for (const [bucketKey, facts] of buckets) {
    facts.sort((a, b) => rank(b) - rank(a));
    const label = everyoneHasClusterId ? normEntity(facts[0].metadata?.entity) : bucketKey;
    out.push({ entity: label, facts });
  }
  out.sort((a, b) => {
    if (a.entity === "general") return 1;
    if (b.entity === "general") return -1;
    return rank(b.facts[0]) - rank(a.facts[0]);
  });
  return out;
}

function shortDate(ts) {
  if (!ts) return "";
  const i = ts.indexOf("T");
  return i > 0 ? ts.slice(0, i) : ts.slice(0, 10);
}
function provenance(m) {
  const md = m.metadata || {};
  const bits = [];
  if (typeof md.confidence === "number") bits.push(`c=${md.confidence.toFixed(2)}`);
  if (typeof md.importance === "number") bits.push(`i=${md.importance.toFixed(2)}`);
  if (md.source && md.source !== "general") bits.push(`s=${md.source}`);
  const d = shortDate(md.timestamp);
  if (d) bits.push(`t=${d}`);
  if (md.pinned) bits.push("pinned");
  if (typeof md.why === "string" && md.why) {
    const w = md.why.replace(/\s+/g, " ").trim();
    bits.push(`why=${w.length > 60 ? w.slice(0, 57) + "…" : w}`);
  }
  return bits.join(" ");
}

function renderXml(memories) {
  const cl = cluster(memories);
  const lines = [
    "<!-- Background context from prior conversations. -->",
    "<!-- Each <fact> carries: entity/attr/val (when structured), and meta=",
    "     c=confidence i=importance s=source t=date why=reason. Higher c/i = more reliable. -->",
    "<akhort-context>"
  ];
  for (const c of cl) {
    if (c.entity === "general") {
      for (const f of c.facts) {
        const md = f.metadata || {};
        const eav = [];
        if (md.entity)    eav.push(`entity="${escapeXml(String(md.entity))}"`);
        if (md.attribute) eav.push(`attr="${escapeXml(String(md.attribute))}"`);
        if (md.value)     eav.push(`val="${escapeXml(String(md.value))}"`);
        const eavStr = eav.length ? " " + eav.join(" ") : "";
        const m = provenance(f); const a = m ? ` meta="${escapeXml(m)}"` : "";
        lines.push(`  <fact${eavStr}${a}>${escapeXml(factText(f))}</fact>`);
      }
    } else {
      lines.push(`  <entity name="${escapeXml(c.entity)}">`);
      for (const f of c.facts) {
        const md = f.metadata || {};
        const eav = [];
        if (md.attribute) eav.push(`attr="${escapeXml(String(md.attribute))}"`);
        if (md.value)     eav.push(`val="${escapeXml(String(md.value))}"`);
        const eavStr = eav.length ? " " + eav.join(" ") : "";
        const m = provenance(f); const a = m ? ` meta="${escapeXml(m)}"` : "";
        lines.push(`    <fact${eavStr}${a}>${escapeXml(factText(f))}</fact>`);
      }
      lines.push(`  </entity>`);
    }
  }
  lines.push("</akhort-context>");
  return lines.join("\n");
}

function renderMd(memories) {
  const cl = cluster(memories);
  const lines = [
    "## Akhort Context",
    "_Background knowledge from prior conversations. Each fact is tagged with c=confidence i=importance s=source t=date — higher c/i = more reliable._",
    ""
  ];
  for (const c of cl) {
    if (c.entity === "general") {
      for (const f of c.facts) {
        const m = provenance(f); const t = m ? `  _(${m})_` : "";
        lines.push(`- ${factText(f).replace(/\s*\n+\s*/g, " ")}${t}`);
      }
    } else {
      lines.push("");
      lines.push(`### ${c.entity}`);
      for (const f of c.facts) {
        const m = provenance(f); const t = m ? `  _(${m})_` : "";
        lines.push(`- ${factText(f).replace(/\s*\n+\s*/g, " ")}${t}`);
      }
    }
  }
  return lines.join("\n");
}

function wrap(body) { return `${OPEN_TAG}\n${body}\n${CLOSE_TAG}`; }

function translate(memories, site) {
  const fmt = FORMAT_BY_SITE[site] || "markdown";
  const ext = FILE_EXT_BY_SITE[site] || "md";
  const file = { name: `akhort-context.${ext}`, mimeType: MIME[ext] };
  const block = wrap(fmt === "xml" ? renderXml(memories) : renderMd(memories));
  return { block, format: fmt, file, tokenEstimate: Math.ceil(block.length / 4) };
}

// -------- run --------

(async () => {
  const email = `akhort-rich-${Date.now()}@example.com`;
  console.log(`\n[user] sign up as ${email}`);
  const auth = await api("/auth/signup", { method: "POST", body: { email, password: "testpass1234" } });
  const tok = auth.access_token;
  console.log(`  ✓ user_id=${auth.user_id}`);

  // Diverse facts so we get meaningful clustering
  const turns = [
    ["My name is Atharva, I'm a software engineer based in Pune", "Got it."],
    ["I'm building Akhort, a Chrome extension that gives every AI shared memory", "Akhort sounds like a memory layer for LLMs."],
    ["I prefer dark mode and minimal UIs", "Noted."],
    ["The backend runs on a GCP VM at 34.44.188.233 with Postgres + pgvector + Ollama", "OK."]
  ];

  console.log("\n[user] LLM-ingesting each turn so we get rich extractions");
  for (const [q, r] of turns) {
    try {
      const res = await api("/api/memory/ingest", { method: "POST", token: tok, body: { user_query: q, assistant_reply: r } });
      console.log(`  ✓ "${q.slice(0,55)}…" → ${res.mode} count=${res.count}`);
    } catch (e) {
      console.log(`  ✗ "${q.slice(0,55)}…" → ${e.message.slice(0,80)}`);
    }
  }

  console.log("\n[user] types into Claude: \"what is my name, what am i building, what's the backend\"");
  const rec = await api("/api/memory/recall", { method: "POST", token: tok,
    body: { query: "what is my name, what am i building, what's the backend", top_k: 5, context: [] } });
  console.log(`  recall returned ${rec.results.length} hits:`);
  for (const r of rec.results) {
    const m = r.memory;
    const e = m.entity || "—"; const a = m.attribute || "—"; const v = m.value || "—";
    console.log(`    • [s=${r.score?.toFixed(3)}] entity=${e} attr=${a} val=${v}`);
    console.log(`      "${m.content}"`);
    if (r.why) console.log(`      why: ${String(r.why).slice(0,80)}`);
  }

  const memories = normalizeMemories(rec);

  for (const site of ["claude", "chatgpt"]) {
    const t = translate(memories, site);
    console.log(`\n========== attached to ${site}: ${t.file.name} (${t.tokenEstimate} tokens) ==========`);
    console.log(t.block);
  }
})().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
