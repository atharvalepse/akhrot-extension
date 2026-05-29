// Akhort — "अkhrot" wordmark. Devanagari "अ" + Latin "khrot".
// Renders with Noto Sans Devanagari for the "अ" and Noto Sans for the rest.

import { CSSProperties } from "react";

interface Props {
  size?: number;
  className?: string;
}

export default function Wordmark({ size = 14, className }: Props) {
  const baseStyle: CSSProperties = {
    fontSize: size,
    fontWeight: 600,
    color: "white",
    letterSpacing: "-0.01em",
    lineHeight: 1,
    display: "inline-flex",
    alignItems: "baseline",
    gap: 0
  };
  const dev: CSSProperties = {
    fontFamily: "'Noto Sans Devanagari', 'Noto Sans', sans-serif",
    fontWeight: 600
  };
  const latin: CSSProperties = {
    fontFamily: "'Noto Sans', sans-serif",
    fontWeight: 600
  };
  return (
    <span className={className} style={baseStyle} aria-label="akhrot">
      <span style={dev}>अ</span>
      <span style={latin}>khrot</span>
    </span>
  );
}
