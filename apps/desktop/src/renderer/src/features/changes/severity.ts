import {P_LEVELS} from '@n8n-werk/protocol/host-api/pr-review';
import type {FindingSeverity} from '@n8n-werk/protocol/host-api/review';

/** How an agent review's finding looks, by how much it matters. */
export const SEVERITY: Record<
  FindingSeverity,
  {label: string; dot: string; pill: string}
> = {
  must: {
    label: 'Must fix',
    dot: 'bg-error-ink',
    pill: 'bg-error-soft text-error-ink',
  },
  should: {
    label: 'Should fix',
    dot: 'bg-warning-ink',
    pill: 'bg-warning-soft text-warning-ink',
  },
  nit: {
    label: 'Nit',
    dot: 'bg-muted-soft',
    pill: 'border border-hairline text-muted-ink',
  },
  good: {
    label: 'Looks good',
    dot: 'bg-success-ink',
    pill: 'bg-success-soft text-success-ink',
  },
  P0: {
    label: P_LEVELS.P0.label,
    dot: 'bg-error-ink',
    pill: 'bg-error-soft text-error-ink',
  },
  P1: {
    label: P_LEVELS.P1.label,
    dot: 'bg-error-ink',
    pill: 'bg-error-soft text-error-ink',
  },
  P2: {
    label: P_LEVELS.P2.label,
    dot: 'bg-warning-ink',
    pill: 'bg-warning-soft text-warning-ink',
  },
  P3: {
    label: P_LEVELS.P3.label,
    dot: 'bg-muted-soft',
    pill: 'border border-hairline text-muted-ink',
  },
};
