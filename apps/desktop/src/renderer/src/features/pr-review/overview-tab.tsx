import type {ReactNode} from 'react';

import {Markdown} from '@/components/markdown';
import {Button} from '@/components/ui/button';
import {DiffStat} from '@/features/changes/diff-stat';

import type {PrHead} from './pr-review-logic';
import {Failed, Muted, Working} from './status';

/**
 * The Overview tab, first and shown from the click on: what GitHub says the PR is, its description and how many files
 * it changes. The header above already has its title, author, branches and badges from the list; the description and the
 * files' count come from GitHub a moment later, before the PR's worktree exists. The description is someone else's
 * text, so it renders as GitHub comments do here: Markdown with its raw HTML dropped.
 */
export function OverviewTab({
  head,
  files,
  capped,
  error,
  onRetry,
}: {
  head: PrHead;
  /** The files the PR changes, with their line counts; null until known. */
  files: readonly {additions: number; deletions: number}[] | null;
  /** `files` is GitHub's first hundred: the PR may change more, so the totals aren't known yet. */
  capped: boolean;
  /** Why GitHub's details couldn't be read, when they couldn't and the session doesn't have them either. */
  error: string | null;
  onRetry: () => void;
}) {
  const additions = files?.reduce((n, f) => n + f.additions, 0) ?? 0;
  const deletions = files?.reduce((n, f) => n + f.deletions, 0) ?? 0;
  let description;

  if (head.body !== undefined)
    description = head.body.trim() ? (
      <div className="max-w-[80ch] text-[14px] leading-relaxed text-body">
        <Markdown text={head.body} untrusted />
      </div>
    ) : (
      <Muted>No description provided.</Muted>
    );
  else if (error)
    description = (
      <Failed
        reason={error}
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    );
  else description = <Working>Loading the description…</Working>;

  return (
    <div className="flex flex-col gap-6 pb-12">
      {files && (
        <p className="flex flex-wrap items-center gap-2 text-[13px] text-muted-ink">
          {capped
            ? `${files.length}+ files changed`
            : `${files.length} file${files.length === 1 ? '' : 's'} changed`}
          {!capped && <DiffStat additions={additions} deletions={deletions} />}
        </p>
      )}
      <Block title="Description">{description}</Block>
    </div>
  );
}

function Block({title, children}: {title: string; children: ReactNode}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}
