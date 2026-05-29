// Akhort — Pac-Man animation (pure CSS, no JS animation loop).
//
// Prior attempts (rotating SVG wedges, parametric arc paths, conic-gradient
// with a CSS var mutated via setProperty, SVG path d-attr via RAF) all
// failed in production for different reasons. This version is the simplest
// thing that cannot fail: two HTML semicircles rotated around the circle's
// center via CSS keyframes.
//
// Idle mode  → slow breath, dots float in place.
// Saving mode → fast chomp + dots stream from the right into Pac-Man's
//               mouth ON LOOP. The animation keeps going until the parent
//               flips `mode` back to "idle" (i.e. the real ingest completed).
// On saving→idle transition, a brief "Memory saved" toast appears.

import { motion, AnimatePresence } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";

export type PacmanMode = "idle" | "saving";

interface Props {
  mode: PacmanMode;
  /** Number of dots in the stream (visual density). Clamped 3..6. */
  dotsToEat?: number;
}

export default function PacmanAnimation({ mode, dotsToEat = 4 }: Props) {
  const dots = useMemo(() => clamp(dotsToEat, 3, 6), [dotsToEat]);
  const [savedLabel, setSavedLabel] = useState(false);
  // Track the previous mode so we can show the "Memory saved" toast only on
  // the saving→idle transition. Using a ref so the effect dependency stays
  // [mode] and we don't loop on our own state changes.
  const prevModeRef = useRef<PacmanMode>(mode);

  useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = mode;
    if (prev === "saving" && mode === "idle") {
      setSavedLabel(true);
      const t = setTimeout(() => setSavedLabel(false), 1100);
      return () => clearTimeout(t);
    }
    return;
  }, [mode]);

  return (
    <div className="akhort-pac-row">
      <motion.div
        className="akhort-pac"
        animate={{ scale: mode === "saving" ? [1, 1.08, 1] : 1 }}
        transition={
          mode === "saving"
            ? { duration: 0.34, repeat: Infinity, ease: "easeInOut" }
            : { type: "spring", stiffness: 320, damping: 14 }
        }
      >
        <div className={`akhort-pac-body akhort-pac-mode-${mode}`} aria-hidden>
          <div className="akhort-pac-half akhort-pac-top" />
          <div className="akhort-pac-half akhort-pac-bottom" />
        </div>
      </motion.div>

      <div className="akhort-dots-track">
        {Array.from({ length: dots }).map((_, i) => (
          <Dot key={`${mode}-${i}`} index={i} mode={mode} total={dots} />
        ))}
      </div>

      <AnimatePresence>
        {savedLabel && (
          <motion.div
            className="akhort-saved-label"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.18 }}
          >
            Memory saved
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Dot({ index, mode, total }: { index: number; mode: PacmanMode; total: number }) {
  // Idle — dots float gently in their resting positions.
  if (mode !== "saving") {
    const restingX = 60 + index * 32;
    const restingY = index % 2 === 0 ? -2 : 4;
    return (
      <motion.div
        className="akhort-dot"
        initial={{ x: restingX, y: restingY }}
        animate={{ y: [restingY - 2, restingY + 2, restingY - 2] }}
        transition={{
          duration: 2,
          ease: "easeInOut",
          repeat: Infinity,
          delay: index * 0.18
        }}
      />
    );
  }

  // Saving — each dot continuously flows from the right edge toward Pac-Man's
  // mouth, fades as it arrives, then restarts from the right. Staggered so
  // there's always a dot mid-flight. Repeats forever; the parent stops the
  // animation by flipping `mode` back to "idle".
  const startX = 156;       // right end of the track
  const endX = 8;           // Pac-Man's mouth
  const cycleMs = 1300;     // one dot every 1.3s
  const perDotDelay = cycleMs / total / 1000; // s
  return (
    <motion.div
      className="akhort-dot"
      initial={{ x: startX, y: 0, opacity: 1, scale: 1 }}
      animate={{ x: endX, opacity: [1, 1, 0], scale: [1, 1, 0.3] }}
      transition={{
        x:       { duration: cycleMs / 1000, ease: "easeIn", repeat: Infinity, delay: index * perDotDelay },
        opacity: { duration: cycleMs / 1000, times: [0, 0.78, 1], repeat: Infinity, delay: index * perDotDelay },
        scale:   { duration: cycleMs / 1000, times: [0, 0.78, 1], repeat: Infinity, delay: index * perDotDelay }
      }}
    />
  );
}

function clamp(n: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, n)); }
