import type {
  Project,
  ProjectLinearView,
  ThreadSummary,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

export interface LinearView extends Partial<ProjectLinearView> {
  checking: boolean;
  error?: string;
  refresh: () => void;
  reload: () => void;
}

/** Overview and Linear share one subscription, including changes initiated by chat. */
export function useProjectLinear(
  project: Project,
  group: WorkspaceGroup,
  threads: ThreadSummary[],
): LinearView {
  const projectId = project.id,
    groupId = group.id;

  const key = JSON.stringify([
    projectId,
    groupId,
    group.issueIds,
    group.linearProjectIds,
  ]);

  const linked = Boolean(
    group.issueIds.length || group.linearProjectIds.length,
  );

  const local = JSON.stringify([
    group.name,
    group.description,
    project.worktrees.map(w => w.repos.map(r => r.branch)),
    threads
      .filter(t => t.projectId === projectId && t.issue?.id)
      .map(t => t.issue?.id),
  ]);

  const [state, setState] = useState<{
    key: string;
    data?: ProjectLinearView;
    error?: string;
    checking: boolean;
  }>();

  const [attempt, retry] = useState(0);
  const force = useRef(false);
  const seq = useRef(0);
  useEffect(() => {
    if (!linked) return;
    let active = true;

    async function read(mode?: 'cached' | 'refresh') {
      const id = ++seq.current;

      try {
        const data = await host.projectTicketPlan(projectId, groupId, mode);
        if (active && id === seq.current)
          setState({key, data, checking: Boolean(data.refreshing)});
      } catch (err) {
        if (active && id === seq.current)
          setState({key, error: ipcErrorMessage(err), checking: false});
      }
    }

    const off = host.onProjectLinearChanged(change => {
      if (change.projectId === projectId && change.groupId === groupId)
        void read('cached');
    });

    // A reconnection or account change must also refresh a page that stayed open.
    let connectionTimer: ReturnType<typeof setTimeout> | undefined;
    const offMcp = host.onMcpChanged(() => {
      clearTimeout(connectionTimer);
      connectionTimer = setTimeout(() => void read(), 350);
    });

    const timer = setTimeout(() => {
      const mode = force.current ? 'refresh' : undefined;
      force.current = false;
      void read(mode);
    }, 0);

    return () => {
      active = false;
      off();
      offMcp();
      clearTimeout(connectionTimer);
      clearTimeout(timer);
    };
  }, [key, linked, projectId, groupId, local, attempt]);

  const current = state?.key === key && linked ? state : undefined;

  function reload() {
    retry(n => n + 1);
  }

  function refresh() {
    force.current = true;
    setState(prev => ({...prev, key, checking: true}));
    reload();
  }

  return {
    ...current?.data,
    checking: linked && (current?.checking ?? true),
    error: current?.error,
    refresh,
    reload,
  };
}
