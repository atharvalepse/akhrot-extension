// Akhort — single memory row inside the expanded panel.
// Title = first ~40 chars of content. Date pill = relative time. Hover
// reveals Pin + Delete actions:
//   • Pin   → bypasses all client-side defense filters for this memory
//   • Delete → DELETE /api/memories/{id} on the backend + remove from panel
// Click the card body itself → injects the memory into the chat input.

import { useState } from "react";
import { Memory } from "../../shared/types";

interface Props {
  memory: Memory;
  pinned?: boolean;
  onClick?: () => void;
  onPin?: () => void;
  onDelete?: () => void;
}

export default function MemoryCard({ memory, pinned, onClick, onPin, onDelete }: Props) {
  const [busy, setBusy] = useState(false);
  const text = (memory.content || "").trim();
  const splitAt = text.indexOf(" ", 40);
  const title = splitAt > 0 && splitAt < 60 ? text.slice(0, splitAt) : text.slice(0, 50);
  const desc  = text.length > title.length ? text.slice(title.length).trim() : "";
  const ts    = formatTimestamp(memory.metadata?.timestamp);
  const conf  = memory.metadata?.confidence;

  function handle(e: React.MouseEvent, fn?: () => void) {
    e.stopPropagation();
    if (!fn || busy) return;
    setBusy(true);
    try { fn(); } finally { setTimeout(() => setBusy(false), 400); }
  }

  return (
    <div
      className={"akhort-mem-card" + (pinned ? " is-pinned" : "")}
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onClick?.(); }}
    >
      <div className="akhort-mem-title-row">
        <div className="akhort-mem-title">{title || "(empty)"}</div>
        <div className="akhort-mem-actions">
          {typeof conf === "number" && (
            <span className="akhort-mem-conf" title={`backend confidence ${conf.toFixed(2)}`}>
              {(conf * 100).toFixed(0)}%
            </span>
          )}
          {onPin && (
            <button
              type="button"
              className={"akhort-mem-pin" + (pinned ? " is-on" : "")}
              title={pinned ? "Pinned (bypasses defenses) — click to unpin" : "Pin — trust this memory and bypass filters"}
              aria-label={pinned ? "Unpin" : "Pin"}
              onClick={(e) => handle(e, onPin)}
            >
              {pinned ? "★" : "☆"}
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="akhort-mem-del"
              title="Delete this memory from the backend"
              aria-label="Delete memory"
              onClick={(e) => handle(e, onDelete)}
            >×</button>
          )}
          {ts && <span className="akhort-mem-date">{ts}</span>}
        </div>
      </div>
      {desc && <div className="akhort-mem-desc">{desc}</div>}
    </div>
  );
}

function formatTimestamp(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const day = d.getDate();
  const mon = months[d.getMonth()];
  const hh  = d.getHours().toString().padStart(2, "0");
  const mm  = d.getMinutes().toString().padStart(2, "0");
  return `${day} ${mon} · ${hh}:${mm}`;
}
