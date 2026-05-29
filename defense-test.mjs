// Proves the new defenses actually catch the backend's hallucinations.
// Walks through:
//   1. Simulate user typing input → vocab fills with user's words
//   2. Recall returns mixed real + hallucinated facts (we fabricate them)
//   3. translate() with defenses → check what gets through to the AI file

// --- inline translator (mirrors src/content/translator.ts post-defenses) ---

const STOPWORDS = new Set([
  "with","this","that","they","them","their","there","were","been","have","has","had","into","from","than",
  "just","very","such","also","each","when","which","being","what","where","while","then","more","over","most",
  "some","like","because","through","other","much","know","want","make","made","said","saying","does","done",
  "goes","comes","took","gone","could","would","should","might","need","time","year","years","month","week",
  "weeks","right","good","both","another","place","things","thing","stuff","conversation","assistant","user",
  "sentence","input","output","background","running","using","used","prefer","prefers","based","work","works",
  "working","content","akhort"
]);
const contentWords = (s) => (s.toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOPWORDS.has(w));

function applyDefenses(memories, { minConfidence, userVocab, pinnedIds }) {
  const kept = [], rejected = [];
  for (const m of memories) {
    const id = (m.metadata?.id || "").trim();
    if (pinnedIds && id && pinnedIds.has(id)) { kept.push(m); continue; }
    const conf = m.metadata?.confidence ?? 1;
    if (typeof minConfidence === "number" && conf < minConfidence) {
      rejected.push({ memory: m, reason: `conf ${conf.toFixed(2)} < floor ${minConfidence}` });
      continue;
    }
    if (userVocab && userVocab.size > 0) {
      const words = contentWords(m.content);
      const overlap = words.some((w) => userVocab.has(w));
      if (words.length > 0 && !overlap) {
        rejected.push({ memory: m, reason: "zero word overlap with user's vocab" });
        continue;
      }
    }
    kept.push(m);
  }
  return { kept, rejected };
}

// --- scenario ---

// What the user actually said in the last 30 turns on this site
const userVocab = new Set();
const userTurns = [
  "My name is Atharva, I'm a software engineer at Tronocity Labs in Pune.",
  "I'm building Akhort, a Chrome extension for cross-AI memory.",
  "I prefer dark mode and vim keybindings."
];
for (const t of userTurns) for (const w of contentWords(t)) userVocab.add(w);

// What the backend recall returns — MIX of real and hallucinated, as
// observed in our rigor test
const recallResults = [
  // GROUNDED
  { content: "Atharva is a software engineer from Pune.",
    metadata: { id: "m1", entity: "Atharva", confidence: 0.65, source: "conversation" } },
  // GROUNDED
  { content: "Akhort is a Chrome extension built by Atharva.",
    metadata: { id: "m2", entity: "Akhort", confidence: 0.65, source: "conversation" } },
  // HALLUCINATION — leaked training phrase
  { content: "we deployed v2.4.1 to staging yesterday",
    metadata: { id: "m3", entity: "v2.4.1", confidence: 0.60, source: "conversation" } },
  // HALLUCINATION — different leaked training phrase
  { content: "standup is Mondays at 10am PT on Zoom",
    metadata: { id: "m4", entity: "standup", confidence: 0.60, source: "conversation" } },
  // HALLUCINATION — yet another
  { content: "auth_service uses FastAPI",
    metadata: { id: "m5", entity: "auth_service", confidence: 0.60, source: "conversation" } },
  // LOW CONF but RELEVANT — should drop on strict, pass on default
  { content: "user mentioned PostgreSQL",
    metadata: { id: "m6", entity: "PostgreSQL", confidence: 0.55, source: "conversation" } },
  // PINNED hallucination — explicit user trust → should pass regardless
  { content: "merge freeze starts Thursday (USER PINNED — testing pin bypass)",
    metadata: { id: "m7-pinned", entity: "merge", confidence: 0.40, source: "conversation" } }
];

function showResult(label, opts) {
  const { kept, rejected } = applyDefenses(recallResults, opts);
  console.log(`\n=== ${label} ===`);
  console.log(`  opts: ${JSON.stringify({
    minConfidence: opts.minConfidence,
    vocabSize: opts.userVocab?.size ?? 0,
    pinned: Array.from(opts.pinnedIds ?? [])
  })}`);
  console.log(`  kept (${kept.length}):`);
  for (const m of kept) console.log(`    ✓ [c=${m.metadata.confidence.toFixed(2)}] ${m.content}`);
  console.log(`  rejected (${rejected.length}):`);
  for (const r of rejected) console.log(`    ✗ ${r.reason}  →  "${r.memory.content}"`);
}

console.log("USER VOCABULARY (words user has actually said):");
console.log("  " + Array.from(userVocab).sort().join(", "));

showResult("OFF — old behaviour, no defenses",
  { minConfidence: undefined, userVocab: undefined, pinnedIds: new Set() });

showResult("DEFAULT — minConfidence 0.65, no overlap filter, no pins",
  { minConfidence: 0.65, userVocab: undefined, pinnedIds: new Set() });

showResult("OVERLAP FILTER ONLY — vocab check, no conf floor",
  { minConfidence: 0, userVocab, pinnedIds: new Set() });

showResult("BOTH — minConfidence 0.65 + overlap filter (recommended)",
  { minConfidence: 0.65, userVocab, pinnedIds: new Set() });

showResult("STRICT — minConfidence 0.80 + overlap filter",
  { minConfidence: 0.80, userVocab, pinnedIds: new Set() });

showResult("PIN BYPASS — strict mode but m7-pinned forced through",
  { minConfidence: 0.80, userVocab, pinnedIds: new Set(["m7-pinned"]) });
