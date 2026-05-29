// Smoke test of the new clustered translator output.
// Self-contained reimplementation of just the cluster+render functions
// from src/content/translator.ts so we can run it under plain `node`
// without spinning up Vite or a TS loader.

function escapeXml(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function normalizeFact(s)   { return (s || "").trim().toLowerCase().replace(/\s+/g, " "); }
function normalizeEntity(s) {
  const e = (s || "").toString().trim().toLowerCase();
  if (!e || e === "null" || e === "none") return "general";
  return e;
}

function cluster(memories) {
  const byKey = new Map();
  for (const m of memories) {
    if (!m || !m.content) continue;
    const k = normalizeFact(m.content);
    if (!k) continue;
    const ex = byKey.get(k);
    if (!ex || (m.score ?? 0) > (ex.score ?? 0)) byKey.set(k, m);
  }
  const buckets = new Map();
  for (const m of byKey.values()) {
    const e = normalizeEntity(m.metadata?.entity);
    const list = buckets.get(e) ?? [];
    list.push(m);
    buckets.set(e, list);
  }
  const out = [];
  for (const [entity, facts] of buckets) {
    facts.sort((a, b) => {
      const aR = (a.metadata?.importance ?? 0.5) * (a.score ?? 0.5);
      const bR = (b.metadata?.importance ?? 0.5) * (b.score ?? 0.5);
      return bR - aR;
    });
    out.push({ entity, facts });
  }
  out.sort((a, b) => {
    if (a.entity === "general") return 1;
    if (b.entity === "general") return -1;
    const aR = (a.facts[0]?.metadata?.importance ?? 0.5) * (a.facts[0]?.score ?? 0.5);
    const bR = (b.facts[0]?.metadata?.importance ?? 0.5) * (b.facts[0]?.score ?? 0.5);
    return bR - aR;
  });
  return out;
}

function renderXml(memories) {
  const clusters = cluster(memories);
  const lines = ["<akhort-context>"];
  for (const c of clusters) {
    if (c.entity === "general") {
      for (const f of c.facts) lines.push(`  <fact>${escapeXml(f.content)}</fact>`);
    } else {
      lines.push(`  <entity name="${escapeXml(c.entity)}">`);
      for (const f of c.facts) lines.push(`    <fact>${escapeXml(f.content)}</fact>`);
      lines.push(`  </entity>`);
    }
  }
  lines.push("</akhort-context>");
  return lines.join("\n");
}
function renderMarkdown(memories) {
  const clusters = cluster(memories);
  const lines = ["## Akhort Context"];
  for (const c of clusters) {
    if (c.entity === "general") {
      for (const f of c.facts) lines.push(`- ${(f.content || "").replace(/\s*\n+\s*/g, " ").trim()}`);
    } else {
      lines.push("");
      lines.push(`### ${c.entity}`);
      for (const f of c.facts) lines.push(`- ${(f.content || "").replace(/\s*\n+\s*/g, " ").trim()}`);
    }
  }
  return lines.join("\n");
}

const memories = [
  { content: "User is a software engineer building a Chrome extension called Akhort",
    score: 0.92, metadata: { entity: "user",   importance: 0.9,  attribute: "role" } },
  { content: "Akhort is a cross-AI memory layer (React + Vite + CRXJS + TypeScript)",
    score: 0.88, metadata: { entity: "akhort", importance: 0.95, attribute: "stack" } },
  { content: "User prefers dark mode and minimal UI with glassmorphism",
    score: 0.71, metadata: { entity: "user",   importance: 0.6,  attribute: "preference" } },
  { content: "Backend lives at http://34.10.15.28:8000, JWT bearer auth, /api/memory/* prefix",
    score: 0.84, metadata: { entity: "akhort", importance: 0.8,  attribute: "backend" } },
  { content: "User prefers dark mode and minimal UI with glassmorphism",   // duplicate
    score: 0.55, metadata: { entity: "user",   importance: 0.5 } }
];

console.log("=========================== INPUT: 5 retrieved memories ===========================");
for (const m of memories) console.log(`  • [${m.metadata?.entity || "general"}] (s=${m.score}) ${m.content}`);

console.log("\n=========================== claude (akhort-context.xml) ===========================");
console.log(renderXml(memories));

console.log("\n=========================== chatgpt (akhort-context.md) ===========================");
console.log(renderMarkdown(memories));
