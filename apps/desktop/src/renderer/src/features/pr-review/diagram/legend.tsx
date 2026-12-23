import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import {ASYNC_DASH} from './focus';
import {BOUNDARY, CHANGE, type Change} from './palette';

const ORDER: Change[] = ['added', 'changed', 'removed', 'context'];

/**
 * What the colours and dashes mean: the kinds of change the diagram has, async links and the trust boundary when it has
 * them.
 */
export function Legend({diagram}: {diagram: PrDiagram}) {
  const present = new Set<Change>([
    ...diagram.components.map(c => c.change),
    ...diagram.links.flatMap(l => (l.change ? [l.change] : [])),
  ]);

  const trust = diagram.boundaries.some(b => b.kind === 'trust');
  const async = diagram.links.some(l => l.async);

  return (
    <ul
      aria-label="Legend"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--radius-control)] border border-hairline bg-surface/90 px-2.5 py-1.5 text-[11px] text-muted-ink backdrop-blur"
    >
      {ORDER.filter(c => present.has(c)).map(c => (
        <li key={c} className="flex items-center gap-1.5">
          <svg width="12" height="12" aria-hidden="true">
            <rect
              x="1"
              y="1"
              width="10"
              height="10"
              rx="3"
              style={{
                fill: CHANGE[c].fill,
                stroke: CHANGE[c].stroke,
                strokeDasharray: CHANGE[c].dash ? '3 2' : undefined,
              }}
            />
          </svg>
          {CHANGE[c].label}
        </li>
      ))}
      {async && (
        <li className="flex items-center gap-1.5">
          <svg width="18" height="12" aria-hidden="true">
            <line
              x1="1"
              y1="6"
              x2="17"
              y2="6"
              style={{
                stroke: 'var(--color-muted)',
                strokeWidth: 1.5,
                strokeDasharray: ASYNC_DASH,
              }}
            />
          </svg>
          Async
        </li>
      )}
      {trust && (
        <li className="flex items-center gap-1.5">
          <svg width="18" height="12" aria-hidden="true">
            <rect
              x="1"
              y="1"
              width="16"
              height="10"
              rx="3"
              style={{
                fill: 'none',
                stroke: 'var(--color-hairline-strong)',
                strokeDasharray: '3 2',
              }}
            />
          </svg>
          {BOUNDARY.trust.label}
        </li>
      )}
    </ul>
  );
}
