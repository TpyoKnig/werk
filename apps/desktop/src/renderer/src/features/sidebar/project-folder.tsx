import type {Project, WorkspaceGroup} from '@n8n-werk/protocol/host-api/types';
import {
  ChevronDownIcon,
  CornerDownLeftIcon,
  CopyIcon,
  FolderPlusIcon,
  GitBranchPlusIcon,
  InfoIcon,
  MessageSquarePlusIcon,
  PlusIcon,
  Trash2Icon,
  WorkflowIcon,
} from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useContext,
  useRef,
  useState,
} from 'react';

import {MoreIcon} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {DeleteProject} from '@/features/workspace-groups/delete-project';
import {NewConversation} from '@/features/workspace-groups/new-conversation';
import {
  defaultGroup,
  openGroupPage,
  selectGroup,
} from '@/features/workspace-groups/state';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {requestNewWorktree} from './new-worktree-request';
import {ProjectDropTarget} from './project-drag';
import {ProjectDropZone} from './project-drop-zone';
import type {groupPlaces} from './project-places';
import {SidebarAction} from './sidebar-parts';

import './project-tree.css';

export type FolderSection = {group: WorkspaceGroup} & ReturnType<
  typeof groupPlaces
>;

export interface FolderState {
  folds: ReadonlySet<string>;
  setFolded: (key: string, folded: boolean) => void;
  reveal: (id: string) => void;
  newProject: () => void;
}

export function ProjectFolders({
  project,
  sections,
  folders,
  orchestratorGroupId,
  onOpenThread,
  worktrees = false,
  canWorktree = false,
  creating = [],
  onNewThread,
  children,
}: {
  project: Project;
  sections: FolderSection[];
  folders: FolderState;
  orchestratorGroupId?: string | null;
  onOpenThread?: () => void;
  /** A Git workspace: its projects hold worktrees, so + offers one beside a thread. */
  worktrees?: boolean;
  canWorktree?: boolean;
  creating?: readonly {groupId?: string}[];
  onNewThread?: (group: WorkspaceGroup) => void;
  children: (section: FolderSection) => ReactNode;
}): ReactNode {
  return (
    <ProjectDropZone
      threadGroups={sections.map(s =>
        s.group.id === 'default'
          ? {...s.group, name: defaultGroup.name}
          : s.group,
      )}
      project={project}
      onReveal={folders.reveal}
    >
      {sections.map(section => {
        const id = section.group.id;
        const key = 'group:' + id;
        const open = !folders.folds.has(key);

        return (
          <ProjectFolder
            key={id}
            project={project}
            section={section}
            orchestrating={orchestratorGroupId === id}
            onOpenThread={onOpenThread}
            open={open}
            onNewProject={folders.newProject}
            onToggle={() => folders.setFolded(key, open)}
            onReveal={() => folders.reveal(id)}
            onNewThread={onNewThread}
            worktrees={worktrees}
            canCreate={canWorktree}
            creating={creating.some(c => c.groupId === id)}
          >
            {open && children(section)}
          </ProjectFolder>
        );
      })}
    </ProjectDropZone>
  );
}

function ProjectFolder({
  onNewProject,
  onNewThread,
  project,
  section,
  orchestrating,
  onOpenThread,
  open,
  onToggle,
  onReveal,
  worktrees,
  canCreate,
  creating,
  children,
}: {
  project: Project;
  onNewThread?: (group: WorkspaceGroup) => void;
  section: FolderSection;
  onNewProject: () => void;
  orchestrating: boolean;
  onOpenThread?: () => void;
  open: boolean;
  onToggle: () => void;
  onReveal: () => void;
  worktrees: boolean;
  canCreate: boolean;
  creating: boolean;
  children: ReactNode;
}): ReactNode {
  const [deleting, setDeleting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const skipMenuFocus = useRef(false);

  const menuFinalFocus = () => {
    if (!skipMenuFocus.current) return true;
    skipMenuFocus.current = false;

    return false;
  };

  const {group, visibleWorktrees, visibleThreads} = section;
  const count = worktrees ? visibleWorktrees.length : visibleThreads.length;

  const openOrchestrator = () => {
    onOpenThread?.();
    void host.openProjectOrchestrator(project.id, group.id).catch(err => {
      showNotice({
        tone: 'error',
        title: "Couldn't open the orchestrator",
        lines: [ipcErrorMessage(err)],
      });
    });
  };

  const details = () => {
    onReveal();
    selectGroup(project.id, group.id);
    openGroupPage(project.id);
  };

  const newThread =
    onNewThread &&
    (() => {
      onReveal();
      onNewThread(group);
    });

  const newWorktree = () => {
    onReveal();
    requestNewWorktree(project.id, group);
  };

  const targeted = useContext(ProjectDropTarget) === group.id;
  const headerClass =
    'group/head flex h-7 items-center gap-0.5 rounded-(--radius-sm) pr-1 transition-colors duration-(--duration-fast) hover:bg-floor-hover has-data-popup-open:bg-floor-hover';

  const chevron = (
    <ChevronDownIcon
      className={cn(
        'shrink-0 transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
        !open && '-rotate-90',
      )}
      size={13}
    />
  );

  const unassigned = group.id === 'default';
  const name = unassigned ? defaultGroup.name : group.name;
  const label = (
    <>
      <span className="truncate">{name}</span>
      {!open && visibleThreads.some(t => t.unread) && (
        <span
          aria-label="Unread threads"
          className="size-1.5 shrink-0 rounded-full bg-unread"
        />
      )}
    </>
  );

  const newItems = (
    <>
      {newThread && (
        <DropdownMenuItem onClick={newThread}>
          <MessageSquarePlusIcon size={13} />
          New thread
        </DropdownMenuItem>
      )}
      {worktrees && canCreate && (
        <DropdownMenuItem onClick={newWorktree}>
          <GitBranchPlusIcon size={13} />
          New worktree…
        </DropdownMenuItem>
      )}
    </>
  );

  // A Git project takes threads of its own and worktrees, so + asks which; elsewhere it starts a thread.
  const createAction = worktrees
    ? (newThread || canCreate) && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarAction
                title="New thread or worktree"
                aria-label={'New in ' + name}
                className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only data-popup-open:not-sr-only [@media(hover:none)]:not-sr-only"
              />
            }
          >
            <PlusIcon size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">{newItems}</DropdownMenuContent>
        </DropdownMenu>
      )
    : newThread && (
        <SidebarAction
          title="New thread"
          aria-label={'New thread in ' + name}
          className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only [@media(hover:none)]:not-sr-only"
          onClick={newThread}
        >
          <PlusIcon size={14} />
        </SidebarAction>
      );

  const actions = (
    <>
      <DropdownMenuItem onClick={details}>
        <InfoIcon size={13} />
        Project details
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() =>
          void navigator.clipboard
            .writeText(group.id)
            .catch(error =>
              showNotice({tone: 'error', title: ipcErrorMessage(error)}),
            )
        }
      >
        <CopyIcon size={13} /> Copy project ID
      </DropdownMenuItem>
      {worktrees
        ? newItems
        : newThread && (
            <DropdownMenuItem onClick={newThread}>
              <PlusIcon size={13} />
              New thread
            </DropdownMenuItem>
          )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() => {
          skipMenuFocus.current = true;
          onNewProject();
        }}
      >
        <FolderPlusIcon size={13} />
        New project
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => setDeleting(true)}>
        <Trash2Icon size={13} />
        Delete project
      </DropdownMenuItem>
    </>
  );

  return (
    <section
      data-project-group={group.id}
      className={cn(
        'rounded-md',
        targeted && 'bg-primary/10 ring-1 ring-inset ring-primary/50',
      )}
    >
      {unassigned ? (
        <div className={headerClass}>
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pl-1.5 type-caption font-[450] text-muted-ink hover:text-ink"
          >
            {chevron}
            {label}
          </button>
          {createAction}
          {/* Older workspaces could save notes and links on the implicit group. */}
          {group.notes ||
          group.taskIds?.length ||
          group.issueIds.length ||
          group.linearProjectIds.length ? (
            <SidebarAction
              title="Saved notes and links"
              aria-label="Saved notes and links"
              onClick={details}
            >
              <InfoIcon size={14} />
            </SidebarAction>
          ) : null}
        </div>
      ) : (
        <ContextMenu>
          <ContextMenuTrigger className={headerClass}>
            <button
              type="button"
              aria-label={(open ? 'Collapse ' : 'Expand ') + group.name}
              aria-expanded={open}
              onClick={onToggle}
              className="flex shrink-0 items-center justify-center pl-1.5 pr-1 h-full cursor-pointer text-muted-soft hover:text-ink"
            >
              {chevron}
            </button>
            <button
              type="button"
              onClick={details}
              title={group.name}
              className="flex flex-1 items-center min-w-0 h-full gap-1.5 type-caption font-[560] tracking-[-0.012em] text-body-strong hover:text-ink cursor-pointer"
            >
              {label}
            </button>
            {createAction}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarAction
                    aria-label={'Actions for ' + group.name}
                    title="Project actions"
                    className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only data-popup-open:not-sr-only [@media(hover:none)]:not-sr-only"
                  />
                }
              >
                <MoreIcon size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" finalFocus={menuFinalFocus}>
                {actions}
              </DropdownMenuContent>
            </DropdownMenu>
          </ContextMenuTrigger>
          <ContextMenuContent finalFocus={menuFinalFocus}>
            {actions}
          </ContextMenuContent>
        </ContextMenu>
      )}
      <div hidden={!open} className="project-tree">
        {open && group.id !== 'default' && (
          <div className="group/orch relative mt-0.5 mb-1.5 ml-[7px]">
            <ContextMenu>
              <ContextMenuTrigger
                render={
                  <button
                    type="button"
                    data-thread-row=""
                    aria-current={orchestrating ? 'page' : undefined}
                    onClick={openOrchestrator}
                    className={cn(
                      'flex h-[26px] w-full cursor-pointer items-center gap-2 rounded-(--radius-sm) pr-7 pl-0.5 type-caption font-[450] transition-colors duration-(--duration-fast) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus-ring/50',
                      orchestrating
                        ? 'bg-selected text-ink'
                        : 'text-body-strong hover:bg-floor-hover hover:text-ink',
                    )}
                  />
                }
              >
                <WorkflowIcon size={14} className="text-attention-ink" />
                Orchestrator
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onClick={() => setRestarting(true)}>
                  <MessageSquarePlusIcon size={13} />
                  New conversation
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
            <SidebarAction
              title="New conversation"
              aria-label={'New Orchestrator conversation in ' + name}
              className="absolute top-px right-1 opacity-0 group-hover/orch:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
              onClick={() => setRestarting(true)}
            >
              <PlusIcon size={14} />
            </SidebarAction>
          </div>
        )}
        {count === 0 && group.id !== 'default' && !creating && canCreate && (
          <button
            type="button"
            onClick={newWorktree}
            className="h-[26px] cursor-pointer rounded-(--radius-sm) px-1 text-left type-caption text-muted-soft transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink"
          >
            Drop a worktree or create one
          </button>
        )}
        {children}
      </div>
      {restarting && (
        <NewConversation
          projectId={project.id}
          groupId={group.id}
          onClose={() => setRestarting(false)}
        />
      )}
      {deleting && (
        <DeleteProject
          projectId={project.id}
          groupId={group.id}
          onClose={() => setDeleting(false)}
        />
      )}
    </section>
  );
}

export function NewProjectRow({
  project,
  inputRef,
  onClose,
  onEscape,
}: {
  project: Project;
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onEscape: () => void;
}): ReactNode {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const name = value.trim();
  const duplicate = [defaultGroup, ...(project.groups ?? [])].some(
    g => g.name.toLowerCase() === name.toLowerCase(),
  );

  async function create() {
    if (!name || duplicate || saving) return;
    setSaving(true);
    const id = crypto.randomUUID();

    try {
      await host.saveWorkspaceGroup(
        project.id,
        {...defaultGroup, id, name},
        'create',
      );

      onClose();
      requestAnimationFrame(() =>
        document
          .querySelector('[data-project-group="' + id + '"]')
          ?.scrollIntoView({block: 'nearest'}),
      );
    } catch (err) {
      setSaving(false);
      showNotice({tone: 'error', title: ipcErrorMessage(err)});
    }
  }

  return (
    <form
      className="py-1"
      onSubmit={event => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex min-h-[30px] items-center gap-2 rounded-(--radius-sm) border border-hairline-strong bg-surface pr-1 pl-2 text-muted-ink focus-within:border-primary/65">
        <FolderPlusIcon size={14} className="shrink-0" />
        <input
          autoFocus
          ref={inputRef}
          aria-label="Project name"
          placeholder="Project name"
          maxLength={200}
          aria-invalid={duplicate}
          disabled={saving}
          value={value}
          onChange={e => setValue(e.target.value)}
          onBlur={() => {
            if (!name) onClose();
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              event.preventDefault();
              onClose();
              onEscape();
            }
          }}
          className="min-w-0 flex-1 type-caption font-medium text-ink outline-none"
        />
        <SidebarAction
          type="submit"
          aria-label="Create project"
          title="Create project (Enter)"
          disabled={saving || !name || duplicate}
          className="size-5 bg-floor-hover"
        >
          <CornerDownLeftIcon size={13} />
        </SidebarAction>
      </div>
      {duplicate && (
        <p role="alert" className="mt-1 type-caption text-attention-ink">
          This project name is already in use.
        </p>
      )}
    </form>
  );
}
