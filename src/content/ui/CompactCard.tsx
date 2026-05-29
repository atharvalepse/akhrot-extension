// Akhort — compact card (UI states 1 + 2 + saving overlay).
// Idle: floating frosted card with wordmark top-left, hamburger top-right,
// breathing Pac-Man + dots below (per Frame 1 / Frame 2 of the design).
// Hover: tilt + a second offset card layer appears behind for "stacked glass".
// Click body: parent transitions to ExpandedPanel via layoutId morph.

import { motion } from "framer-motion";
import { useState, KeyboardEvent } from "react";
import PacmanAnimation from "./PacmanAnimation";
import Wordmark from "./Wordmark";

interface Props {
  saving: boolean;
  signedIn: boolean;
  onExpand: () => void;
  onDismiss: () => void;
}

export default function CompactCard({ saving, signedIn, onExpand, onDismiss }: Props) {
  const [hovering, setHovering] = useState(false);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onExpand(); }
  }

  return (
    <div
      className="akhort-compact-wrap"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {/* Second card layer (only on hover) — taller, behind, offset to create
          the "stacked glass" depth from UI state 2. */}
      <motion.div
        className="akhort-compact-shadow"
        aria-hidden
        initial={false}
        animate={{
          opacity: hovering ? 0.9 : 0,
          x: hovering ? -14 : 0,
          y: hovering ? 18 : 0,
          scale: hovering ? 1 : 0.95
        }}
        transition={{ type: "spring", stiffness: 220, damping: 22 }}
      />

      {/* Outer card is a div with role="button" — NOT a real button, because
          it contains the hamburger button as a child and nested <button> tags
          are invalid HTML (browsers ignore inner clicks). */}
      <motion.div
        layoutId="akhort-shell"
        className="akhort-compact-card"
        role="button"
        tabIndex={0}
        onClick={onExpand}
        onKeyDown={onKey}
        animate={{
          scale: hovering ? 1.04 : 1,
          rotateX: hovering ? -6 : 0,
          rotateY: hovering ? 4 : 0,
          boxShadow: hovering
            ? "0 20px 60px rgba(0, 0, 0, 0.5)"
            : "0 8px 24px rgba(0, 0, 0, 0.35)"
        }}
        transition={{ type: "spring", stiffness: 220, damping: 22 }}
        style={{ perspective: "800px" }}
      >
        {/* Wordmark + hamburger float over the folder shape — each at its
            own absolute position so the tab on top-left and the body's
            top-right step (per Frame 1) can hold them independently. */}
        <div className="akhort-compact-wordmark">
          <Wordmark size={14} />
        </div>
        <div className="akhort-compact-menu-wrap">
          <button
            type="button"
            className="akhort-menu-btn"
            onClick={(e) => { e.stopPropagation(); onDismiss(); }}
            aria-label="Dismiss"
          >
            <span className="akhort-menu-line" />
            <span className="akhort-menu-line" />
            <span className="akhort-menu-line" />
          </button>
        </div>

        <PacmanAnimation mode={saving ? "saving" : "idle"} />

        {!signedIn && <div className="akhort-signin-badge">Click to sign in</div>}
      </motion.div>
    </div>
  );
}
