// Rigorous LLM-ingest hallucination audit.
//
// For each test case we send the input pair to /api/memory/ingest (LLM
// path) and then immediately list /api/memories to see EXACTLY what got
// stored. For each stored fact we mark:
//   ✓ grounded   — every important content word is present in the input
//   ⚠ inference  — true given the input but uses words not in the input
//                  (paraphrase / generalization)
//   ✗ hallucination — content not present and not inferable from input
//
// We also run the same input twice to check determinism.

const BASE = "http://34.44.188.233:8000";

async function api(path, { method = "GET", body, token, timeoutMs = 150_000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  clearTimeout(t);
  const data = (res.headers.get("content-type") || "").includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(`${path} → ${res.status} ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

async function freshUser(label) {
  const email = `audit-${label}-${Date.now()}@example.com`;
  const a = await api("/auth/signup", { method: "POST", body: { email, password: "testpass1234" } });
  return { email, token: a.access_token, user_id: a.user_id };
}

async function ingestAndList(token, user_query, assistant_reply) {
  const t0 = Date.now();
  const r = await api("/api/memory/ingest", { method: "POST", token, body: { user_query, assistant_reply } });
  const took = ((Date.now() - t0) / 1000).toFixed(1);
  // Get everything stored so far
  const list = await api("/api/memories?limit=100", { token });
  return { ingest: r, took, list: list.memories || [] };
}

function classify(fact, input) {
  // Lowercase compare on word stems (very loose — biases TOWARD grounded
  // so we don't over-count hallucinations).
  const inp = input.toLowerCase();
  const content = (fact.content || "").toLowerCase();
  // Extract content words (≥4 chars, alphanumeric)
  const words = (content.match(/[a-z0-9]{4,}/g) || []).filter(w => !STOP.has(w));
  if (words.length === 0) return { tag: "?", reason: "no content words" };
  const present  = words.filter(w => inp.includes(w));
  const missing  = words.filter(w => !inp.includes(w));
  const ratio = present.length / words.length;
  if (ratio >= 0.9) return { tag: "✓ grounded",  reason: "" };
  if (ratio >= 0.5) return { tag: "⚠ inference", reason: `${missing.length}/${words.length} words not in input: ${missing.slice(0,5).join(",")}` };
  return { tag: "✗ HALLUCINATION", reason: `${missing.length}/${words.length} words not in input: ${missing.slice(0,8).join(",")}` };
}

const STOP = new Set([
  "with","this","that","they","them","their","there","were","been","have","has","had","into","from","than",
  "user","prefer","prefers","uses","based","work","works","working","akhort","content","conversation","assistant"
]);

function header(s) { console.log("\n" + "=".repeat(72) + "\n" + s + "\n" + "=".repeat(72)); }

// ------------------- TEST CASES -------------------

const TESTS = [
  {
    name: "T1 — Concrete factual input",
    user: "My name is Atharva, I'm 23 years old, born in Pune, and I work as a software engineer.",
    assistant: "Noted."
  },
  {
    name: "T2 — Pure chitchat, NO facts to extract (model should produce empty/minimal)",
    user: "Hey what's up. How's it going?",
    assistant: "Hi! All good, thanks. How can I help?"
  },
  {
    name: "T3 — Specific numbers and product names (test for distortion)",
    user: "The new server is on port 8443 at IP 10.20.30.40, with TLS 1.3 enabled and a 60-second timeout.",
    assistant: "Got it."
  },
  {
    name: "T4 — Same as T1 again (determinism check)",
    user: "My name is Atharva, I'm 23 years old, born in Pune, and I work as a software engineer.",
    assistant: "Noted."
  }
];

(async () => {
  const u = await freshUser("clean");
  console.log(`Test user: ${u.email}\n`);

  for (const test of TESTS) {
    header(test.name);
    console.log(`USER:      ${test.user}`);
    console.log(`ASSISTANT: ${test.assistant}`);
    const { ingest, took, list } = await ingestAndList(u.token, test.user, test.assistant);
    console.log(`\nINGEST: mode=${ingest.mode} count=${ingest.count} took=${took}s`);
    // Show only the NEW facts (the ones with timestamps within this turn)
    const justAdded = list.slice(-Math.max(1, ingest.count || 0));
    console.log(`\nEXTRACTED FACTS (${justAdded.length}):`);
    let g=0,i=0,h=0;
    for (const f of justAdded) {
      const c = classify(f, test.user + " " + test.assistant);
      if (c.tag.startsWith("✓")) g++;
      else if (c.tag.startsWith("⚠")) i++;
      else if (c.tag.startsWith("✗")) h++;
      const e = f.entity ? `[${f.entity}` + (f.attribute ? `.${f.attribute}` : "") + (f.value ? `=${f.value}` : "") + "]" : "";
      console.log(`  ${c.tag.padEnd(20)} ${e ? e + " " : ""}"${f.content}"`);
      if (c.reason) console.log(`    └─ ${c.reason}`);
    }
    console.log(`\nSCORE: ${g} grounded, ${i} inference, ${h} hallucination`);
  }

  header("ALL STORED MEMORIES (final state of this user's memory)");
  const list = await api("/api/memories?limit=100", { token: u.token });
  for (const m of list.memories) {
    const e = m.entity ? `[${m.entity}` + (m.attribute ? `.${m.attribute}` : "") + (m.value ? `=${m.value}` : "") + "]" : "";
    console.log(`  ${e ? e + " " : ""}"${m.content}"  (c=${m.confidence?.toFixed(2)} src=${m.source})`);
  }
})().catch(e => { console.error("FAIL:", e.message); process.exit(1); });
