import {describeProposal, describeQuestions} from '@n8n-werk/protocol';
import {useContext, useState} from 'react';

import {
  CheckIcon,
  ChevronRightIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {McpLogo} from '@/features/mcp';
import {cn} from '@/lib/utils';

import {ExpandedContext, groupKeys, isOpen, setOpen} from './expanded';
import {
  type ActivityItem,
  activitySummary,
  type LabelPart,
} from './group-items';
import {ToolRow} from './tool-row';
import type {Item} from './transcript-reducer';

const MAX_VISIBLE_PARTS = 3;

function capitalizePart(part: LabelPart): LabelPart {
  if (part.mcp) return part;

  return {
    ...part,
    text: part.text.charAt(0).toUpperCase() + part.text.slice(1),
  };
}

export function ActivityGroup({
  items,
  tail,
}: {
  items: ActivityItem[];
  /** Quiet note appended after the activity parts (e.g. a mid-turn context refresh). */
  tail?: React.ReactNode;
}) {
  const tools = items.filter(
    (i): i is Extract<Item, {kind: 'tool'}> => i.kind === 'tool',
  );

  const running = tools.some(t => t.status === 'running');
  const failed = tools.filter(t => t.status === 'error').length;
  // Keyed by every item, so the group still counts as open after the finished turn's fold regroups it.
  const expanded = useContext(ExpandedContext);
  const keys = groupKeys(items);
  const open = isOpen(expanded, keys);
  // Only mount the tool rows while open so collapsed activity groups add zero inner DOM nodes.
  const [renderBody, setRenderBody] = useState(open);

  const {done, live} = activitySummary(items);
  const shown = done.slice(0, MAX_VISIBLE_PARTS);
  const hidden = done.slice(MAX_VISIBLE_PARTS);
  const hiddenTitle = hidden
    .map(p =>
      p.mcp
        ? `${p.mcp.server} ${mcpSummary(p.mcp.tools, p.mcp.count)}`
        : p.title
          ? `${p.text} (${p.title})`
          : p.text,
    )
    .join(' · ');

  const displayParts: LabelPart[] =
    shown.length > 0
      ? [capitalizePart(shown[0]!), ...shown.slice(1)]
      : live.length > 0
        ? [capitalizePart({text: live[0]!})]
        : [{text: 'Reviewed changes'}];

  const pinnedLive = shown.length > 0 && live.length > 0 ? live[0] : undefined;

  return (
    <details
      className="group/activity"
      open={open}
      onToggle={e => {
        // React also runs this for the tool rows' <details> inside.
        if (e.target !== e.currentTarget) return;
        const next = e.currentTarget.open;
        setOpen(expanded, keys, next);
        setRenderBody(next);
      }}
    >
      <summary
        // Mount before the browser opens <details> so it never opens empty for a frame.
        onClick={e => {
          const details = e.currentTarget
            .parentElement as HTMLDetailsElement | null;

          if (details && !details.open) setRenderBody(true);
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 rounded-(--radius-sm) px-1.5 py-[3px] type-small text-muted-soft transition-[color] duration-(--duration-fast) ease-(--ease-out) hover:text-ink [&::-webkit-details-marker]:hidden"
      >
        <ChevronRightIcon
          size={12}
          className="shrink-0 transition-transform duration-(--duration-fast) ease-(--ease-out) group-open/activity:rotate-90"
        />
        <span className="inline-flex min-w-0 items-center gap-1.5 overflow-hidden">
          {displayParts.map((part, i) => (
            <span
              key={part.mcp ? `mcp:${part.mcp.server}` : part.text}
              className="inline-flex min-w-0 shrink items-center gap-1.5"
            >
              {i > 0 && <Dot />}
              {part.mcp ? (
                <>
                  <McpLogo server={part.mcp.server} />
                  <span className="truncate" title={part.mcp.tools.join(', ')}>
                    <span className="text-muted-ink capitalize">
                      {part.mcp.server}
                    </span>{' '}
                    {mcpSummary(part.mcp.tools, part.mcp.count)}
                  </span>
                </>
              ) : (
                <span className="truncate" title={part.title}>
                  {part.text}
                </span>
              )}
            </span>
          ))}
          {hidden.length > 0 && (
            <span
              className="inline-flex shrink-0 items-center gap-1.5 text-muted-soft/80"
              title={hiddenTitle}
            >
              <Dot />+{hidden.length} more
            </span>
          )}
        </span>
        {pinnedLive && (
          <span
            className="inline-flex min-w-0 shrink items-center gap-1.5 text-muted-ink"
            title={live.length > 1 ? live.join(', ') : pinnedLive}
          >
            <Dot />
            <span className="truncate">{pinnedLive}</span>
          </span>
        )}
        {tail && (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <Dot />
            {tail}
          </span>
        )}
        {running ? (
          <span className="inline-flex shrink-0 items-center type-caption text-muted-soft">
            <SpinnerIcon size={11} />
          </span>
        ) : failed > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-error-ink">
            <Dot />
            {failed} failed
          </span>
        ) : null}
      </summary>
      {(renderBody || open) && (
        <div className="mt-0.5 mb-1 ml-[11px] border-l border-hairline pl-2">
          {items.map(item =>
            item.kind === 'tool' ? (
              <ToolRow key={item.id} item={item} />
            ) : (
              <ResolvedApproval key={item.id} item={item} />
            ),
          )}
        </div>
      )}
    </details>
  );
}

/** The faint separator between parts of a quiet row. */
export function Dot() {
  return (
    <span aria-hidden className="opacity-50">
      ·
    </span>
  );
}

/** "get issue", "get issue ×3", "get diff, get issue", or "3 calls" once there are too many tools to list. */
function mcpSummary(tools: string[], count: number): string {
  if (tools.length === 1)
    return count > 1 ? `${tools[0]} ×${count}` : tools[0]!;
  if (tools.length === 2 && count === 2) return tools.join(', ');

  return `${count} calls`;
}

function ResolvedApproval({item}: {item: Extract<Item, {kind: 'approval'}>}) {
  const {action} = item;
  const verdict =
    item.status === 'approved'
      ? 'Approved'
      : item.expired
        ? 'Skipped'
        : item.cancelled
          ? 'Cancelled'
          : 'Rejected';

  return (
    <div className="type-small">
      <div className="flex items-center gap-2 py-1.5 pr-2.5 pl-1.5 text-muted-ink">
        <span
          className={cn(
            'inline-flex size-5 shrink-0 items-center justify-center rounded-full',
            item.status === 'approved' || item.expired
              ? 'bg-ink/10 text-ink'
              : 'bg-warning-soft text-warning-ink',
          )}
        >
          {item.status === 'approved' ? (
            <CheckIcon size={12} />
          ) : (
            <XIcon size={12} />
          )}
        </span>
        <span className="font-sans text-[12.5px] text-ink">{verdict}</span>
        {action.kind === 'mcp' ? (
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-[12.5px]">
            <McpLogo server={action.server} />
            <span className="truncate">{action.tool}</span>
          </span>
        ) : action.kind === 'app' ? (
          <span className="min-w-0 flex-1 truncate text-[12.5px]">
            {describeProposal(action.proposal)}
          </span>
        ) : action.kind === 'question' ? (
          <span className="min-w-0 flex-1 truncate text-[12.5px]">
            {describeQuestions(action.questions)}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
            {action.kind === 'exec' ? action.command : action.path}
          </span>
        )}
      </div>
    </div>
  );
}
