import type {
  ProjectActivity,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

export function useActivity(
  projectId: string,
  groupId: string,
  threads: ThreadSummary[],
  open: boolean,
  resumeId?: string,
) {
  const [rows, setRows] = useState<ProjectActivity[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const signature = threads
    .map(t => [t.id, t.status, t.updatedAt].join(':'))
    .join('|');

  useEffect(() => {
    if (!open) return;
    const off = host.onProjectCatchUpChanged(({threadId}) => {
      if (signature.includes(threadId + ':')) setRetry(n => n + 1);
    });

    let active = true;
    const timer = setTimeout(() => {
      void host
        .projectCatchUp(projectId, groupId, resumeId)
        .then(items => {
          if (active) {
            setRows(items);
            setError('');
          }
        })
        .catch(err => {
          if (active) setError(ipcErrorMessage(err));
        });
    }, 100);

    return () => {
      off();
      clearTimeout(timer);
      active = false;
    };
  }, [projectId, groupId, signature, retry, open, resumeId]);

  return {
    byId: new Map(rows.map(r => [r.threadId, r])),
    error,
    reload: () => setRetry(n => n + 1),
  };
}
