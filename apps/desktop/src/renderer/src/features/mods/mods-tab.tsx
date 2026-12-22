import type {ModView} from '@n8n-werk/protocol/host-api/mods';
import {
  AlertCircleIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';

import {
  ItemDetail,
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Label} from '@/components/ui/label';
import {Switch} from '@/components/ui/switch';
import {Textarea} from '@/components/ui/textarea';
import {cn} from '@/lib/utils';

import {modIcon} from './use-mod-ui';
import type {ModsState} from './use-mods';

const STARTER_IDEAS = [
  {
    title: 'Telegram bridge',
    prompt:
      'Send me a Telegram message whenever a task finishes, and let me reply from there.',
  },
  {
    title: 'Long-task chime',
    prompt:
      'Play a gentle notification sound whenever a task takes longer than 30 seconds.',
  },
  {
    title: 'End-of-day Slack digest',
    prompt:
      'Post a short summary of completed threads to my Slack DM at 6 pm each weekday.',
  },
  {
    title: 'Auto-label PRs',
    prompt:
      'When a thread opens a GitHub PR, tag it based on which packages were touched.',
  },
];

/** The row's one line under the name: what the mod does, or what it needs from the user. */
function rowDetail(mod: ModView): string {
  if (mod.status === 'error') return 'Not working';

  if (mod.status === 'needs-review')
    return `Shared in ${mod.workspaceName ?? 'this workspace'}. Review it to turn it on.`;

  return mod.description;
}

export function ModsTab({
  blurb,
  mods,
  onAskLoop,
}: {
  blurb: string;
  mods: ModsState;
  onAskLoop: (prompt: string) => void;
}) {
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [newModOpen, setNewModOpen] = useState(false);
  const [newModPrompt, setNewModPrompt] = useState('');
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupError, setNewGroupError] = useState<string | null>(null);
  const [groupCreatedNotice, setGroupCreatedNotice] = useState<string | null>(
    null,
  );

  const searchRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const view = mods.view;
  const allMods = useMemo(() => view?.mods ?? [], [view]);
  const groups = useMemo(() => view?.groups ?? [], [view]);
  const paused = Boolean(view?.paused);

  const attentionMods = useMemo(
    () =>
      allMods.filter(m => m.status === 'needs-review' || m.status === 'error'),
    [allMods],
  );

  const nonEmptyGroups = useMemo(
    () => groups.filter(g => allMods.some(m => m.groupId === g.id)),
    [groups, allMods],
  );

  const filterTabs = useMemo(() => {
    const tabs: Array<{id: string; label: string; badge?: number}> = [
      {id: 'all', label: 'All'},
    ];

    if (attentionMods.length > 0) {
      tabs.push({
        id: '__attention__',
        label: 'Needs attention',
        badge: attentionMods.length,
      });
    }

    for (const g of nonEmptyGroups) {
      tabs.push({id: g.id, label: g.name});
    }

    return tabs;
  }, [nonEmptyGroups, attentionMods.length]);

  const effectiveTab = useMemo(() => {
    if (groupFilter === 'all') return 'all';

    if (groupFilter === '__attention__' && attentionMods.length > 0) {
      return '__attention__';
    }

    if (nonEmptyGroups.some(g => g.id === groupFilter)) {
      return groupFilter;
    }

    return 'all';
  }, [groupFilter, attentionMods.length, nonEmptyGroups]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    return allMods.filter(m => {
      if (effectiveTab === '__attention__') {
        if (m.status !== 'needs-review' && m.status !== 'error') return false;
      } else if (effectiveTab !== 'all' && m.groupId !== effectiveTab) {
        return false;
      }

      if (!q) return true;

      return (
        m.name.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q)
      );
    });
  }, [allMods, effectiveTab, query]);

  const grouped = useMemo(() => {
    const byGroup = new Map<string, ModView[]>();

    for (const m of filtered) {
      const list = byGroup.get(m.groupId) ?? [];
      list.push(m);
      byGroup.set(m.groupId, list);
    }

    return groups
      .map(g => ({
        group: g,
        items: byGroup.get(g.id) ?? [],
        allInGroup: allMods.filter(m => m.groupId === g.id),
      }))
      .filter(entry => entry.items.length > 0);
  }, [filtered, groups, allMods]);

  const visibleOrder = useMemo(
    () =>
      effectiveTab === '__attention__'
        ? filtered
        : grouped.flatMap(g => g.items),
    [effectiveTab, filtered, grouped],
  );

  // Keyboard shortcuts: "/" focuses search, ArrowUp/ArrowDown steps through mod rows when focused in the list, Esc closes inspector.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const dialogOpen =
        newModOpen ||
        newGroupOpen ||
        Boolean(document.querySelector('[role="dialog"]'));

      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);

      if (e.key === '/' && !typing && !dialogOpen && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        searchRef.current?.focus();

        return;
      }

      if (e.key === 'Escape' && mods.inspectorOpen && !dialogOpen) {
        mods.setInspectorOpen(false);
        e.stopPropagation();

        return;
      }

      if (typing || visibleOrder.length === 0 || dialogOpen) return;

      const inModRow = Boolean(target?.closest('[data-mod-row-id]'));

      if (inModRow && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const focusedId = target
          ?.closest<HTMLElement>('[data-mod-row-id]')
          ?.getAttribute('data-mod-row-id');

        const currentId = focusedId ?? mods.selectedId;
        const idx = visibleOrder.findIndex(m => m.id === currentId);
        const nextIdx =
          e.key === 'ArrowDown'
            ? idx < 0
              ? 0
              : Math.min(visibleOrder.length - 1, idx + 1)
            : idx <= 0
              ? 0
              : idx - 1;

        const next = visibleOrder[nextIdx];

        if (next) {
          mods.selectMod(next.id, true);
          rowButtonRefs.current.get(next.id)?.focus();
        }
      }
    }

    // Capture phase so Escape closes the mod inspector before SettingsPage closes Settings.
    window.addEventListener('keydown', onKeyDown, true);

    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [visibleOrder, mods, newModOpen, newGroupOpen]);

  function startNewMod(prompt: string) {
    const clean = prompt.trim();
    if (!clean) return;
    const dir = view?.userDir ?? '~/.n8n-werk/mods';
    setNewModOpen(false);
    setNewModPrompt('');
    onAskLoop(
      `Create a new n8n Werk mod in ${dir}/<mod-id>/ with a mod.json manifest and host.ts entrypoint, then tell me to refresh Settings → Mods. What I want it to do: ${clean}`,
    );
  }

  async function submitNewGroup() {
    const clean = newGroupName.trim();
    if (!clean) return;

    if (groups.some(g => g.name.toLowerCase() === clean.toLowerCase())) {
      setNewGroupError(`A group named "${clean}" already exists.`);

      return;
    }

    setNewGroupError(null);
    await mods.createGroup(clean);
    setNewGroupName('');
    setNewGroupOpen(false);
    setGroupCreatedNotice(clean);
    setTimeout(() => {
      setGroupCreatedNotice(prev => (prev === clean ? null : prev));
    }, 4500);
  }

  const renderModRow = (mod: ModView) => {
    const selected = mods.inspectorOpen && mods.selectedId === mod.id;
    const dimmed = paused || (!mod.enabled && mod.status !== 'error');
    const RowIcon = modIcon(mod.icon);

    return (
      <ItemRow
        key={mod.id}
        data-mod-row-id={mod.id}
        className={cn(
          '-mx-5 !px-5 first:rounded-t-(--radius-card) last:rounded-b-(--radius-card) max-md:-mx-3.5 max-md:!px-3.5',
          selected ? 'bg-selected hover:!bg-selected' : 'hover:!bg-floor-hover',
        )}
      >
        <ItemMain>
          <button
            ref={el => {
              if (el) rowButtonRefs.current.set(mod.id, el);
              else rowButtonRefs.current.delete(mod.id);
            }}
            type="button"
            onClick={() => mods.selectMod(mod.id, true)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-(--radius-xs) text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            <ItemIcon
              className={cn(
                'border border-hairline-soft bg-surface text-ink',
                dimmed && 'opacity-60',
              )}
            >
              <RowIcon className="size-4" />
            </ItemIcon>
            <ItemText>
              <ItemName className={cn(dimmed && 'text-muted-ink')}>
                {mod.name}
              </ItemName>
              <ItemDetail
                className={cn(mod.status === 'error' && 'text-error-ink')}
              >
                {rowDetail(mod)}
              </ItemDetail>
            </ItemText>
          </button>
          <div className="flex shrink-0 items-center gap-2">
            {mod.status === 'error' && (
              <Button
                size="sm"
                variant="outline"
                aria-label={`Ask n8n Werk to fix ${mod.name}`}
                onClick={() =>
                  onAskLoop(
                    `My n8n Werk mod "${mod.name}" (${mod.id}) stopped working with this error: ${mod.error ?? 'unknown error'}. Please inspect it and fix it.`,
                  )
                }
              >
                <SparklesIcon className="size-3.5" />
                Fix
              </Button>
            )}
            {mod.status === 'needs-review' ? (
              <Button
                size="sm"
                variant="outline"
                aria-label={`Review ${mod.name}`}
                onClick={() => mods.selectMod(mod.id, true)}
              >
                Review
              </Button>
            ) : mod.status === 'error' && !mod.enabled ? null : (
              <Switch
                checked={mod.enabled}
                disabled={paused}
                aria-label={`Toggle ${mod.name}`}
                onCheckedChange={(v: boolean) =>
                  void mods.setEnabled(mod.id, v)
                }
              />
            )}
          </div>
        </ItemMain>
      </ItemRow>
    );
  };

  return (
    <>
      <SettingsHeader title="Mods" description={blurb}>
        <div className="flex items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="More mod actions"
                  className="text-muted-ink hover:text-ink"
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setNewGroupOpen(true)}>
                <FolderPlusIcon className="size-3.5" />
                New group
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void mods.refresh()}>
                <RefreshCwIcon className="size-3.5" />
                Rescan folders
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void mods.openFolder()}>
                <FolderOpenIcon className="size-3.5" />
                Open mods folder
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button size="sm" onClick={() => setNewModOpen(true)}>
            <PlusIcon className="size-3.5" />
            New mod
          </Button>
        </div>
      </SettingsHeader>

      {mods.error && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircleIcon />
          <AlertDescription>{mods.error}</AlertDescription>
        </Alert>
      )}

      {paused && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-(--radius-control) border border-warning-ink/25 bg-warning-soft px-3.5 py-2.5">
          <span className="type-small text-ink">
            All mods are paused. Individual switches are kept as you left them.
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void mods.setPaused(false)}
          >
            Resume
          </Button>
        </div>
      )}

      {groupCreatedNotice && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-(--radius-control) border border-hairline bg-surface-soft px-3.5 py-2"
        >
          <span className="type-small text-ink">
            Group &ldquo;{groupCreatedNotice}&rdquo; created. Assign any mod to
            it from the inspector.
          </span>
          <button
            type="button"
            onClick={() => setGroupCreatedNotice(null)}
            className="cursor-pointer rounded-(--radius-xs) p-0.5 text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            aria-label="Dismiss notice"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}

      {allMods.length > 0 && (
        <div className="mt-2 flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b border-hairline-soft @[700px]/settings:flex-nowrap">
          <div
            role="tablist"
            aria-label="Mod groups"
            className="flex min-w-0 flex-nowrap items-center gap-5 overflow-x-auto"
          >
            {filterTabs.map((tab, idx) => {
              const selected = effectiveTab === tab.id;

              return (
                <button
                  key={tab.id}
                  ref={el => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setGroupFilter(tab.id)}
                  onKeyDown={e => {
                    let nextIdx: number | null = null;
                    if (e.key === 'ArrowRight')
                      nextIdx = (idx + 1) % filterTabs.length;
                    else if (e.key === 'ArrowLeft')
                      nextIdx =
                        (idx - 1 + filterTabs.length) % filterTabs.length;
                    else if (e.key === 'Home') nextIdx = 0;
                    else if (e.key === 'End') nextIdx = filterTabs.length - 1;

                    if (nextIdx !== null) {
                      e.preventDefault();
                      setGroupFilter(filterTabs[nextIdx]!.id);
                      tabRefs.current[nextIdx]?.focus();
                    }
                  }}
                  className={cn(
                    'relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-(--radius-xs) pb-2.5 pt-1 type-small transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
                    selected
                      ? 'font-medium text-ink after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-ink'
                      : 'text-muted-ink hover:text-ink',
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span className="type-caption text-warning-ink tabular-nums">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="relative mb-1.5 w-full max-w-[220px] shrink-0">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-ink" />
            <Input
              ref={searchRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();

                  if (query) {
                    setQuery('');
                  } else {
                    searchRef.current?.blur();
                  }
                }
              }}
              placeholder="Filter mods..."
              aria-label="Filter mods"
              className="h-8 pr-7 pl-8"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-(--radius-xs) p-0.5 text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                aria-label="Clear filter"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {allMods.length === 0 && !mods.loading ? (
        <SettingsSection
          title="Installed"
          hint="Your personal and workspace mods appear here."
          hintTitle={view?.userDir}
        >
          <SettingsCard>
            <div className="flex flex-col items-center py-8 text-center">
              <p className="type-small font-medium text-ink">No mods yet</p>
              <p className="mt-1 max-w-sm type-small text-muted-ink">
                Ask n8n Werk to build a mod — like a Telegram bridge or a custom
                notification — or drop a folder into your mods directory.
              </p>
              <div className="mt-4 flex items-center gap-2">
                <Button
                  size="sm"
                  data-mods-new-button=""
                  onClick={() => setNewModOpen(true)}
                >
                  <PlusIcon className="size-3.5" />
                  Ask n8n Werk to build a mod
                </Button>
              </div>
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : effectiveTab === '__attention__' ? (
        filtered.length === 0 ? (
          <div className="py-10 text-center type-small text-muted-ink">
            No mods match that filter.
          </div>
        ) : (
          <SettingsSection className="border-t-0" title="Needs attention">
            <SettingsCard>{filtered.map(renderModRow)}</SettingsCard>
          </SettingsSection>
        )
      ) : grouped.length === 0 ? (
        <div className="py-10 text-center type-small text-muted-ink">
          No mods match that filter.
        </div>
      ) : (
        grouped.map(({group, items, allInGroup}, index) => {
          const anyEnabled = allInGroup.some(m => m.enabled);
          // One mod has its own switch; the group's is only worth showing for several.
          const canToggle =
            !paused && allInGroup.filter(m => m.approved).length > 1;

          return (
            <SettingsSection
              key={group.id}
              className={index === 0 ? 'border-t-0' : undefined}
              title={group.name}
              hint={
                canToggle && (
                  <button
                    type="button"
                    aria-label={`${anyEnabled ? 'Turn off' : 'Turn on'} all mods in ${group.name}`}
                    onClick={() =>
                      void mods.setGroupEnabled(group.id, !anyEnabled)
                    }
                    className="cursor-pointer rounded-(--radius-xs) text-muted-ink underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  >
                    {anyEnabled ? 'Turn all off' : 'Turn all on'}
                  </button>
                )
              }
            >
              <SettingsCard>{items.map(renderModRow)}</SettingsCard>
            </SettingsSection>
          );
        })
      )}

      {allMods.length > 0 && (
        <SettingsSection title="Safety">
          <SettingsCard>
            <SettingsRow
              title="Pause all mods"
              description="Your individual switches stay as they are."
            >
              <Switch
                checked={paused}
                onCheckedChange={(v: boolean) => void mods.setPaused(v)}
                aria-label="Pause all mods"
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      )}

      <Dialog
        open={newModOpen}
        onOpenChange={open => {
          setNewModOpen(open);
          if (!open) setNewModPrompt('');
        }}
      >
        <DialogContent className="sm:max-w-[500px] gap-4">
          <DialogHeader>
            <DialogTitle>Ask n8n Werk to build a mod</DialogTitle>
            <DialogDescription>
              Describe what you want n8n Werk to automate or connect. n8n Werk
              will create the mod folder for you.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label
                htmlFor="new-mod-prompt"
                className="type-caption text-muted-ink"
              >
                What should this mod do?
              </Label>
              <Textarea
                id="new-mod-prompt"
                autoFocus
                rows={3}
                value={newModPrompt}
                onChange={e => setNewModPrompt(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    startNewMod(newModPrompt);
                  }
                }}
                placeholder="e.g. Send me a Telegram message whenever a task finishes, and let me reply from there"
                className="resize-none rounded-(--radius-control) bg-surface type-small"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {STARTER_IDEAS.map(idea => (
                <button
                  key={idea.title}
                  type="button"
                  onClick={() => setNewModPrompt(idea.prompt)}
                  className="cursor-pointer rounded-full border border-hairline-soft bg-surface-soft px-2.5 py-0.5 type-caption text-muted-ink transition-colors hover:border-hairline hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                >
                  {idea.title}
                </button>
              ))}
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setNewModPrompt('');
                setNewModOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!newModPrompt.trim()}
              onClick={() => startNewMod(newModPrompt)}
            >
              <SparklesIcon className="size-3.5" />
              Build with n8n Werk
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={newGroupOpen}
        onOpenChange={open => {
          setNewGroupOpen(open);

          if (!open) {
            setNewGroupName('');
            setNewGroupError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-[420px] gap-4">
          <DialogHeader>
            <DialogTitle>New mod group</DialogTitle>
            <DialogDescription>
              Group related mods together so you can find and toggle them at
              once.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor="new-group-name"
              className="type-caption text-muted-ink"
            >
              Group name
            </Label>
            <Input
              id="new-group-name"
              autoFocus
              value={newGroupName}
              onChange={e => {
                setNewGroupName(e.target.value);
                if (newGroupError) setNewGroupError(null);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') void submitNewGroup();
              }}
              placeholder="e.g. Git & PRs"
            />
            {newGroupError && (
              <p className="type-caption text-error-ink">{newGroupError}</p>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setNewGroupName('');
                setNewGroupError(null);
                setNewGroupOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!newGroupName.trim()}
              onClick={() => void submitNewGroup()}
            >
              Create group
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
