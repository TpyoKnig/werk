import type {TodoItem} from '@n8n-werk/protocol/host-api/todos';
import type {LinearIssue} from '@n8n-werk/protocol/host-api/types';

import {host} from '@/lib/host';

export function startPlainTask(
  projectId: string,
  groupId: string,
  task: TodoItem | LinearIssue,
): Promise<string> {
  return host.startProjectTask(
    projectId,
    groupId,
    'source' in task ? task.id : {issueId: task.id},
    null,
    task.title,
  );
}
