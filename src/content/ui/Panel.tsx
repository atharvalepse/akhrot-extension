// Akhort — root panel. Manages 4 view states + dismissed state + auth gate.

import { AnimatePresence, LayoutGroup } from "framer-motion";
import { useState } from "react";
import { useExtensionState } from "../../shared/state";
import CompactCard from "./CompactCard";
import ExpandedPanel from "./ExpandedPanel";

interface Props {
  adapterName: string;
  hostname: string;
}

const DASHBOARD_URL = "https://akhrots.com/app";

export default function Panel({ hostname }: Props) {
  const { state, actions } = useExtensionState();
  const [expanded, setExpanded] = useState(false);

  if (!state.ready) return null;

  // Dismissed → entire panel hidden. Orchestrator clears the dismissed flag
  // on the next ingest so the card pops back into view when something saves.
  if (state.dismissed && !state.saving) return null;

  const signedIn = !!state.token;

  return (
    <LayoutGroup>
      <div className="akhort-stage">
        <AnimatePresence initial={false}>
          {expanded ? (
            <ExpandedPanel
              key="expanded"
              hostname={hostname}
              pathname={location.pathname}
              signedIn={signedIn}
              memories={state.memories}
              pinnedIds={state.pinnedIds}
              actions={actions}
              onCollapse={() => setExpanded(false)}
              onOpenDashboard={() => actions.openTab(DASHBOARD_URL)}
              onOpenProvider={(url) => actions.openTab(url)}
            />
          ) : (
            <CompactCard
              key="compact"
              saving={state.saving}
              signedIn={signedIn}
              onExpand={() => setExpanded(true)}
              onDismiss={() => actions.dismissCard()}
            />
          )}
        </AnimatePresence>
      </div>
    </LayoutGroup>
  );
}
