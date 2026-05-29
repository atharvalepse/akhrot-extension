// Comprehensive E2E system test. Touches every layer the extension depends on,
// records concrete timings + counts, then prints a verdict per layer.
//
// Layers tested:
//   1. Backend reachable + healthy
//   2. /auth/signup + /auth/login + /auth/me
//   3. /api/memory/sdp_ingest — pattern path
//   4. /api/memory/ingest — LLM path (is it sync or async now? does it work?)
//   5. /api/memory/recall — does it return results for previously-ingested facts?
//   6. /api/memories — list endpoint working?
//   7. Async extraction completion — if ingest is async, do facts EVENTUALLY land?

const BASE = "http://34.44.188.233:8000";

const fmt = (n) => typeof n === "number" ? n.toFixed(2) : String(n);
const ms = (start) => `${((Date.now() - start) / 1000).toFixed(2)}s`;

async function api(path, opts = {}) {
  const { method = "GET", body, token, timeoutMs = 30_000 } = opts;
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { "content-type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const t0 = Date.now();
  let res, data;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  } catch (e) {
    clearTimeout(tm);
    return { ok: false, status: 0, took: Date.now() - t0, error: e.message };
  }
  clearTimeout(tm);
  const ct = res.headers.get("content-type") || "";
  data = ct.includes("application/json") ? await res.json() : await res.text();
  return { ok: res.ok, status: res.status, took: Date.now() - t0, data };
}

const results = {};
function record(layer, status, detail) {
  results[layer] = { status, detail };
  const icon = status === "green" ? "✅" : status === "yellow" ? "⚠️ " : "❌";
  console.log(`${icon} ${layer}: ${detail}`);
}

// ----- run -----
console.log("\n================= AKHORT SYSTEM TEST =================");
console.log(`backend: ${BASE}`);
console.log(`time:    ${new Date().toISOString()}\n`);

// 1. Health
{
  const r = await api("/health");
  if (!r.ok)            record("backend.reachable", "red",    `status=${r.status} took=${r.took}ms ${r.error || ""}`);
  else if (r.data?.status !== "ok") record("backend.reachable", "yellow", `health=${JSON.stringify(r.data)}`);
  else                  record("backend.reachable", "green",  `health=ok version=${r.data.version} embedder=${r.data.embedder} took=${r.took}ms`);
}

// 2. Auth
let TOK = null;
{
  const email = `systest-${Date.now()}@example.com`;
  const s = await api("/auth/signup", { method: "POST", body: { email, password: "testpass1234" } });
  if (!s.ok || !s.data?.access_token) {
    record("auth.signup", "red", `status=${s.status} body=${JSON.stringify(s.data)}`);
  } else {
    record("auth.signup", "green", `user_id=${s.data.user_id} took=${s.took}ms`);
    TOK = s.data.access_token;
  }
  if (TOK) {
    const l = await api("/auth/login", { method: "POST", body: { email, password: "testpass1234" } });
    if (!l.ok) record("auth.login", "red", `status=${l.status}`);
    else       record("auth.login", "green", `took=${l.took}ms`);

    const me = await api("/auth/me", { token: TOK });
    if (!me.ok) record("auth.me", "red", `status=${me.status}`);
    else         record("auth.me", "green", `email=${me.data.email} took=${me.took}ms`);
  }
}

if (!TOK) { console.log("\nNo token — stopping."); process.exit(1); }

// 3. sdp_ingest — try 6 inputs, expect at least SOME to extract
{
  const cases = [
    "My name is Atharva.",
    "I live in Pune.",
    "I work as a software engineer.",
    "The deadline is Friday.",
    "Akhort is a Chrome extension.",
    "I prefer dark mode."
  ];
  let total = 0, lastDetail = "";
  for (const c of cases) {
    const r = await api("/api/memory/sdp_ingest", { method: "POST", token: TOK, body: { user_query: c, assistant_reply: "OK" } });
    if (r.ok && r.data?.count > 0) total += r.data.count;
    lastDetail = r.data?.detail || "";
  }
  if (total === 0) record("ingest.sdp", "red",    `0 facts from 6 clear inputs. detail="${lastDetail}". Pattern set is too strict.`);
  else if (total < 3) record("ingest.sdp", "yellow", `${total} facts from 6 inputs — patterns very narrow`);
  else record("ingest.sdp", "green", `${total} facts from 6 inputs`);
}

// 4. LLM ingest — sync vs async + does it actually store?
let llmAsync = false;
{
  const t0 = Date.now();
  const r = await api("/api/memory/ingest", {
    method: "POST", token: TOK, timeoutMs: 180_000,
    body: { user_query: "My name is Atharva, software engineer at Tronocity Labs, based in Pune, building Akhort.", assistant_reply: "Noted." }
  });
  const tookS = (Date.now() - t0) / 1000;
  if (!r.ok) {
    record("ingest.llm.call", "red", `status=${r.status} body=${JSON.stringify(r.data).slice(0,200)}`);
  } else {
    const detail = (r.data?.detail || "").toString();
    const isAsync = /background/i.test(detail) || (tookS < 3 && r.data?.count === 0);
    llmAsync = isAsync;
    if (isAsync) {
      record("ingest.llm.call", "yellow", `ASYNC: returned in ${tookS.toFixed(1)}s count=${r.data?.count} detail="${detail}" — actual extraction queued in background`);
    } else {
      record("ingest.llm.call", "green", `SYNC: ${tookS.toFixed(1)}s count=${r.data?.count} created=${(r.data?.created || []).length}`);
    }
  }
}

// 5. List memories
{
  const r = await api("/api/memories?limit=50", { token: TOK });
  if (!r.ok) record("memories.list", "red", `status=${r.status}`);
  else {
    const n = r.data?.total ?? r.data?.memories?.length ?? 0;
    if (n === 0 && llmAsync) record("memories.list", "yellow", `0 memories — LLM was async, may not have completed yet (will check)`);
    else if (n === 0) record("memories.list", "red", `0 memories AFTER ingest call returned non-async`);
    else record("memories.list", "green", `total=${n} took=${r.took}ms`);
  }
}

// 6. If async, poll up to 3 minutes for async extraction to land
if (llmAsync) {
  console.log("\n⏳ Polling /api/memories every 10s for up to 3 min to see if async extraction completes...");
  let found = false;
  const t0 = Date.now();
  for (let i = 0; i < 18; i++) {
    await new Promise(r => setTimeout(r, 10_000));
    const r = await api("/api/memories?limit=50", { token: TOK });
    const n = r.data?.total ?? 0;
    const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
    if (n > 0) {
      console.log(`  t=${elapsed}s memories appeared: ${n}`);
      for (const m of r.data.memories.slice(-5)) {
        console.log(`     [${m.source}] entity=${m.entity || "—"} attr=${m.attribute || "—"} val=${m.value || "—"}`);
        console.log(`       "${m.content}"`);
      }
      record("ingest.async.completion", "green", `async LLM landed after ${elapsed}s with ${n} facts`);
      found = true;
      break;
    } else {
      console.log(`  t=${elapsed}s still empty`);
    }
  }
  if (!found) record("ingest.async.completion", "red", `async LLM did not land within 180s. Background worker likely broken or queue stuck.`);
}

// 7. Recall — only meaningful if SOMETHING got stored
{
  const list = await api("/api/memories?limit=50", { token: TOK });
  const stored = list.data?.total ?? 0;
  if (stored === 0) {
    record("recall", "red", `cannot test recall — nothing was stored`);
  } else {
    const t0 = Date.now();
    const r = await api("/api/memory/recall", { method: "POST", token: TOK, body: { query: "what is my name and where do i live", top_k: 5, context: [] } });
    if (!r.ok) record("recall", "red", `status=${r.status}`);
    else {
      const n = r.data?.results?.length ?? 0;
      record("recall", n > 0 ? "green" : "yellow", `${n} hits in ${r.took}ms for query "what is my name and where do i live"`);
      for (const h of (r.data.results || []).slice(0,3)) {
        console.log(`     [s=${fmt(h.score)}] "${h.memory.content}" why="${h.why || ""}"`);
      }
    }
  }
}

// 8. Extension dist freshness
console.log("\n--- extension dist check ---");
import("fs").then(async ({ default: fs }) => {
  try {
    const m = JSON.parse(fs.readFileSync("dist/manifest.json", "utf8"));
    const ip = m.host_permissions.find(s => s.includes("34."));
    record("extension.manifest", ip?.includes("34.44.188.233") ? "green" : "red", `host_permissions has ${ip}`);

    const swPath = "dist/" + fs.readdirSync("dist/assets").find(f => f.startsWith("service-worker"));
    const sw = fs.readFileSync(swPath, "utf8");
    const hasNewIp = sw.includes("34.44.188.233");
    const hasOldIp = sw.includes("34.10.15.28");
    record("extension.sw", hasNewIp && !hasOldIp ? "green" : "red", `new_ip=${hasNewIp} old_ip=${hasOldIp}`);
  } catch (e) {
    record("extension.dist", "red", e.message);
  }

  // Final summary
  console.log("\n================= VERDICT =================");
  for (const [k, v] of Object.entries(results)) {
    const icon = v.status === "green" ? "✅" : v.status === "yellow" ? "⚠️ " : "❌";
    console.log(`${icon} ${k.padEnd(28)} ${v.detail}`);
  }
});
