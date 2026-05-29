// Rigorous backend + extension test. 8 diverse inputs, full pipeline
// per input. Each fact graded grounded/inference/hallucination. Reports
// stats so we can compare to earlier observations.

const BASE = "http://34.44.188.233:8000";

async function api(path, { method = "GET", body, token, timeoutMs = 90_000 } = {}) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  const headers = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const t0 = Date.now();
  let r, data;
  try {
    r = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: c.signal });
  } catch (e) { clearTimeout(t); return { ok: false, took: Date.now() - t0, error: e.message }; }
  clearTimeout(t);
  const ct = r.headers.get("content-type") || "";
  data = ct.includes("application/json") ? await r.json() : await r.text();
  return { ok: r.ok, status: r.status, took: Date.now() - t0, data };
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

const STOP = new Set([
  "with","this","that","they","them","their","there","were","been","have","has","had","into","from","than","just","very","such","also","each","when","which","being","what","where","while","then","more","over","most","some","like","because","through","other","much","know","want","make","made","said","saying","does","done","goes","comes","took","gone","very","could","would","should","might","need","time","year","years","month","week","weeks","right","good","much","both","another","place","things","thing","stuff","conversation","assistant","user","sentence","input","output","background"
]);
function grade(content, input) {
  const inp = (input || "").toLowerCase();
  const words = ((content || "").toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter(w => !STOP.has(w));
  if (words.length === 0) return { tag: "?", missing: [] };
  const missing = words.filter(w => !inp.includes(w));
  const ratio = (words.length - missing.length) / words.length;
  if (ratio >= 0.9) return { tag: "GROUNDED", missing };
  if (ratio >= 0.5) return { tag: "INFERENCE", missing };
  return { tag: "HALLUCINATION", missing };
}

const TESTS = [
  { id: "T1-factual", input: "My name is Atharva, I'm 24, born in Pune, working as a software engineer.", reply: "Got it." },
  { id: "T2-chitchat", input: "Hey what's up, how's your day going?", reply: "Hi! All good, thanks." },
  { id: "T3-technical", input: "The new server is at IP 10.20.30.40 port 8443 with TLS 1.3 enabled, 60-second timeout, running Postgres 16 and Redis 7.", reply: "Noted." },
  { id: "T4-narrative", input: "Yesterday I met Sarah at the coffee shop downtown. She mentioned she's moving to Bangalore next month for a new job at Microsoft.", reply: "Interesting." },
  { id: "T5-numeric", input: "Project Apollo budget is $250,000, deadline is March 15 2026, team size is 8 engineers.", reply: "Tracked." },
  { id: "T6-preference", input: "I prefer dark mode, vim keybindings, and PostgreSQL over MySQL.", reply: "Will remember." },
  { id: "T7-ambiguous", input: "Maybe consider revisiting that idea later if you find the time.", reply: "Okay." },
  { id: "T8-repeat-of-T1", input: "My name is Atharva, I'm 24, born in Pune, working as a software engineer.", reply: "Got it." }
];

async function ingestAndWait(token, t) {
  const beforeList = await api("/api/memories?limit=200", { token });
  const baseline = beforeList.data?.total ?? 0;

  const t0 = Date.now();
  const r = await api("/api/memory/ingest", { method: "POST", token,
    body: { user_query: t.input, assistant_reply: t.reply } });
  const ingestTookS = ((Date.now() - t0) / 1000).toFixed(2);
  const isAsync = r.data?.count === 0 && /background/i.test(r.data?.detail || "");

  let pollTookS = "0", facts = [];
  if (isAsync) {
    const pollStart = Date.now();
    for (let i = 0; i < 18; i++) { // 90s max
      await wait(5000);
      const list = await api("/api/memories?limit=200", { token });
      const n = list.data?.total ?? 0;
      if (n > baseline) {
        pollTookS = ((Date.now() - pollStart) / 1000).toFixed(1);
        facts = list.data.memories.slice(baseline);
        break;
      }
    }
  } else if (r.ok && r.data?.created?.length) {
    const list = await api("/api/memories?limit=200", { token });
    facts = (list.data.memories || []).slice(baseline);
  }
  return { ingestTookS, pollTookS, async: isAsync, mode: r.data?.mode, detail: r.data?.detail, facts };
}

(async () => {
  const email = `rigor-${Date.now()}@example.com`;
  const a = await api("/auth/signup", { method: "POST", body: { email, password: "testpass1234" } });
  const tok = a.data.access_token;
  console.log(`Test user: ${email}\n`);

  const stats = {
    total_facts: 0, grounded: 0, inference: 0, hallucination: 0, unparseable: 0,
    inputs_with_facts: 0, inputs_zero: 0,
    avg_ingest_ms: 0, avg_landed_s: 0, landed_count: 0,
    by_test: {}
  };

  for (const t of TESTS) {
    console.log("─".repeat(74));
    console.log(`▶ ${t.id}`);
    console.log(`  input: "${t.input}"`);
    const r = await ingestAndWait(tok, t);
    console.log(`  ingest: ${r.ingestTookS}s  async=${r.async}  mode=${r.mode}  detail="${r.detail || ""}"`);
    if (r.async) console.log(`  async landed after: ${r.pollTookS}s`);
    console.log(`  facts extracted: ${r.facts.length}`);
    if (r.facts.length === 0) stats.inputs_zero++; else stats.inputs_with_facts++;
    const localGrades = { g: 0, i: 0, h: 0 };
    for (const f of r.facts) {
      const g = grade(f.content, t.input + " " + t.reply);
      const tagShort = g.tag === "GROUNDED" ? "✓" : g.tag === "INFERENCE" ? "⚠" : g.tag === "HALLUCINATION" ? "✗" : "?";
      const eav = f.entity ? `[${f.entity}` + (f.attribute ? `.${f.attribute}` : "") + (f.value ? `=${f.value}` : "") + "]" : "";
      console.log(`    ${tagShort} ${g.tag.padEnd(15)} ${eav ? eav + " " : ""}"${f.content}"`);
      if (g.missing.length) console.log(`        missing: ${g.missing.slice(0, 6).join(", ")}`);
      stats.total_facts++;
      if (g.tag === "GROUNDED") { stats.grounded++; localGrades.g++; }
      else if (g.tag === "INFERENCE") { stats.inference++; localGrades.i++; }
      else if (g.tag === "HALLUCINATION") { stats.hallucination++; localGrades.h++; }
      else stats.unparseable++;
    }
    stats.avg_ingest_ms += parseFloat(r.ingestTookS) * 1000;
    if (r.pollTookS !== "0") { stats.avg_landed_s += parseFloat(r.pollTookS); stats.landed_count++; }
    stats.by_test[t.id] = { ...localGrades, async: r.async, landed_s: r.pollTookS, factCount: r.facts.length };
  }

  // Recall tests against everything stored
  console.log("\n" + "═".repeat(74));
  console.log("RECALL — against everything ingested above");
  console.log("═".repeat(74));
  const queries = [
    "what is my name and age",
    "what server config",
    "what are my preferences",
    "tell me about sarah",
    "project apollo details"
  ];
  for (const q of queries) {
    const r = await api("/api/memory/recall", { method: "POST", token: tok,
      body: { query: q, top_k: 5, context: [] } });
    console.log(`\n[${r.took}ms] "${q}" → ${r.data?.results?.length ?? 0} hits`);
    for (const h of (r.data?.results || []).slice(0, 3)) {
      console.log(`   [s=${h.score?.toFixed(3)}] "${h.memory.content}" why="${h.why || ""}"`);
    }
  }

  // Determinism check (T1 vs T8)
  console.log("\n" + "═".repeat(74));
  console.log("DETERMINISM — T1 and T8 had identical input");
  console.log("═".repeat(74));
  console.log(`  T1 facts: ${stats.by_test["T1-factual"].factCount}`);
  console.log(`  T8 facts: ${stats.by_test["T8-repeat-of-T1"].factCount}`);
  console.log(`  same count = ${stats.by_test["T1-factual"].factCount === stats.by_test["T8-repeat-of-T1"].factCount}`);

  // Summary
  console.log("\n" + "═".repeat(74));
  console.log("SUMMARY");
  console.log("═".repeat(74));
  console.log(`Total facts extracted across ${TESTS.length} inputs:  ${stats.total_facts}`);
  console.log(`  ✓ grounded:        ${stats.grounded}  (${(100*stats.grounded/Math.max(1,stats.total_facts)).toFixed(0)}%)`);
  console.log(`  ⚠ inference:       ${stats.inference}  (${(100*stats.inference/Math.max(1,stats.total_facts)).toFixed(0)}%)`);
  console.log(`  ✗ hallucination:   ${stats.hallucination}  (${(100*stats.hallucination/Math.max(1,stats.total_facts)).toFixed(0)}%)`);
  console.log(`  ? unparseable:     ${stats.unparseable}`);
  console.log();
  console.log(`Inputs that produced at least one fact:  ${stats.inputs_with_facts}/${TESTS.length}`);
  console.log(`Inputs that produced ZERO facts:         ${stats.inputs_zero}/${TESTS.length}`);
  console.log();
  console.log(`Avg ingest response: ${(stats.avg_ingest_ms / TESTS.length).toFixed(0)} ms`);
  if (stats.landed_count > 0) {
    console.log(`Avg async-landed:    ${(stats.avg_landed_s / stats.landed_count).toFixed(1)} s (over ${stats.landed_count} async ingests)`);
  }
})().catch(e => { console.error("FAIL:", e.message); process.exit(1); });
