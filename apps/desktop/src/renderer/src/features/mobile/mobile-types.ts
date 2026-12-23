import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import {describeSchedule} from '@n8n-werk/protocol/host-api/schedule';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import type {PanelTab} from '../../app/panel-state';

export type MobileTab = 'inbox' | 'workspaces' | 'bots' | 'more';
export type MobileScreen = 'root' | 'project' | 'content';
export type InboxFilter = 'all' | 'waiting' | 'running' | 'failed' | 'unread';
export type ThreadOrigin = 'cloud' | 'local';
export type ThreadStateKey =
  | 'waiting'
  | 'running'
  | 'failed'
  | 'interrupted'
  | 'unread';

/** Shown on a phone using the desktop app, instead of a way to add a workspace. */
export const ADD_ON_COMPUTER =
  'Add a workspace in n8n Werk on your computer to start a thread.';

export const RECENT_PAGE = 15;

export const STATUS_LABEL: Record<ThreadStateKey, string> = {
  waiting: 'Needs input',
  running: 'Running',
  failed: 'Failed',
  interrupted: 'Interrupted',
  unread: 'Finished',
};

export const PANEL_TAB_LABELS: Record<PanelTab, string> = {
  files: 'Files',
  changes: 'Changes',
  pulls: 'Pull requests',
  issue: 'Issue',
  agents: 'Agents',
  ports: 'Ports',
  scripts: 'Scripts',
  schedules: 'Schedules',
};

export const TAB_TITLES: Record<MobileTab, string> = {
  inbox: 'Inbox',
  workspaces: 'Workspaces',
  bots: 'Bots',
  more: 'More',
};

export function threadStateKey(t: ThreadSummary): ThreadStateKey | null {
  if (t.status === 'waiting') return 'waiting';
  if (t.status === 'running') return 'running';
  if (t.failed) return 'failed';
  if (t.interrupted) return 'interrupted';
  if (t.unread) return 'unread';

  return null;
}

export function formatBotSchedule(bot: Bot): string | null {
  const r = bot.routines?.find(x => x.enabled);
  if (!r) return null;

  return describeSchedule(r.schedule);
}

/** Indexes bot threads by thread ID for O(1) lookups across bot lists. */
export function indexThreadsById(
  threads: ThreadSummary[],
): Map<string, ThreadSummary> {
  const map = new Map<string, ThreadSummary>();
  for (const t of threads) map.set(t.id, t);

  return map;
}

/** Splits threads into attention (waiting/running/failed/interrupted/unread) and recent. */
export function partitionThreads(threads: ThreadSummary[]): {
  attention: ThreadSummary[];
  recent: ThreadSummary[];
} {
  const attention: ThreadSummary[] = [];
  const recent: ThreadSummary[] = [];

  for (const t of threads) {
    if (
      t.status === 'waiting' ||
      t.status === 'running' ||
      t.failed ||
      t.interrupted ||
      t.unread
    ) {
      attention.push(t);
    } else {
      recent.push(t);
    }
  }

  return {attention, recent};
}
