import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';
import {FileCodeIcon, XIcon} from 'lucide-react';

import {Button} from '@/components/ui/button';

import {CHANGE, ROLE} from './palette';

type Component = PrDiagram['components'][number];
type Source = Component['sources'][number];

/** `path`, `path:line` or `path:line-endLine`. */
function sourceText(s: Source): string {
  if (s.line === undefined) return s.path;
  if (s.endLine === undefined || s.endLine === s.line)
    return `${s.path}:${s.line}`;

  return `${s.path}:${s.line}-${s.endLine}`;
}

/**
 * A component's details: role, label, sublabel, change, note and its sources. A source that is one of the PR's changed
 * files has a way to its card in Code review. Shown as a preview while the component is hovered, and pinned once it's
 * clicked. Everything here came from the model, which read untrusted PR content, so it is shown as plain text only.
 */
export function NodePanel({
  component,
  boundary,
  pinned = true,
  prFiles,
  onClose,
  onShowFile,
}: {
  component: Component;
  /** The label of the component's boundary, if it has one. */
  boundary?: string;
  /** Pinned by a click, so it stays; otherwise a preview that goes with the pointer. */
  pinned?: boolean;
  /** The PR's changed files: only these get Show in Code review. */
  prFiles: ReadonlySet<string>;
  onClose: () => void;
  onShowFile: (path: string) => void;
}) {
  const change = CHANGE[component.change];
  const role = ROLE[component.role];
  const Icon = role.icon;

  return (
    <aside
      aria-label={`Details: ${component.label}`}
      className="flex max-h-full w-72 flex-col overflow-hidden rounded-[var(--radius-control)] border border-hairline bg-surface shadow-md"
    >
      <header className="flex items-start gap-2 border-b border-hairline-soft px-3 py-2.5">
        <Icon
          size={14}
          aria-hidden="true"
          className="mt-0.5 shrink-0"
          style={{color: change.ink}}
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] leading-[18px] font-medium break-words text-ink">
            {component.label}
          </h3>
          {component.sublabel && (
            <p className="text-[12px] leading-4 break-words text-muted-ink">
              {component.sublabel}
            </p>
          )}
          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-ink">
            <span
              className="rounded-full px-1.5 leading-[18px] font-medium"
              style={{color: change.ink, background: change.fill}}
            >
              {change.label}
            </span>
            <span>{role.label}</span>
            {boundary && <span>· {boundary}</span>}
          </p>
          {!pinned && (
            <p className="mt-1 text-[11px] text-muted-soft">
              Click to keep it open
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Close details"
          title="Close (Esc)"
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 overflow-y-auto px-3 py-2.5">
        {component.note ? (
          <p className="text-[12px] leading-[18px] whitespace-pre-wrap text-body">
            {component.note}
          </p>
        ) : (
          <p className="text-[12px] text-muted-ink">No note.</p>
        )}
        {component.sources.length > 0 && (
          <ul className="mt-3 flex flex-col gap-1.5" aria-label="Sources">
            {component.sources.map((s, i) => (
              <li
                key={`${i}:${s.path}`}
                className="rounded-[var(--radius-control)] border border-hairline-soft px-2 py-1.5"
              >
                <p className="flex items-start gap-1.5 font-mono text-[11px] leading-4 break-all text-body-strong">
                  <FileCodeIcon
                    size={12}
                    aria-hidden="true"
                    className="mt-0.5 shrink-0 text-muted-ink"
                  />
                  {sourceText(s)}
                </p>
                {prFiles.has(s.path) && (
                  <Button
                    variant="link"
                    size="xs"
                    className="mt-0.5 h-5 px-0"
                    onClick={() => onShowFile(s.path)}
                  >
                    Show in Code review
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
