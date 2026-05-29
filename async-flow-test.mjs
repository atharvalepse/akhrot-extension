// Simulates the NEW orchestrator's ingestNow flow end-to-end against the
// live backend. Mirrors the extension's logic exactly:
//   1. record baseline /api/memories count
//   2. POST /api/memory/ingest (which now responds in ~300ms with isAsync)
//   3. detect isAsync from the response (count=0 + detail "background")
//   4. poll /api/memories every 5s up to 60s
//   5. as soon as count > baseline → "Memory saved", refresh, stop
//   6. on timeout → clear silently

const BASE = "http://34.44.188.233:8000";

async function api(path, { method = "GET", body, token, timeoutMs = 60_000 } = {}) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  const headers = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const r = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: c.signal });
  clearTimeout(t);
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(`${path} → ${r.status} ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

async function simulatedIngestNow(token, userQuery, reply) {
  console.log(`\n[orchestrator] ingest → "${userQuery.slice(0, 60)}"`);
  console.log(`[orchestrator] K_SAVING := true   (Pac-Man starts eating)`);
  const startedAt = Date.now();

  // 1. baseline
  const pre = await api("/api/memories?limit=50", { token });
  const baseline = pre.total ?? 0;
  console.log(`[orchestrator] baseline memory count = ${baseline}`);

  // 2. POST ingest
  const t0 = Date.now();
  const res = await api("/api/memory/ingest", { method: "POST", token,
    body: { user_query: userQuery, assistant_reply: reply } });
  const tookS = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[SW] ingest response in ${tookS}s: mode=${res.mode || "?"} count=${res.count} detail="${res.detail || ""}"`);

  // 3. detect async
  const isAsync = (res.count === 0) && /background/i.test(res.detail || "");
  console.log(`[SW] isAsync detected: ${isAsync}`);

  if (isAsync) {
    // 4. poll
    console.log(`[orchestrator] polling /api/memories every 5s up to 60s...`);
    const pollStart = Date.now();
    let landed = false;
    while (Date.now() - pollStart < 60_000) {
      await wait(5_000);
      const list = await api("/api/memories?limit=50", { token });
      const n = list.total ?? 0;
      const elapsed = ((Date.now() - pollStart) / 1000).toFixed(0);
      console.log(`  t=${elapsed}s memory count = ${n} ${n > baseline ? "← NEW!" : ""}`);
      if (n > baseline) {
        const fresh = list.memories.slice(baseline);
        for (const m of fresh) {
          console.log(`    [${m.source}] entity=${m.entity || "—"} attr=${m.attribute || "—"} val=${m.value || "—"}`);
          console.log(`      "${m.content}"  (c=${m.confidence?.toFixed(2)} i=${m.importance?.toFixed(2)})`);
        }
        landed = true;
        break;
      }
    }
    if (!landed) console.log(`[orchestrator] poll timed out — no new facts after 60s`);
    else        console.log(`[orchestrator] async ingest landed after ${((Date.now() - pollStart) / 1000).toFixed(1)}s`);
  } else {
    console.log(`[orchestrator] sync path — refreshing memory list once`);
    const list = await api("/api/memories?limit=50", { token });
    console.log(`[orchestrator] new total: ${list.total}`);
  }

  console.log(`[orchestrator] K_SAVING := false  (Pac-Man stops, "Memory saved" toast fires)`);
  const totalS = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[orchestrator] total ingest duration (user-visible) = ${totalS}s`);
}

(async () => {
  const email = `flowsim-${Date.now()}@example.com`;
  console.log(`Signup as ${email}`);
  const a = await api("/auth/signup", { method: "POST", body: { email, password: "testpass1234" } });
  console.log(`✓ token issued`);

  console.log("\n" + "═".repeat(72));
  console.log("SIMULATING: user sends a message on claude.ai, response arrives, ingestNow fires");
  console.log("═".repeat(72));
  await simulatedIngestNow(a.access_token,
    "My name is Atharva, software engineer at Tronocity Labs, building Akhort in Pune.",
    "Got it Atharva.");

  console.log("\n" + "═".repeat(72));
  console.log("SIMULATING: second message");
  console.log("═".repeat(72));
  await simulatedIngestNow(a.access_token,
    "The new server runs at 34.44.188.233 with Postgres + pgvector + Ollama.",
    "Understood.");
})().catch(e => { console.error("FAIL:", e.message); process.exit(1); });
