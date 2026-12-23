import type {
  ChecksView,
  PrComment,
  PrThread,
} from '@n8n-werk/protocol/host-api/checks';
import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import {CheckIcon, ChevronRightIcon, ExternalLinkIcon} from 'lucide-react';
import {useState} from 'react';

import {oneOf, useStoredState} from '@/app/use-stored-state';
import {useArtifacts} from '@/features/artifacts/context';
import {WithSplitMenu} from '@/features/panes';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {
  matchesThreadFilter,
  THREAD_FILTERS,
  type ThreadFilter,
} from './checks-pure';
import {CommentAvatar, CommentPreview} from './comment-preview';

type ActFn = (fn: (place: Place) => Promise<ChecksView>) => Promise<boolean>;

function shortPath(path: string): {dir: string; file: string} {
  const parts = path.split('/');
  const file = parts.pop() ?? path;
  const dir =
    parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : parts.join('/');

  return {dir, file};
}

/** One review thread: file path, author avatar, compact 3-line comment preview, and a link to GitHub. */
function ThreadCard({thread, act}: {thread: PrThread; act: ActFn}) {
  const {openFile, canSplit} = useArtifacts();
  const first: PrComment | undefined = thread.comments[0];
  const replyCount = Math.max(0, thread.comments.length - 1);
  const path = thread.path;
  const line = thread.line ?? undefined;
  const suffix = line ? `:${line}` : '';
  const parts = path ? shortPath(path) : null;
  const linkUrl = first?.url;

  return (
    <li className="rounded-(--radius-sm) bg-surface px-2.5 py-2 transition-colors hover:bg-floor-hover">
      {/* Header row: file path + actions */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          {path && parts ? (
            openFile ? (
              <WithSplitMenu
                onOpen={() => openFile(path, undefined, line)}
                onSplit={
                  canSplit ? edge => openFile(path, edge, line) : undefined
                }
              >
                <button
                  type="button"
                  onClick={() => openFile(path, undefined, line)}
                  title={path + suffix}
                  className="flex max-w-full cursor-pointer items-baseline gap-1 truncate font-mono text-[11px] hover:underline"
                >
                  <span className="font-medium text-ink">
                    {parts.file + suffix}
                  </span>
                  {parts.dir && (
                    <span className="truncate text-muted-soft">
                      {parts.dir}
                    </span>
                  )}
                </button>
              </WithSplitMenu>
            ) : (
              <span
                title={path + suffix}
                className="flex max-w-full items-baseline gap-1 truncate font-mono text-[11px]"
              >
                <span className="font-medium text-ink">
                  {parts.file + suffix}
                </span>
                {parts.dir && (
                  <span className="truncate text-muted-soft">{parts.dir}</span>
                )}
              </span>
            )
          ) : (
            <span className="font-mono text-[11px] text-muted-soft">
              Review comment
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!thread.resolved ? (
            <button
              type="button"
              onClick={() => void act(p => host.resolvePrThread(p, thread.id))}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
            >
              <CheckIcon size={11} />
              Resolve
            </button>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] text-diff-insert-ink">
              <CheckIcon size={11} />
              Resolved
            </span>
          )}
          {linkUrl && (
            <a
              href={linkUrl}
              target="_blank"
              rel="noreferrer"
              aria-label="Open comment on GitHub"
              title="Open on GitHub"
              className="inline-flex h-5 w-5 items-center justify-center rounded-xs text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
            >
              <ExternalLinkIcon size={11} />
            </a>
          )}
        </div>
      </div>

      {/* Author + compact 3-line body */}
      {first && (
        <a
          href={first.url}
          target="_blank"
          rel="noreferrer"
          className="mt-1.5 block text-left"
        >
          <div className="flex items-center gap-1.5">
            <CommentAvatar
              author={first.author}
              avatarUrl={first.authorAvatarUrl}
              size={18}
            />
            <span className="truncate text-[12px] font-medium text-ink">
              {first.author ?? 'Someone'}
            </span>
            <span className="text-[11px] text-muted-soft">
              {relativeTime(new Date(first.createdAt).getTime())}
            </span>
            {replyCount > 0 && (
              <span className="ml-auto shrink-0 text-[11px] text-muted-soft tabular-nums">
                +{replyCount} {replyCount === 1 ? 'reply' : 'replies'}
              </span>
            )}
          </div>
          <CommentPreview comment={first} className="mt-1 pl-[24px]" />
        </a>
      )}
    </li>
  );
}

/** The pull request's review threads: filtered by resolution, linking out to GitHub to read or reply. */
export function ReviewThreads({
  threads,
  act,
}: {
  threads: PrThread[];
  act: ActFn;
}) {
  const [filter, setFilter] = useStoredState<ThreadFilter>(
    'rokura.checks.commentFilter',
    'unresolved',
    oneOf(THREAD_FILTERS),
  );

  const [open, setOpen] = useState(true);

  if (threads.length === 0) return null;

  const counts = {
    unresolved: threads.filter(t => !t.resolved).length,
    resolved: threads.filter(t => t.resolved).length,
    all: threads.length,
  };

  const visible = threads.filter(t => matchesThreadFilter(filter, t));

  const tabs: {id: ThreadFilter; label: string; count: number}[] = [
    {id: 'unresolved', label: 'Open', count: counts.unresolved},
    {id: 'resolved', label: 'Resolved', count: counts.resolved},
    {id: 'all', label: 'All', count: counts.all},
  ];

  return (
    <div className="flex flex-col gap-2 px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-muted-soft hover:text-ink"
        >
          <ChevronRightIcon
            size={12}
            className={cn('shrink-0 transition-transform', open && 'rotate-90')}
          />
          Review threads
        </button>
        <div className="flex items-center gap-1">
          {tabs.map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setFilter(t.id)}
              className={cn(
                'cursor-pointer rounded-xs px-1.5 py-0.5 text-[11px] transition-colors tabular-nums',
                filter === t.id
                  ? 'bg-selected/15 font-medium text-ink'
                  : 'text-muted-soft hover:bg-floor-hover hover:text-ink',
              )}
            >
              {t.label} {t.count}
            </button>
          ))}
        </div>
      </div>

      {!open ? null : visible.length === 0 ? (
        <p className="py-1 text-[12px] text-muted-soft">
          No {filter === 'all' ? '' : `${filter} `}threads.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {visible.map(t => (
            <ThreadCard key={t.id} thread={t} act={act} />
          ))}
        </ul>
      )}
    </div>
  );
}
