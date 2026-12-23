import type {
  BoundaryKind,
  ComponentRole,
  PrDiagram,
} from '@n8n-werk/protocol/host-api/pr-diagram';
import {
  CogIcon,
  DatabaseIcon,
  GlobeIcon,
  ListOrderedIcon,
  type LucideIcon,
  MonitorIcon,
  PlugIcon,
  UserIcon,
  WorkflowIcon,
} from 'lucide-react';

/** Each role's icon and name. */
export const ROLE: Record<ComponentRole, {label: string; icon: LucideIcon}> = {
  user: {label: 'User', icon: UserIcon},
  ui: {label: 'UI', icon: MonitorIcon},
  api: {label: 'API', icon: PlugIcon},
  service: {label: 'Service', icon: CogIcon},
  worker: {label: 'Worker', icon: WorkflowIcon},
  queue: {label: 'Queue', icon: ListOrderedIcon},
  store: {label: 'Store', icon: DatabaseIcon},
  external: {label: 'External', icon: GlobeIcon},
};

/** Each kind of boundary's name. A trust boundary is drawn dashed. */
export const BOUNDARY: Record<BoundaryKind, {label: string; dash?: string}> = {
  app: {label: 'App'},
  process: {label: 'Process'},
  service: {label: 'Service'},
  trust: {label: 'Trust boundary', dash: '6 4'},
};

export type Change = PrDiagram['components'][number]['change'];

/** How each kind of change is drawn, from the app's theme variables so light and dark both work. */
export const CHANGE: Record<
  Change,
  {label: string; ink: string; fill: string; stroke: string; dash?: string}
> = {
  added: {
    label: 'Added',
    ink: 'var(--color-success-ink)',
    fill: 'var(--color-success-soft)',
    stroke: 'var(--color-success-ink)',
  },
  // Amber: the theme's warning token is a muted blue-grey, too close to unchanged; the terminal palette's yellow is
  // tuned for both modes.
  changed: {
    label: 'Changed',
    ink: 'var(--ansi-yellow, var(--color-warning-ink))',
    fill: 'color-mix(in oklch, var(--ansi-yellow, var(--color-warning-ink)) 12%, var(--color-surface))',
    stroke: 'var(--ansi-yellow, var(--color-warning-ink))',
  },
  removed: {
    label: 'Removed',
    ink: 'var(--color-error-ink)',
    fill: 'var(--color-error-soft)',
    stroke: 'var(--color-error-ink)',
    dash: '5 3',
  },
  context: {
    label: 'Unchanged',
    ink: 'var(--color-muted)',
    fill: 'var(--color-surface)',
    stroke: 'var(--color-hairline-strong)',
  },
};
