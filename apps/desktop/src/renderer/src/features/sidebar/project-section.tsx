import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {ArchiveIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {
  ComposeIcon,
  MoreIcon,
  SettingsIcon,
  TrashIcon,
} from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  isModEnabledForWorkspace,
  ModMenuItems,
  useModUiContext,
} from '@/features/mods';
import {archiveThreads} from '@/lib/archive';
import {deletedFiles} from '@/lib/delete-warning';
import {host} from '@/lib/host';
import {type ShortcutId, shortcutHint} from '@/lib/shortcuts';

import {SidebarAction} from './sidebar-parts';

/** A menu item's shortcut, as this platform shows it; nothing where it has none here. */
export function MenuShortcut({id}: {id: ShortcutId}): ReactNode {
  const hint = shortcutHint(id);

  return hint ? (
    <DropdownMenuShortcut className="pl-4">{hint}</DropdownMenuShortcut>
  ) : null;
}

/** The project row's menu: everything you can do with it, including opening the edit page. */
export function ProjectMenu({
  project,
  threadIds,
  onEdit,
  onNewThread,
  extra,
}: {
  project: Workspace;
  /** The project's threads that aren't archived yet; omitted for git projects, whose threads live under their places. */
  threadIds?: string[];
  onEdit: () => void;
  /** Starts a new thread in a plain project; git projects start threads from their branch or worktree rows. */
  onNewThread?: () => void;
  /** Items after New thread: a project without git has the ones its folder row had. */
  extra?: ReactNode;
}) {
  const {snapshot: modUi} = useModUiContext();
  const modMenus = modUi.workspaceMenus.filter(m =>
    isModEnabledForWorkspace(modUi, m.modId, project.id),
  );

  const [source] = project.sources;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarAction
            title="Workspace actions"
            aria-label={`Actions for ${project.name}`}
          />
        }
      >
        <MoreIcon size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="min-w-48">
        {onNewThread && (
          <DropdownMenuItem onClick={onNewThread}>
            <ComposeIcon size={13} />
            New thread
            <MenuShortcut id="new-thread" />
          </DropdownMenuItem>
        )}
        {extra}
        <DropdownMenuItem onClick={onEdit}>
          <SettingsIcon size={13} />
          Workspace settings
          <MenuShortcut id="workspace-settings" />
        </DropdownMenuItem>
        {threadIds && (
          <DropdownMenuItem
            disabled={threadIds.length === 0}
            onClick={() => {
              const n = threadIds.length;
              const what = n === 1 ? 'its thread' : `all ${n} threads`;

              if (
                confirm(
                  `Archive ${what} in "${project.name}"? Running threads are stopped.`,
                )
              ) {
                void archiveThreads(threadIds);
              }
            }}
          >
            <ArchiveIcon size={13} />
            Archive all threads
          </DropdownMenuItem>
        )}
        {modMenus.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <ModMenuItems
              items={modMenus}
              kind="workspace-menu"
              context={{
                workspaceId: project.id,
                projectId: project.id,
                workspacePath:
                  source?.kind === 'folder' ? source.path : undefined,
              }}
              Item={DropdownMenuItem}
            />
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => {
            if (
              confirm(
                `Delete "${project.name}" and all of its threads? ${deletedFiles(project)}`,
              )
            ) {
              void host.deleteWorkspace(project.id);
            }
          }}
        >
          <TrashIcon size={13} />
          Delete workspace
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
