import type {
  BranchPr,
  Project,
  Workspace,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowUpRight,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock3,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  PanelRightOpen,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {PrStateIcon} from '@/features/sidebar/pr-mark';
import {
  PR_REVIEW_WORD,
  PR_STATE_WORD,
  visiblePrReview,
} from '@/features/sidebar/pr-signals';
import {groupPlaces, sidebarThreads} from '@/features/sidebar/project-places';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {needsAttention, projectPrRows} from './project-pr-rows';
import {useWorkspaceGroup} from './state';
import {useProjectPrData} from './use-project-pr-data';

export const SHOW_PROJECT_PRS = 'loop:show-project-prs';

// The event opens the panel, which may not be mounted to hear it yet.
let pending: {key: string; url: string | null} | undefined;

function showPanel(key: string, url: string | null) {
  pending = {key, url};
  window.dispatchEvent(new CustomEvent(SHOW_PROJECT_PRS, {detail: url}));
}

interface Props {
  project: Project;
  workspace: Workspace;
  side?: boolean;
}

export function ProjectPRs({
  project,
  workspace,
  side = false,
}: Props): React.ReactNode {
  const group = useWorkspaceGroup(project);
  const scope = project.id + ':' + group.id;
  const {visibleWorktrees: trees, visibleThreads: threads} = groupPlaces(
    project,
    sidebarThreads(workspace.threads, project.id),
    group,
  );

  const {prs, loading, incomplete} = useProjectPrData(project.id, trees);
  const rows = projectPrRows(trees, prs);

  return (
    <List
      key={scope}
      scope={scope}
      side={side}
      name={group.name}
      rows={rows}
      loading={loading}
      incomplete={incomplete}
      threads={threads}
    />
  );
}

function List({
  scope,
  side,
  name,
  rows,
  loading,
  incomplete,
  threads,
}: {
  scope: string;
  side: boolean;
  name: string;
  rows: ReturnType<typeof projectPrRows<Worktree>>;
  loading: boolean;
  incomplete?: boolean;
  threads: Workspace['threads'];
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [filter, setFilter] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!side) return;

    function open(url: string | null) {
      pending = undefined;
      setFilter(false);
      setExpanded(url);
      setTarget(url);
    }

    if (pending?.key === scope) open(pending.url);
    const onShow = (event: Event) =>
      open((event as CustomEvent<string | null>).detail);

    window.addEventListener(SHOW_PROJECT_PRS, onShow);

    return () => window.removeEventListener(SHOW_PROJECT_PRS, onShow);
  }, [side, scope]);

  useEffect(() => {
    if (!target || !selected.current) return;
    selected.current.focus({preventScroll: true});
    selected.current.scrollIntoView({block: 'nearest'});
    setTarget(null);
  }, [target, rows]);

  const attention = rows.filter(needsAttention);
  const visible = filter ? attention : rows;
  const empty = rows.length
    ? 'No failed checks or requested changes.'
    : 'No open pull requests for this project.';

  return (
    <section
      data-prview={side ? 'panel' : 'overview'}
      className={side ? 'min-h-0 min-w-0 flex-1 overflow-auto px-3 py-3' : ''}
    >
      {side && (
        <div className="mb-3 flex items-center gap-1.5 type-caption text-muted-ink">
          <GitPullRequest size={13} />
          <span className="truncate">{name}</span>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 pb-2">
        <h3 className="flex items-center gap-2 type-small font-medium text-ink">
          Open pull requests{' '}
          <span className="type-caption font-normal text-muted-soft">
            {rows.length}
          </span>
        </h3>
        {!side && (
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-ink"
            onClick={() => showPanel(scope, null)}
          >
            <PanelRightOpen size={14} />
            View in panel
          </Button>
        )}
      </div>
      {side && rows.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-1 type-caption">
          {[false, true].map(only => (
            <button
              key={String(only)}
              aria-pressed={filter === only}
              className={cn(
                'cursor-pointer rounded-md px-2 py-1',
                filter === only
                  ? 'bg-floor-hover text-ink'
                  : 'text-muted-ink hover:text-ink',
              )}
              onClick={() => setFilter(only)}
            >
              {only
                ? 'Needs attention ' + attention.length
                : 'All ' + rows.length}
            </button>
          ))}
        </div>
      )}
      {incomplete && (
        <p className="py-2 type-caption text-muted-ink">
          Could not refresh all pull requests. Results may be out of date.
        </p>
      )}
      {!visible.length && (!incomplete || rows.length > 0) && (
        <output className="block border-t border-hairline-soft py-5 type-small text-muted-ink">
          {loading ? 'Loading pull requests…' : empty}
        </output>
      )}
      {visible.map(({pr, trees}) => {
        const open = side && expanded === pr.url;
        const review = visiblePrReview(pr);
        const thread =
          open &&
          threads.find(t => trees.some(tree => tree.id === t.worktreeId));

        const signals = (
          <span
            className={cn(
              'flex items-center type-caption text-muted-ink',
              side
                ? 'mt-1 flex-wrap gap-2'
                : 'shrink-0 whitespace-nowrap gap-3 pt-0.5',
            )}
          >
            {side && <Checks pr={pr} />}
            <span className={cn(review === 'changes' && 'text-danger')}>
              {review ? PR_REVIEW_WORD[review] : PR_STATE_WORD[pr.state]}
            </span>
            {!side && <Checks pr={pr} />}
          </span>
        );

        return (
          <div key={pr.url} className="border-t border-hairline-soft">
            <button
              ref={open ? selected : undefined}
              data-pr={pr.number}
              aria-expanded={side ? open : undefined}
              className={cn(
                'flex w-full cursor-pointer items-start gap-2 rounded-md px-2 text-left transition-colors hover:bg-floor-hover',
                side ? 'py-3' : 'py-2',
              )}
              onClick={() =>
                side
                  ? setExpanded(open ? null : pr.url)
                  : showPanel(scope, pr.url)
              }
            >
              <PrStateIcon state={pr.state} className="mt-0.5 size-4" />
              <span className="min-w-0 flex-1 type-small font-medium wrap-anywhere text-ink">
                {pr.title}{' '}
                <span className="type-caption font-normal text-muted-soft">
                  #{pr.number}
                </span>
                {side && signals}
              </span>
              {!side && (
                <>
                  {signals}
                  <ChevronRight
                    size={13}
                    className="mt-0.5 shrink-0 text-muted-soft"
                  />
                </>
              )}
            </button>
            {open && (
              <div className="space-y-2 pr-2 pb-3 pl-7 type-small wrap-anywhere text-muted-ink">
                {trees.map(tree => (
                  <div
                    key={tree.id}
                    className="flex flex-wrap items-center gap-1 font-mono type-caption"
                  >
                    <GitBranch size={12} />
                    {tree.repos[0]?.branch || tree.name}
                    {pr.baseRefName && ' → ' + pr.baseRefName}
                  </div>
                ))}
                {pr.body && <p className="whitespace-pre-wrap">{pr.body}</p>}
                {pr.author && <div className="type-caption">@{pr.author}</div>}
                <CheckDetails pr={pr} />
                <div className="flex flex-wrap items-center gap-2">
                  {thread && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void host.openThread(thread.id)}
                    >
                      <MessageSquare size={13} />
                      Open thread
                    </Button>
                  )}
                  <a
                    className="inline-flex items-center gap-1 type-caption hover:underline"
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open PR <ArrowUpRight size={13} />
                  </a>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

function Checks({pr, full = false}: {pr: BranchPr; full?: boolean}) {
  if (!pr.checks) return null;
  const {
    icon: Icon,
    label,
    tone,
  } = {
    success: {
      icon: CircleCheck,
      label: 'Checks passed',
      tone: 'text-success-ink',
    },
    failure: {icon: CircleX, label: 'Checks failed', tone: 'text-danger'},
    pending: {icon: Clock3, label: 'Checks running', tone: 'text-warning-ink'},
  }[pr.checks];

  if (full) return label;

  return (
    <span title={label}>
      <Icon size={13} className={tone} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function CheckDetails({pr}: {pr: BranchPr}) {
  const counts = pr.checkCounts;
  const summary =
    counts &&
    [
      counts.failed && counts.failed + ' failed',
      counts.pending && counts.pending + ' running',
      counts.passed && counts.passed + ' passed',
      counts.skipped && counts.skipped + ' skipped',
    ]
      .filter(Boolean)
      .join(', ');

  if (!summary && !pr.checks && !pr.failedChecks?.length) return null;

  return (
    <div
      className={cn('type-caption', pr.checks === 'failure' && 'text-danger')}
    >
      {summary ? 'Checks: ' + summary : pr.checks && <Checks pr={pr} full />}
      {pr.failedChecks?.map(name => (
        <div key={name}>{name}</div>
      ))}
    </div>
  );
}
