// Akhort — AI provider dropdown (UI state 4).
// Replaces the memory list inside the same inner card; hides the provider
// matching the current host.

import { AI_PROVIDERS } from "../../shared/types";

interface Props {
  hostname: string;
  pathname?: string;
  onSelect: (url: string) => void;
}

export default function AISwitcher({ hostname, pathname = "/", onSelect }: Props) {
  const visible = AI_PROVIDERS.filter((p) => !p.hostMatches(hostname, pathname));
  return (
    <div className="akhort-ai-list">
      {visible.map((p, i) => (
        <button
          key={p.id}
          type="button"
          className={"akhort-ai-row" + (i === 0 ? " akhort-ai-row-first" : "")}
          onClick={() => onSelect(p.url)}
        >
          {p.label}
        </button>
      ))}
      {visible.length === 0 && (
        <div className="akhort-ai-empty">All supported AIs are this site.</div>
      )}
    </div>
  );
}
