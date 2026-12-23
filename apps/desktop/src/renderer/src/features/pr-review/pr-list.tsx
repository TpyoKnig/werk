import type {PrReviewSession} from '@n8n-werk/protocol/host-api/pr-review';
import type {
  Project,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';
import {GitPullRequestIcon, RefreshCwIcon} from 'lucide-react';
import {useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {SettingsSelect} from '@/components/settings-select';
import {Input} from '@/components/ui/input';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {UNAVAILABLE_TEXT} from '@/features/changes/unavailable-text';
import {matchesPr, parsePrNumber} from '@/features/sidebar/pr-match';
import {
  SidebarAction,
  SidebarRow,
  SidebarRowMain,
  SidebarSection,
} from '@/features/sidebar/sidebar-parts';
import {cn} from '@/lib/utils';

import {groupPrs} from './pr-review-logic';

/**
 * The left of PR Review: the project, a filter that also takes `#123`, `123` or a PR link, and the project's open PRs
 * in their groups. A PR with a review session open is marked; picking one opens it.
 */
export function PrList({
  projects,
  projectId,
  onProject,
  noRepo,
  prs,
  sessions,
  activeNumber,
  opening,
  onOpen,
  onReload,
}: {
  /** The projects that can be picked. */
  projects: readonly Project[];
  projectId: string | null;
  onProject: (id: string) => void;
  /** The project has no git repository, so it has no PRs to list. */
  noRepo: boolean;
  prs: PullRequestChoice[] | null;
  sessions: PrReviewSession[];
  activeNumber: number | null;
  opening: number | null;
  onOpen: (prNumber: number) => void;
  onReload: () => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim();
  const shown = (prs ?? []).filter(pr => matchesPr(pr, trimmed));
  const asked = parsePrNumber(trimmed);
  // A PR the list doesn't have (older, or past the first fifty) still opens by its number.
  const unlisted =
    asked !== null && !(prs ?? []).some(pr => pr.number === asked)
      ? asked
      : null;

  const withSession = new Set(sessions.map(s => s.pr.number));
  const project = projects.find(p => p.id === projectId);

  const row = (n: number, title: string, meta: string) => (
    <SidebarRow key={n} active={activeNumber === n} className="h-auto">
      <SidebarRowMain
        className="items-start gap-2 py-1.5"
        title={`#${n} ${title}`}
        onClick={() => onOpen(n)}
      >
        <span className="mt-0.5 shrink-0 text-muted-ink">
          {opening === n ? (
            <SpinnerIcon size={14} />
          ) : (
            <GitPullRequestIcon size={14} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 text-muted-soft tabular-nums">#{n}</span>
            <span className="truncate text-ink">{title}</span>
          </span>
          <span className="truncate type-caption text-muted-ink">{meta}</span>
        </span>
        {withSession.has(n) && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  aria-label="Opened for review"
                  className="mt-1.5 size-1.5 shrink-0 rounded-full bg-(--ansi-yellow)"
                />
              }
            />
            <TooltipContent>
              Opened for review: its checkout and results are kept
            </TooltipContent>
          </Tooltip>
        )}
      </SidebarRowMain>
    </SidebarRow>
  );

  return (
    <div className="flex h-full w-[300px] shrink-0 flex-col border-r border-hairline-soft">
      <div className="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-2">
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <SettingsSelect
              small
              align="start"
              aria-label="Project"
              label={project?.name ?? 'Pick a project'}
              value={projectId ?? ''}
              onValueChange={onProject}
              options={projects.map(p => ({value: p.id, label: p.name}))}
            />
          </div>
          <SidebarAction
            aria-label="Reload pull requests"
            title="Reload pull requests"
            disabled={!projectId || noRepo}
            onClick={onReload}
          >
            <RefreshCwIcon size={14} />
          </SidebarAction>
        </div>
        <Input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Filter, or #123 or a PR link"
          aria-label="Filter pull requests"
          className="h-8 text-[13px]"
          onKeyDown={e => {
            if (e.key !== 'Enter') return;
            const only = shown.length === 1 ? (shown[0]?.number ?? null) : null;
            const n = unlisted ?? asked ?? only;
            if (n !== null) onOpen(n);
          }}
        />
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {!projectId ? (
          <Empty
            title="No project"
            detail="Add a project with a GitHub repository to review its pull requests."
            className="px-2 py-3"
          />
        ) : noRepo ? (
          <Empty
            title={UNAVAILABLE_TEXT['no-repo'].title}
            detail={UNAVAILABLE_TEXT['no-repo'].detail}
            className="px-2 py-3"
          />
        ) : prs === null ? (
          <p className="flex items-center gap-2 px-2 py-3 type-small text-muted-ink">
            <SpinnerIcon size={14} />
            Loading pull requests…
          </p>
        ) : (
          <>
            {unlisted !== null &&
              row(unlisted, 'Open this pull request', 'Not in the list')}
            {groupPrs(shown).map(g => (
              <section key={g.group}>
                <SidebarSection>{g.group}</SidebarSection>
                <ul className="flex flex-col gap-px">
                  {g.prs.map(pr => (
                    <li key={pr.number}>
                      {row(
                        pr.number,
                        pr.title,
                        `@${pr.author}${pr.isDraft ? ' · Draft' : ''} · +${pr.additions} −${pr.deletions}`,
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {prs.length === 0 && unlisted === null && <NoPrs />}
            {prs.length > 0 && shown.length === 0 && unlisted === null && (
              <p className="px-2 py-3 type-small text-muted-ink">
                No pull requests match.
              </p>
            )}
          </>
        )}
      </nav>
    </div>
  );
}

/** No open PRs, or no `gh` to ask: the host can't tell which, so both ways out are named. */
function NoPrs() {
  return (
    <div className="flex flex-col gap-3 px-2 py-3">
      <Empty
        title="No open pull requests"
        detail="This repository has none open on GitHub, or the GitHub CLI can't reach it."
      />
      <Empty
        title={UNAVAILABLE_TEXT['no-gh'].title}
        detail={UNAVAILABLE_TEXT['no-gh'].detail}
      />
      <Empty
        title={UNAVAILABLE_TEXT['no-auth'].title}
        detail={UNAVAILABLE_TEXT['no-auth'].detail}
      />
    </div>
  );
}

function Empty({
  title,
  detail,
  className,
}: {
  title: string;
  detail: string;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-0.5', className)}>
      <span className="type-small font-medium text-ink">{title}</span>
      <span className="type-caption text-muted-ink">{detail}</span>
    </div>
  );
}
