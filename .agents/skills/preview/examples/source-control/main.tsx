import './mock';
import '@/styles/index.css';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';

import {TooltipProvider} from '@/components/ui/tooltip';
import {SourceControl} from '@/features/changes/source-control';
import {setAccessibility} from '@/lib/accessibility';
import {applyTheme} from '@/lib/theme';

applyTheme();
// Off by default; without it "before" and "after" look the same.
setAccessibility({showLineCounts: true});
const noop = async () => true;
const git: any = {
  state: {
    uncommitted: 8,
    uncommittedPaths: [],
    unpushed: 3,
    canPush: true,
    hasRemote: true,
  },
  loading: false,
  busy: null,
  error: null,
  clearError() {},
  warnShared: false,
  commit: noop,
  sharedChanges: async () => [],
  stageForAgent: async () => null,
  push: async () => {},
  pull: noop,
  discard: async () => [],
  stage: noop,
  unstage: noop,
  commitStaged: noop,
  refresh: noop,
  version: 0,
  indexVersion: 0,
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
      <div className="h-full w-full bg-background" style={{width: 340}}>
        <SourceControl
          at="t1"
          cloud={false}
          changes={[]}
          diffs={new Map()}
          statuses={new Map()}
          comments={[]}
          viewed={new Set()}
          git={git}
          worktrees={[]}
          onOpenFile={() => {}}
          onViewAll={() => {}}
        />
      </div>
    </TooltipProvider>
  </StrictMode>,
);
