import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {Placement} from '@n8n-werk/protocol/host-api/types';
import {type CSSProperties, type ReactNode, useMemo, useState} from 'react';

import type {useAppState} from '@/app/use-app-state';
import type {useThreadTabs} from '@/app/use-thread-tabs';
import {
  type Artifacts,
  ArtifactView,
  CommandView,
  FileView,
  PickFileView,
  useDirtyPaths,
} from '@/features/artifacts';
import {AgentPanel} from '@/features/browser/agent-panel';
import {BrowserView} from '@/features/browser/browser-view';
import type {ReviewMenuProps} from '@/features/changes/changes-page';
import {ToolView} from '@/features/tabs';
import {cn} from '@/lib/utils';

type ThreadTabsState = ReturnType<typeof useThreadTabs>;
type AnswerFn = ReturnType<typeof useAppState>['answer'];

/** Cap on background mounted FileView tabs so Monaco editors and DOM nodes don't accumulate unboundedly. */
const MAX_MOUNTED_FILE_TABS = 4;

/** The file tabs last in front, newest first: those in front of a pane now, then the ones they replaced. */
function updateRecentFileTabs(
  prev: string[],
  frontIds: readonly string[],
  openIds: ReadonlySet<string>,
): string[] {
  const next = [
    ...frontIds,
    ...prev.filter(id => openIds.has(id) && !frontIds.includes(id)),
  ].slice(0, MAX_MOUNTED_FILE_TABS);

  if (next.length === prev.length && next.every((id, i) => id === prev[i])) {
    return prev;
  }

  return next;
}

/** Where a tab is drawn: in its pane's box, when it's the one in front there. */
export interface TabSlot {
  /** Its pane's box in the thread area; absent while it has no pane to show in. */
  style?: CSSProperties;
  /** In front of its pane, whether or not the thread area is in view. */
  front: boolean;
  /** In front of its pane, with the thread area in view. */
  shown: boolean;
  /** Its pane has the focus too. */
  focused: boolean;
}

export interface ThreadTabDeckProps {
  hasProject: boolean;
  place: {
    projectId: string;
    worktreeId: string | null;
    placement?: Placement;
  } | null;
  tabs: ThreadTabsState;
  artifacts: Artifacts;
  slotOf: (id: string) => TabSlot;
  /** A tab was pressed or took the keyboard: its pane has the focus now. */
  onFocusTab: (id: string) => void;
  /** Where an artifact's versions panel goes, over the app's sidebar; null puts it at the tab's left edge. */
  artifactSidebarHost: HTMLDivElement | null;
  gitAt: Checkout | null;
  gitVersion: number;
  explorerKey: string | null;
  reviewMenu?: ReviewMenuProps;
  filePulse: number;
  askingClose: string | null;
  setAskingClose: (id: string | null) => void;
  hiddenAsk: string | null;
  setHiddenAsk: (id: string | null) => void;
  answer: AnswerFn;
  onOpenArtifactTab: ThreadTabsState['artifactTabs']['open'];
  onToChat: () => void;
  onCloseTabNow: (id: string) => void;
  onRestartToolTab: (id: string) => void;
  onFileCreated: (path: string) => void;
  onShowFolder: (dir: string) => void;
}

/**
 * Mounted deck of non-chat tabs over a thread: terminals (ToolView), artifacts, files, command outputs, and browser
 * tabs. Keeping them mounted preserves scroll, editor, and webview state between tab switches. Each is drawn in its
 * pane's box rather than inside its pane, so it stays mounted when it moves to another pane too.
 */
export function ThreadTabDeck({
  hasProject,
  place,
  tabs,
  artifacts,
  slotOf,
  onFocusTab,
  artifactSidebarHost,
  gitAt,
  gitVersion,
  explorerKey,
  reviewMenu,
  filePulse,
  askingClose,
  setAskingClose,
  hiddenAsk,
  setHiddenAsk,
  answer,
  onOpenArtifactTab,
  onToChat,
  onCloseTabNow,
  onRestartToolTab,
  onFileCreated,
  onShowFolder,
}: ThreadTabDeckProps) {
  const {artifactTabs, fileTabs, commandTabs, browserTabs, toolTabs} = tabs;
  const dirtyPaths = useDirtyPaths(explorerKey);
  const [recentFileTabIds, setRecentFileTabIds] = useState<string[]>([]);

  const openFileTabIds = useMemo(
    () => new Set(fileTabs.tabs.map(t => t.id)),
    [fileTabs.tabs],
  );

  // One per pane that has a file in front, so every pane's file stays mounted.
  const frontFileTabIds = fileTabs.tabs
    .filter(t => slotOf(t.id).front)
    .map(t => t.id);

  const nextRecentFileTabIds = updateRecentFileTabs(
    recentFileTabIds,
    frontFileTabIds,
    openFileTabIds,
  );

  if (nextRecentFileTabIds !== recentFileTabIds) {
    setRecentFileTabIds(nextRecentFileTabIds);
  }

  const recentFileTabSet = useMemo(
    () => new Set(nextRecentFileTabIds),
    [nextRecentFileTabIds],
  );

  // Keep the agent's browser prompt anchored to one visible browser pane while it stays shown, so moving focus to
  // another browser pane doesn't remount the panel and drop an answer being typed.
  const [keptAskBrowserId, setKeptAskBrowserId] = useState<string | null>(null);

  const shownBrowsers = browserTabs.tabs
    .map(t => ({tab: t, at: slotOf(t.id)}))
    .filter(({at}) => at.shown);

  const showingAsk = Boolean(
    tabs.browserAsk &&
    !(tabs.browserAsk.kind === 'done' && tabs.browserAsk.id === hiddenAsk),
  );

  const askBrowserId = !showingAsk
    ? null
    : ((tabs.peekBrowser &&
        shownBrowsers.find(({tab}) => tab.id === tabs.peekBrowser?.id)?.tab
          .id) ??
      (keptAskBrowserId &&
        shownBrowsers.find(({tab}) => tab.id === keptAskBrowserId)?.tab.id) ??
      shownBrowsers.find(({at}) => at.focused)?.tab.id ??
      shownBrowsers[0]?.tab.id ??
      null);

  if (askBrowserId !== keptAskBrowserId) {
    setKeptAskBrowserId(askBrowserId);
  }

  /** A tab's box. Clipped, so its content can never push the window into scrolling. */
  const slot = (id: string, at: TabSlot, children: ReactNode) => (
    <div
      key={id}
      // What its pane shows, for whoever asks where the keyboard is (lib/focus).
      data-pane-content={id}
      style={at.style}
      // Its own stacking context: nothing in a tab draws over the panes' strips and dividers.
      className={cn('absolute isolate overflow-hidden', !at.shown && 'hidden')}
      onPointerDownCapture={() => onFocusTab(id)}
      onFocusCapture={() => onFocusTab(id)}
    >
      {children}
    </div>
  );

  return (
    <>
      {hasProject &&
        place &&
        toolTabs.map(t => {
          const at = slotOf(t.id);

          return slot(
            t.id,
            at,
            <ToolView
              tab={t}
              active={at.shown}
              focused={at.focused}
              onRestart={() => onRestartToolTab(t.id)}
            />,
          );
        })}

      {/* Every open artifact stays mounted, like tool tabs, so its page keeps its state between visits. */}
      {artifactTabs.tabs.map(t => {
        const a = artifacts.byGroup.get(t.group);
        const at = slotOf(t.id);

        return (
          a &&
          slot(
            t.id,
            at,
            <ArtifactView
              artifact={a}
              at={t}
              active={at.shown}
              focused={at.focused}
              sidebarHost={artifactSidebarHost}
              onMove={onOpenArtifactTab}
              onBack={onToChat}
              onClose={() => onCloseTabNow(t.id)}
            />,
          )
        );
      })}
      {fileTabs.tabs.map(t => {
        const at = slotOf(t.id);
        const isDirty = !t.diff && dirtyPaths.has(t.path);
        const shouldMount =
          at.front ||
          askingClose === t.id ||
          isDirty ||
          recentFileTabSet.has(t.id);

        if (!shouldMount) return null;

        return slot(
          t.id,
          at,
          t.pick ? (
            <PickFileView focused={at.focused} onBack={onToChat} />
          ) : (
            <FileView
              tab={t}
              jump={fileTabs.jump?.id === t.id ? fileTabs.jump : null}
              clearJump={fileTabs.clearJump}
              at={gitAt}
              version={gitVersion}
              scope={explorerKey ?? ''}
              active={at.shown}
              focused={at.focused}
              reviewMenu={t.diff ? reviewMenu : undefined}
              pulse={filePulse}
              askClose={askingClose === t.id}
              onBack={onToChat}
              onClose={() => {
                setAskingClose(null);
                onCloseTabNow(t.id);
              }}
              onCancelClose={() => setAskingClose(null)}
              onCreated={onFileCreated}
              onShowFolder={onShowFolder}
            />
          ),
        );
      })}
      {commandTabs.tabs.map(t => {
        const at = slotOf(t.id);

        return slot(
          t.id,
          at,
          <CommandView
            tab={t}
            call={tabs.commandCalls.get(t.callId)}
            active={at.shown}
            focused={at.focused}
            onBack={onToChat}
            onClose={() => onCloseTabNow(t.id)}
          />,
        );
      })}
      {browserTabs.tabs.map(t => {
        const at = slotOf(t.id);

        return slot(
          t.id,
          at,
          <BrowserView
            tab={t}
            active={at.shown}
            focused={at.focused}
            aside={
              t.id === askBrowserId &&
              showingAsk &&
              tabs.browserAsk && (
                <AgentPanel
                  ask={tabs.browserAsk}
                  onAnswer={answer}
                  onOpenChat={onToChat}
                  onDismiss={() =>
                    tabs.browserAsk?.kind === 'done' &&
                    setHiddenAsk(tabs.browserAsk.id)
                  }
                />
              )
            }
            onBack={onToChat}
          />,
        );
      })}
    </>
  );
}
