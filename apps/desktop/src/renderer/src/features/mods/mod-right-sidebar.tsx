import type {
  ModGroup,
  ModPermission,
  ModView,
} from '@n8n-werk/protocol/host-api/mods';
import {
  AlertTriangleIcon,
  CheckIcon,
  FolderOpenIcon,
  KeyRoundIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {useRef, useState} from 'react';

import {SettingsSelect} from '@/components/settings-select';
import {StatusDot, type StatusTone} from '@/components/status-dot';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {cn} from '@/lib/utils';

import {ModCodeViewer} from './mod-code-viewer';

const PERMISSION_LABELS: Record<ModPermission, string> = {
  'threads.events': 'Watch thread activity',
  'threads.deliver': 'Send messages into bot threads',
  'threads.draft': 'Open a new thread with a prompt filled in',
  'threads.approvals': 'Answer approval prompts',
  'threads.attachments': 'Save and read thread attachments',
  'bots.read': 'See your bots',
  'bots.events': 'React when bots change',
  'bots.prompt': 'Add instructions to bots',
  'ui.slots': 'Add panels, pages, badges, and commands to n8n Werk',
  'workspace.read': 'Read workspace and thread metadata',
  network: 'Connect to the internet',
};

function statusMeta(
  mod: ModView,
  paused: boolean,
): {label: string; tone: StatusTone} {
  if (mod.status === 'error') return {label: 'Stopped with error', tone: 'bad'};
  if (mod.status === 'needs-review')
    return {label: 'Needs review', tone: 'warn'};
  if (paused && mod.enabled) return {label: 'Paused', tone: 'warn'};
  if (mod.status === 'active') return {label: 'Active', tone: 'good'};

  return {label: 'Off', tone: 'idle'};
}

export function ModRightSidebar({
  mod,
  groups,
  paused,
  onToggle,
  onApprove,
  onChangeGroup,
  onSaveSecrets,
  onOpenFolder,
  onRemove,
  onAskLoop,
  onClose,
}: {
  mod: ModView;
  groups: readonly ModGroup[];
  paused: boolean;
  onToggle: (enabled: boolean) => Promise<void>;
  onApprove: () => Promise<void>;
  onChangeGroup: (groupId: string) => Promise<void>;
  onSaveSecrets: (secrets: Record<string, string>) => Promise<void>;
  onOpenFolder: () => Promise<void>;
  onRemove: () => Promise<void>;
  onAskLoop: (prompt: string) => void;
  onClose: () => void;
}) {
  const [tabState, setTabState] = useState<{
    modId: string;
    tab: 'overview' | 'files';
  }>({modId: mod.id, tab: 'overview'});

  const tab = tabState.modId === mod.id ? tabState.tab : 'overview';
  const setTab = (next: 'overview' | 'files') =>
    setTabState({modId: mod.id, tab: next});

  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [draftState, setDraftState] = useState<{
    modId: string;
    secrets: Record<string, string>;
    saved: boolean;
  }>({modId: mod.id, secrets: {}, saved: false});

  const draftSecrets = draftState.modId === mod.id ? draftState.secrets : {};
  const savedNotice = draftState.modId === mod.id ? draftState.saved : false;

  function setDraftSecret(key: string, value: string) {
    setDraftState(prev => ({
      modId: mod.id,
      secrets: {...(prev.modId === mod.id ? prev.secrets : {}), [key]: value},
      saved: false,
    }));
  }

  const status = statusMeta(mod, paused);
  const hasDraftSecrets = Object.values(draftSecrets).some(
    v => v.trim().length > 0,
  );

  async function saveSecrets() {
    const nonEmpty: Record<string, string> = {};

    for (const [k, v] of Object.entries(draftSecrets)) {
      if (v.trim().length > 0) nonEmpty[k] = v;
    }

    if (Object.keys(nonEmpty).length === 0) return;
    const targetModId = mod.id;
    await onSaveSecrets(nonEmpty);
    setDraftState({modId: targetModId, secrets: {}, saved: true});
    setTimeout(() => {
      setDraftState(prev =>
        prev.modId === targetModId ? {...prev, saved: false} : prev,
      );
    }, 1800);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-hairline-soft px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate type-small font-semibold text-ink">
              {mod.name}
            </h3>
          </div>
          <p className="mt-0.5 line-clamp-2 type-caption text-muted-ink">
            {mod.description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {mod.approved && mod.status !== 'error' && (
            <Switch
              checked={mod.enabled}
              disabled={paused}
              aria-label={`Toggle ${mod.name}`}
              onCheckedChange={(v: boolean) => void onToggle(v)}
            />
          )}
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-(--radius-control) p-1 text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            aria-label="Close inspector"
          >
            <XIcon size={14} />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Mod details"
        className="flex items-center gap-4 border-b border-hairline-soft px-4"
      >
        {(
          [
            ['overview', 'Overview'],
            ['files', `Files (${mod.files.length})`],
          ] as const
        ).map(([id, label], idx, arr) => (
          <button
            key={id}
            ref={el => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            onKeyDown={e => {
              let nextIdx: number | null = null;
              if (e.key === 'ArrowRight') nextIdx = (idx + 1) % arr.length;
              else if (e.key === 'ArrowLeft')
                nextIdx = (idx - 1 + arr.length) % arr.length;
              else if (e.key === 'Home') nextIdx = 0;
              else if (e.key === 'End') nextIdx = arr.length - 1;

              if (nextIdx !== null) {
                e.preventDefault();
                setTab(arr[nextIdx]![0]);
                tabRefs.current[nextIdx]?.focus();
              }
            }}
            className={cn(
              'relative cursor-pointer rounded-(--radius-xs) py-2 type-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
              tab === id
                ? 'text-ink after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-ink'
                : 'text-muted-ink hover:text-ink',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
        {tab === 'files' ? (
          <ModCodeViewer files={mod.files} />
        ) : (
          <div className="flex flex-col gap-4">
            {/* Review banner for workspace mods */}
            {mod.status === 'needs-review' && (
              <div className="rounded-(--radius-control) border border-warning-ink/25 bg-warning-soft p-3">
                <div className="flex items-start gap-2">
                  <ShieldCheckIcon
                    size={14}
                    className="mt-0.5 shrink-0 text-warning-ink"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="type-small font-medium text-ink">
                      Shared in {mod.workspaceName ?? 'this workspace'}
                    </p>
                    <p className="mt-0.5 type-caption text-muted-ink">
                      Off until you review its files and approve it.
                    </p>
                    <div className="mt-2.5 flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => void onApprove()}
                      >
                        Approve &amp; turn on
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setTab('files')}
                      >
                        Inspect files
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Error banner */}
            {mod.status === 'error' && (
              <div className="rounded-(--radius-control) border border-error-ink/25 bg-error-soft p-3">
                <div className="flex items-start gap-2">
                  <AlertTriangleIcon
                    size={14}
                    className="mt-0.5 shrink-0 text-error-ink"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="type-small font-medium text-error-ink">
                      Stopped working
                    </p>
                    {mod.error && (
                      <p className="mt-0.5 break-words type-caption text-ink/80">
                        {mod.error}
                      </p>
                    )}
                    <div className="mt-2.5 flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          onAskLoop(
                            `Fix the "${mod.name}" mod in ${mod.folderPath}. It stopped with this error: ${mod.error ?? 'unexpected error'}.`,
                          )
                        }
                      >
                        <SparklesIcon size={12} />
                        Ask n8n Werk to fix
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void onToggle(true)}
                      >
                        Retry
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Details */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between type-caption">
                <span className="text-muted-ink">Status</span>
                <span className="inline-flex items-center gap-1.5 text-ink">
                  <StatusDot tone={status.tone} />
                  {status.label}
                </span>
              </div>

              <div className="flex items-center justify-between type-caption">
                <span className="text-muted-ink">Scope</span>
                <span className="text-ink">
                  {mod.scope === 'workspace'
                    ? `Workspace (${mod.workspaceName ?? 'shared'})`
                    : 'Personal'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3 type-caption">
                <span className="text-muted-ink">Group</span>
                <SettingsSelect
                  small
                  label={
                    groups.find(g => g.id === mod.groupId)?.name ?? 'General'
                  }
                  value={mod.groupId}
                  options={groups.map(g => ({value: g.id, label: g.name}))}
                  onValueChange={groupId => void onChangeGroup(groupId)}
                />
              </div>
            </div>

            {/* Permissions */}
            {mod.permissions.length > 0 && (
              <div className="border-t border-hairline-soft pt-3.5">
                <p className="mb-2 type-caption font-medium text-muted-ink">
                  What it can access
                </p>
                <ul className="flex flex-col gap-1.5">
                  {mod.permissions.map(perm => (
                    <li
                      key={perm}
                      className="flex items-center gap-2 type-caption text-ink"
                    >
                      <span className="h-1 w-1 shrink-0 rounded-full bg-muted-ink/60" />
                      {PERMISSION_LABELS[perm] ?? perm}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Encrypted secrets */}
            {mod.secrets.length > 0 && (
              <div className="border-t border-hairline-soft pt-3.5">
                <div className="mb-1 flex items-center gap-1.5">
                  <KeyRoundIcon size={12} className="text-muted-ink" />
                  <p className="type-caption font-medium text-muted-ink">
                    Saved keys
                  </p>
                </div>
                <p className="mb-2.5 type-caption text-muted-ink">
                  Stored encrypted on this computer. The agent never sees them.
                </p>
                <div className="flex flex-col gap-2">
                  {mod.secrets.map(secret => (
                    <label
                      key={secret.key}
                      className="flex flex-col gap-1 type-caption"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink">{secret.label}</span>
                        <span className="flex items-center gap-2">
                          <span
                            className={cn(
                              'type-caption',
                              secret.isSet
                                ? 'text-success-ink'
                                : 'text-muted-ink',
                            )}
                          >
                            {secret.isSet
                              ? 'Saved'
                              : secret.required
                                ? 'Required'
                                : 'Not set'}
                          </span>
                          {secret.isSet && (
                            <button
                              type="button"
                              onClick={() =>
                                void onSaveSecrets({[secret.key]: ''})
                              }
                              className="cursor-pointer rounded-(--radius-xs) type-caption text-muted-ink underline-offset-2 hover:text-error-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            >
                              Clear
                            </button>
                          )}
                        </span>
                      </div>
                      <Input
                        type="password"
                        value={draftSecrets[secret.key] ?? ''}
                        onChange={e =>
                          setDraftSecret(secret.key, e.target.value)
                        }
                        placeholder={
                          secret.isSet
                            ? '•••••••• (enter new value to replace)'
                            : (secret.placeholder ??
                              `Enter ${secret.label.toLowerCase()}`)
                        }
                        className="h-8 type-caption"
                      />
                    </label>
                  ))}
                </div>
                <div className="mt-2.5 flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!hasDraftSecrets}
                    onClick={() => void saveSecrets()}
                  >
                    Save keys
                  </Button>
                  {savedNotice && (
                    <span className="inline-flex items-center gap-1 type-caption text-success-ink">
                      <CheckIcon size={11} />
                      Saved
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer actions */}
      <div className="flex items-center justify-between gap-2 border-t border-hairline-soft px-4 py-2.5">
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            onAskLoop(
              `Inspect my "${mod.name}" mod in ${mod.folderPath}, summarize what it currently does, and ask me what I'd like to change.`,
            )
          }
        >
          <SparklesIcon size={12} />
          Ask n8n Werk to edit
        </Button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void onOpenFolder()}
            className="cursor-pointer rounded-(--radius-control) p-1.5 text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            title="Open mod folder"
            aria-label="Open mod folder"
          >
            <FolderOpenIcon size={14} />
          </button>
          <button
            type="button"
            onClick={() => setConfirmRemoveOpen(true)}
            className="cursor-pointer rounded-(--radius-control) p-1.5 text-muted-ink transition-colors hover:bg-error-soft hover:text-error-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            title="Remove mod"
            aria-label="Remove mod"
          >
            <Trash2Icon size={14} />
          </button>
        </div>
      </div>

      <Dialog open={confirmRemoveOpen} onOpenChange={setConfirmRemoveOpen}>
        <DialogContent className="sm:max-w-[420px] gap-4">
          <DialogHeader>
            <DialogTitle>Remove &ldquo;{mod.name}&rdquo;?</DialogTitle>
            <DialogDescription>
              {mod.scope === 'workspace'
                ? `This permanently deletes the mod folder from ${mod.workspaceName ?? 'this workspace'} (${mod.folderPath}) and removes any saved keys.`
                : `This permanently deletes the mod folder (${mod.folderPath}) and removes any saved keys.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirmRemoveOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="bg-error-soft text-error-ink hover:bg-error-soft/80 hover:text-error-ink"
              onClick={() => {
                setConfirmRemoveOpen(false);
                void onRemove()
                  .then(() => {
                    requestAnimationFrame(() => {
                      const target =
                        document.querySelector<HTMLButtonElement>(
                          '[data-mod-row-id] button',
                        ) ??
                        document.querySelector<HTMLButtonElement>(
                          '[data-mods-new-button]',
                        );

                      target?.focus();
                    });
                  })
                  .catch(() => {
                    // Error notification is handled by useMods().remove.
                  });
              }}
            >
              Remove mod
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
