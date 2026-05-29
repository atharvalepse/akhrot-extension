// Akhort — Shadow DOM host for the React panel.
// claude.ai, chatgpt, gemini all use Tailwind + aggressive global styles, so we
// must isolate. `all: initial` on the host blocks inherited styles; the
// stylesheet is inlined into the shadow root.
//
// We also inject an SVG <defs> block containing the folder-tab clipPath
// definitions used by the compact card and expanded panel. clip-path: url(#…)
// references resolve inside the shadow root, so the defs must live there too
// (not in document.body).

export interface ShadowMount {
  host: HTMLElement;
  shadow: ShadowRoot;
  mountPoint: HTMLElement;
}

export const HOST_ID = "akhort-root";

// Folder-tab paths derived from frames/Frame 1.svg + Frame 3.svg, normalized
// so the path coordinates equal the card's pixel size. Both shapes share the
// same tab geometry (0,0)→(83.65,0)→(133.85,31.5)→(215.72,31.5)→(242,57.78);
// only the body height differs.
const COMPACT_W = 242;
const COMPACT_H = 117.5;
const EXPANDED_W = 242;
const EXPANDED_H = 295;

function folderPath(w: number, h: number): string {
  // Tab on top-left, curved step from tab to body, body fills the rest.
  return [
    `M 0 26.277`,
    `C 0 11.764, 11.7644 0, 26.277 0`,
    `L 83.649 0`,
    `C 91.757 0, 99.412 3.7437, 104.39 10.1444`,
    `L 113.11 21.3558`,
    `C 118.088 27.7564, 125.743 31.5, 133.851 31.5`,
    `H 215.723`,
    `C 230.236 31.5, ${w} 43.265, ${w} 57.777`,
    `V ${h - 26.277}`,
    `C ${w} ${h - 11.764}, 230.236 ${h}, 215.723 ${h}`,
    `H 26.277`,
    `C 11.7644 ${h}, 0 ${h - 11.764}, 0 ${h - 26.277}`,
    `V 26.277 Z`
  ].join(" ");
}

const FOLDER_SVG_DEFS = `
<svg width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="akhort-folder-compact" clipPathUnits="userSpaceOnUse">
      <path d="${folderPath(COMPACT_W, COMPACT_H)}" />
    </clipPath>
    <clipPath id="akhort-folder-expanded" clipPathUnits="userSpaceOnUse">
      <path d="${folderPath(EXPANDED_W, EXPANDED_H)}" />
    </clipPath>
  </defs>
</svg>
`;

export function createShadowMount(panelStyles: string): ShadowMount {
  // If a host already exists (HMR or duplicate inject), tear it down first.
  const existing = document.getElementById(HOST_ID);
  if (existing) existing.remove();

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText = [
    "all: initial",
    "position: fixed",
    "bottom: 16px",
    "left: 16px",
    "z-index: 2147483647",
    "pointer-events: none"
  ].join("; ") + ";";

  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: "open" });

  // Inline our panel CSS, plus the fonts and the Shadow-DOM bootstrap rules.
  const styleEl = document.createElement("style");
  styleEl.textContent = `
    /* Google Fonts — Noto Sans + Noto Sans Devanagari. Loaded over the network
       from gstatic; if blocked, system fonts fall back via the @font-face
       declarations below. */
    @import url('https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Noto+Sans+Devanagari:wght@400;500;600;700&display=swap');

    :host { all: initial; }
    *, *::before, *::after {
      box-sizing: border-box;
      pointer-events: auto;
      font-family: 'Noto Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    ${panelStyles}
  `;
  shadow.appendChild(styleEl);

  // SVG clipPath defs (folder-tab shape) — referenced by .akhort-compact-card
  // and .akhort-expanded via clip-path: url(#…). Must live inside the shadow
  // root for the IRIs to resolve.
  const defsWrap = document.createElement("div");
  defsWrap.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;";
  defsWrap.innerHTML = FOLDER_SVG_DEFS;
  shadow.appendChild(defsWrap);

  const mountPoint = document.createElement("div");
  mountPoint.id = "akhort-mount";
  shadow.appendChild(mountPoint);

  return { host, shadow, mountPoint };
}
