// Akhort — expanded panel (UI states 3 + 4).
// Inner views:
//   • memories  → list of recent memories; tap to inject into the chat input
//   • mcp       → connection status + tool list for the MCP layer
//   • switcher  → AI provider list (Claude/ChatGPT/Gemini/…)
// Header has Memories/MCP tabs; the "Switch to" pill toggles the provider list.
// If the user is signed out, the inner card shows the sign-in form instead.

import { motion, AnimatePresence } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import MemoryCard from "./MemoryCard";
import AISwitcher from "./AISwitcher";
import McpPanel from "./McpPanel";
import SignInForm from "./SignInForm";
import Wordmark from "./Wordmark";
import type { Memory } from "../../shared/types";
import type { ExtensionActions } from "../../shared/state";

interface Props {
  hostname: string;
  pathname?: string;
  signedIn: boolean;
  memories: Memory[];
  pinnedIds: string[];
  actions: ExtensionActions;
  onCollapse: () => void;
  onOpenDashboard: () => void;
  onOpenProvider: (url: string) => void;
}

type InnerView = "memories" | "switcher" | "mcp";

export default function ExpandedPanel({
  hostname,
  pathname,
  signedIn,
  memories,
  pinnedIds,
  actions,
  onCollapse,
  onOpenDashboard,
  onOpenProvider
}: Props) {
  const [innerView, setInnerView] = useState<InnerView>("memories");
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Click outside the panel collapses back to compact card.
  useEffect(() => {
    function handler(e: MouseEvent) {
      if (!panelRef.current) return;
      const path = e.composedPath();
      if (!path.includes(panelRef.current)) onCollapse();
    }
    document.addEventListener("mousedown", handler, true);
    return () => document.removeEventListener("mousedown", handler, true);
  }, [onCollapse]);

  return (
    <motion.div
      ref={panelRef}
      layoutId="akhort-shell"
      className="akhort-expanded"
      transition={{ type: "spring", stiffness: 260, damping: 28 }}
    >
      {/* "Memories" label sits in the tab portion of the folder shape
          (absolute-positioned). "Save now" is inline inside the inner-card
          header below — keeps it clear of the folder's top-right cutout. */}
      <div className="akhort-expanded-header">
        <span>{signedIn ? "Memories" : "Sign in"}</span>
      </div>

      <div className="akhort-inner-card">
        {signedIn && (
          <div className="akhort-inner-header">
            <div className="akhort-tabs">
              <button
                type="button"
                className={"akhort-tab" + (innerView === "memories" ? " is-active" : "")}
                onClick={() => setInnerView("memories")}
              >
                Memories
              </button>
              <button
                type="button"
                className={"akhort-tab" + (innerView === "mcp" ? " is-active" : "")}
                onClick={() => setInnerView("mcp")}
              >
                MCP
              </button>
            </div>
            <div className="akhort-inner-actions">
              <button
                type="button"
                className="akhort-save-now"
                title="Save now — force-ingest the latest visible message pair"
                aria-label="Save now"
                onClick={async () => {
                  type W = Window & { __AKHORT_forceIngest?: () => Promise<{ ok: boolean; error?: string }> };
                  const fn = (window as unknown as W).__AKHORT_forceIngest;
                  if (!fn) return;
                  const res = await fn();
                  if (!res.ok) console.warn("[akhort] forceIngest failed:", res.error);
                }}
              >
                {/* circular-arrow "save" glyph keeps the inner-header from
                    overflowing (tabs + pill already consume most of the row) */}
                <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden>
                  <path d="M2 6a4 4 0 1 1 1.17 2.83" stroke="currentColor" strokeWidth="1.25" fill="none" strokeLinecap="round" />
                  <path d="M2 3v3h3" stroke="currentColor" strokeWidth="1.25" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <button
                type="button"
                className="akhort-switch-pill"
                onClick={() => setInnerView((v) => (v === "switcher" ? "memories" : "switcher"))}
              >
                Switch to <Chevron up={innerView === "switcher"} />
              </button>
            </div>
          </div>
        )}

        <div className="akhort-inner-body">
          {!signedIn ? (
            <SignInForm actions={actions} />
          ) : (
            <AnimatePresence mode="wait" initial={false}>
              {innerView === "memories" ? (
                <motion.div
                  key="memories"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.18 }}
                  className="akhort-mem-list"
                >
                  {memories.length === 0 ? (
                    <div className="akhort-empty">No memories yet — start chatting</div>
                  ) : (
                    memories.slice(0, 12).map((m, i) => {
                      const id = m.metadata?.id ?? "";
                      const pinned = !!id && pinnedIds.includes(id);
                      return (
                        <MemoryCard
                          key={id + i}
                          memory={m}
                          pinned={pinned}
                          onClick={() => actions.injectMemory(m)}
                          onPin={id ? () => actions.togglePin(id) : undefined}
                          onDelete={id ? async () => {
                            const r = await actions.deleteMemory(id);
                            if (!r.ok) console.warn("[akhort] delete failed:", r.error);
                            else await actions.refreshMemories();
                          } : undefined}
                        />
                      );
                    })
                  )}
                </motion.div>
              ) : innerView === "mcp" ? (
                <McpPanel key="mcp" />
              ) : (
                <motion.div
                  key="switcher"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.18 }}
                >
                  <AISwitcher
                    hostname={hostname}
                    pathname={pathname}
                    onSelect={(url) => { onOpenProvider(url); setInnerView("memories"); }}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          )}
        </div>
      </div>

      <div className="akhort-expanded-footer">
        <Wordmark size={14} />
        <button type="button" className="akhort-dashboard-btn" onClick={onOpenDashboard}>
          {signedIn ? "Dashboard" : "Open popup"}
        </button>
      </div>
    </motion.div>
  );
}

function Chevron({ up }: { up: boolean }) {
  return (
    <svg width="8" height="6" viewBox="0 0 8 6" style={{ transform: up ? "rotate(180deg)" : "none", transition: "transform 0.18s" }}>
      <path d="M1 1 L4 4 L7 1" stroke="white" strokeWidth="1" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
