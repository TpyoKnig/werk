import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useState} from 'react';

import {useFeatureFlag} from '@/features/feature-flags';
import {type Place, returnToProject} from '@/lib/places';
import {getRailBots} from '@/lib/rail-bots';

const SECTION_KEY = 'rokura.sidebarSection';
const BOTS_COLUMN_KEY = 'rokura.sidebarBots';
const LAST_PAGE_KEY = 'rokura.lastProjectsPage';

/** The page last open outside Bots: a thread, or a place's new thread page (a draft). */
export type ProjectsPage = {threadId: string} | {draft: Place};

function loadLastPage(): ProjectsPage | null {
  try {
    const raw = localStorage.getItem(LAST_PAGE_KEY);
    const page: unknown = raw ? JSON.parse(raw) : null;
    if (typeof page !== 'object' || page === null) return null;
    if ('threadId' in page && typeof page.threadId === 'string')
      return {threadId: page.threadId};
    if ('draft' in page && typeof page.draft === 'object' && page.draft)
      return {draft: page.draft as Place};

    return null;
  } catch {
    return null;
  }
}

function saveLastPage(page: ProjectsPage): void {
  try {
    localStorage.setItem(LAST_PAGE_KEY, JSON.stringify(page));
  } catch {
    // Without storage Projects opens on the latest thread after a reload.
  }
}

/** The last page open outside Bots (a thread or a draft), which Projects goes back to when left for Bots. */
function useLastProjectsPage(
  threadId: string | null,
  draft: Place | null,
): ProjectsPage | null {
  const [stored, setStored] = useState(loadLastPage);
  const projectId = draft?.projectId ?? null;
  const worktreeId = draft?.worktreeId ?? null;
  const placement = draft?.placement;

  const current: ProjectsPage | null = threadId
    ? {threadId}
    : projectId
      ? {draft: {projectId, worktreeId, placement}}
      : null;

  if (current && JSON.stringify(current) !== JSON.stringify(stored)) {
    setStored(current);
  }

  useEffect(() => {
    if (threadId) saveLastPage({threadId});
    else if (projectId)
      saveLastPage({draft: {projectId, worktreeId, placement}});
  }, [threadId, projectId, worktreeId, placement]);

  return current ?? stored;
}

/** What the project column shows: Home (recent threads everywhere) or one project's threads. */
export type ColumnSection =
  | {kind: 'home'}
  | {kind: 'project'; projectId: string};

function loadHome(): boolean {
  try {
    return localStorage.getItem(SECTION_KEY) === 'home';
  } catch {
    return false;
  }
}

function loadBotsColumn(): boolean {
  if (!getRailBots()) return false;

  try {
    return localStorage.getItem(BOTS_COLUMN_KEY) === '1';
  } catch {
    return false;
  }
}

function saveBotsColumn(on: boolean): void {
  try {
    if (on) localStorage.setItem(BOTS_COLUMN_KEY, '1');
    else localStorage.removeItem(BOTS_COLUMN_KEY);
  } catch {
    // Without storage the column opens on the project after a reload.
  }
}

/**
 * The rail's selection, which the project column follows. A project is picked on the rail, or by opening one of its
 * threads anywhere else (the palette, a notification, Bots): the column follows the open project, so it always
 * lists the thread in view. Home stays put until a project is picked on the rail, even as its threads are opened from
 * it. Which of the two was last shown survives a reload.
 *
 * `bots` is set while the column belongs to Bots: set from the rail or a bot's page, and whenever a bot's conversation
 * opens; picking Home or a project on the rail, or opening another thread, gives the column back. A bot's conversation
 * is any thread in one of `botProjectIds`.
 */
export function useSidebarSection(
  workspace: Workspace | null,
  botProjectIds: ReadonlySet<string> = new Set(),
  /** The new thread page open now, if one is: Projects goes back to it from Bots. */
  draftOpen: Place | null = null,
  /** False until the bots list has loaded, so a reload does not clear a saved Bots column prematurely. */
  botsLoaded = true,
) {
  const [home, setHome] = useState(loadHome);
  const activeProjectId = workspace?.activeProjectId ?? null;
  const [projectId, setProjectId] = useState<string | null>(activeProjectId);
  const [bots, setBotsState] = useState(loadBotsColumn);
  const setBots = useCallback((next: boolean) => {
    setBotsState(next);
    saveBotsColumn(next);
  }, []);

  const activeThreadId = workspace?.activeThreadId ?? null;
  const activeThread = activeThreadId
    ? workspace?.threads.find(t => t.id === activeThreadId)
    : undefined;

  const activeIsBot = Boolean(
    activeThread && botProjectIds.has(activeThread.projectId),
  );

  // Opening any non-bot thread gives the column back from Bots; clicking a bot from a workspace sidebar stays put.
  useEffect(() => {
    if (botsLoaded && activeThreadId && !activeIsBot) setBots(false);
  }, [botsLoaded, activeThreadId, activeIsBot, setBots]);

  const lastPage = useLastProjectsPage(
    activeIsBot ? null : activeThreadId,
    draftOpen && !botProjectIds.has(draftOpen.projectId) ? draftOpen : null,
  );

  // The column follows the open project. A page over the thread (Bots, Settings) clears it for a moment; the column
  // keeps the last one rather than going blank. A bot's place isn't a project the column lists, so it doesn't follow.
  useEffect(() => {
    if (activeProjectId && !botProjectIds.has(activeProjectId))
      setProjectId(activeProjectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId]);

  // A deleted project falls back to the first one left.
  const projects = workspace?.projects;
  const shownId =
    projectId &&
    !botProjectIds.has(projectId) &&
    projects?.some(p => p.id === projectId)
      ? projectId
      : (projects?.find(p => !botProjectIds.has(p.id))?.id ?? null);

  const save = (next: boolean) => {
    setHome(next);

    try {
      localStorage.setItem(SECTION_KEY, next ? 'home' : 'project');
    } catch {
      // Without storage the column opens on the project after a reload.
    }
  };

  const threads = workspace?.threads;
  const projectsOn = useFeatureFlag('projects');

  /** Shows the project and goes back to it as it was left: its last place, at its last thread. */
  const openProject = useCallback(
    (id: string) => {
      save(false);
      setBots(false);
      setProjectId(id);
      if (threads) void returnToProject(threads, id, projectsOn);
    },
    [threads, setBots, projectsOn],
  );

  const openHome = useCallback(() => {
    save(true);
    setBots(false);
  }, [setBots]);

  const openBots = useCallback(() => {
    setBots(true);
  }, [setBots]);

  /** Gives the column back from Bots as it was left: Home or the project it showed. */
  const leaveBots = useCallback(() => {
    setBots(false);
  }, [setBots]);

  // With no project yet, Home is all there is.
  const section: ColumnSection =
    home || !shownId ? {kind: 'home'} : {kind: 'project', projectId: shownId};

  return {
    section,
    bots,
    openHome,
    openProject,
    openBots,
    leaveBots,
    lastPage,
  } as const;
}
