import {stripHandoff} from '@n8n-werk/protocol/host-api/bots';
import type {
  BotQueuePauseReason,
  Project,
  QueuedMessage,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowUpIcon,
  BotIcon,
  ChevronDownIcon,
  ClockIcon,
  Columns3Icon,
  CornerDownRightIcon,
  CornerUpLeftIcon,
  LoaderIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from 'lucide-react';
import {useContext, useLayoutEffect, useRef, useState} from 'react';

import {
  ComposerTab,
  TAB_ICON_ACTION_LAST,
  TabIconAction,
} from '@/components/composer-tab';
import {Markdown} from '@/components/markdown';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {ProjectGlyph} from '@/features/projects/project-icon';
import {BotPeersContext} from '@/features/transcript/bot-peers-context';
import {parseBoardStageMessage} from '@/features/transcript/parse-board-stage-message';
import {revealIn} from '@/features/transcript/reveal';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

export type QueueAction = 'send' | 'steer' | 'unsteer' | 'remove';

/**
 * A strip above the composer listing messages waiting for the thread:
 * - Regular queued messages (user or another thread)
 * - Special bot message queue (with pause/resume toggle and a short info note when paused while the user is working
 *   or typing in the input box)
 */
export function QueueBar({
  queued,
  botQueuePaused = false,
  botQueuePauseReason,
  running,
  held = false,
  threads = [],
  projects = [],
  onAction,
  onSetBotQueuePaused,
}: {
  queued: QueuedMessage[];
  /** Whether the thread's special bot message queue is paused. */
  botQueuePaused?: boolean;
  /** Why the bot message queue is paused, when it is. */
  botQueuePauseReason?: BotQueuePauseReason;
  /** To name the project a message from another thread came from. */
  threads?: readonly ThreadSummary[];
  projects?: readonly Project[];
  /** The agent is working, so a message can steer it. */
  running: boolean;
  /** A git change waits to run in the thread's place: messages go out after it, and can't be sent ahead of it. */
  held?: boolean;
  onAction: (id: string, action: QueueAction) => void;
  onSetBotQueuePaused?: (paused: boolean) => void;
}) {
  if (queued.length === 0) return null;

  const regular = queued.filter(m => !m.botQueue);
  const botQueued = queued.filter(m => m.botQueue);

  return (
    <>
      {botQueued.length > 0 && (
        <ComposerTab
          className={cn(
            botQueuePaused &&
              'border-warning-ink/30 bg-[color-mix(in_srgb,var(--color-warning-soft)_16%,var(--color-surface))]',
          )}
        >
          <BotQueueHeader
            // The reports of threads this one started wait here too, and no bot sent those.
            label={
              botQueued.some(m => m.intent?.kind !== 'thread')
                ? 'Bot queue'
                : 'Queued messages'
            }
            count={botQueued.length}
            paused={botQueuePaused}
            reason={botQueuePauseReason}
            waitingFor={busyChildren(botQueued, threads)}
            onToggle={
              onSetBotQueuePaused
                ? () => onSetBotQueuePaused(!botQueuePaused)
                : undefined
            }
          />
          <div className="mx-2 mb-1.5 overflow-hidden rounded-lg border border-hairline/80 bg-floor/50">
            {botQueued.map((m, i) => (
              <QueueRow
                key={m.id}
                message={m}
                first={i === 0}
                paused={botQueuePaused}
                running={running}
                held={held}
                project={undefined}
                nested
                onAction={onAction}
              />
            ))}
          </div>
        </ComposerTab>
      )}
      {regular.length > 0 && (
        <ComposerTab>
          {regular.map((m, i) => (
            <QueueRow
              key={m.id}
              message={m}
              first={i === 0}
              paused={false}
              running={running}
              held={held}
              project={projectOf(m, threads, projects)}
              onAction={onAction}
            />
          ))}
        </ComposerTab>
      )}
    </>
  );
}

/**
 * How many threads the held reports still wait for: the thread's children at work (not waiting on the user), or
 * with a message from it queued. The host decides when they go; this only says it to the user.
 */
function busyChildren(
  botQueued: readonly QueuedMessage[],
  threads: readonly ThreadSummary[],
): number {
  const report = botQueued.find(m => m.report);
  const child =
    report?.intent?.kind === 'thread' ? report.intent.threadId : undefined;

  const parent = threads.find(t => t.id === child)?.startedBy;
  if (!parent) return 0;

  return threads.filter(
    t =>
      t.startedBy === parent &&
      !t.archivedAt &&
      (t.status === 'running' || t.waitingFrom?.includes(parent)),
  ).length;
}

function pauseNote(
  reason: BotQueuePauseReason | undefined,
  waitingFor: number,
): string {
  if (reason === 'manual') return 'Paused by you. Click Resume to send.';
  if (reason === 'typing')
    return 'Sends automatically when the input box is empty';
  if (reason === 'children')
    return `Waiting for ${waitingFor === 1 ? '1 thread' : waitingFor > 1 ? `${waitingFor} threads` : 'the other threads'} to finish, then summarised together`;

  return 'Sends automatically when this thread finishes its turn';
}

function BotQueueHeader({
  label,
  count,
  paused,
  reason,
  waitingFor,
  onToggle,
}: {
  label: string;
  count: number;
  paused: boolean;
  reason?: BotQueuePauseReason;
  /** The threads held reports wait for, when that is why it is paused. */
  waitingFor: number;
  onToggle?: () => void;
}) {
  // A pause that ends by itself offers nothing to click, except reports waiting for other threads: those can go now.
  const resume =
    reason === 'manual' ? 'Resume' : reason === 'children' ? 'Send now' : null;

  return (
    <div className="flex min-h-8 items-center gap-1.5 py-1 pr-2 pl-4">
      <BotIcon
        size={12}
        className={cn(
          'shrink-0',
          paused ? 'text-warning-ink' : 'text-muted-ink',
        )}
      />
      <span className="shrink-0 font-medium text-ink">
        {label}
        <span className="ml-1 font-normal text-muted-soft">{count}</span>
      </span>
      {paused && (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning-ink">
          <PauseIcon size={9} className="fill-current" />
          {reason === 'manual' ? 'Paused' : 'Waiting'}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-muted-soft">
        {paused
          ? pauseNote(reason, waitingFor)
          : 'Sends automatically when idle'}
      </span>
      {onToggle && (!paused || resume) && (
        <button
          type="button"
          onClick={onToggle}
          className={cn(
            'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors',
            paused
              ? 'bg-ink text-surface hover:bg-ink/85'
              : 'border border-hairline bg-floor text-ink hover:bg-floor-hover',
          )}
        >
          {paused ? (
            <>
              <PlayIcon size={11} className="fill-current" />
              {resume}
            </>
          ) : (
            <>
              <PauseIcon size={11} />
              Pause
            </>
          )}
        </button>
      )}
    </div>
  );
}

/** The project of the thread that sent a message, when another thread sent it and that thread is still around. */
function projectOf(
  m: QueuedMessage,
  threads: readonly ThreadSummary[],
  projects: readonly Project[],
): Project | undefined {
  if (m.intent?.kind !== 'thread') return undefined;
  const threadId = m.intent.threadId;
  const sender = threads.find(t => t.id === threadId);

  return sender && projects.find(p => p.id === sender.projectId);
}

/** Whether the text runs past its one line, so the row offers to open it in full. */
function useClipped(text: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () =>
      setClipped(el.scrollWidth > el.clientWidth || text.includes('\n'));

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);

    return () => observer.disconnect();
  }, [text]);

  return {ref, clipped};
}

function QueueRow({
  message: m,
  first,
  paused,
  running,
  held,
  project,
  nested = false,
  onAction,
}: {
  message: QueuedMessage;
  first: boolean;
  /** The bot queue this row belongs to is paused (waiting, not auto-sending). */
  paused: boolean;
  running: boolean;
  held: boolean;
  /** The sending thread's project, for a message from another thread. */
  project: Project | undefined;
  /** Rendered inside the inset bot-queue group tray. */
  nested?: boolean;
  onAction: (id: string, action: QueueAction) => void;
}) {
  const peers = useContext(BotPeersContext);
  // Another of the user's threads sent it: which one, with a way back to where it sent it, rather than the agent's prefix.
  const from = m.intent?.kind === 'thread' ? m.intent : undefined;
  const botFrom = m.intent?.kind === 'task' ? m.intent : undefined;
  const boardStage =
    m.intent?.kind === 'board' ||
    (m.intent === undefined && m.attachments.length === 0)
      ? parseBoardStageMessage(m.text, m.intent)
      : null;

  const botPeer = botFrom
    ? botFrom.fromId
      ? peers.find(p => p.id === botFrom.fromId)
      : peers.find(
          p =>
            p.name.trim().toLowerCase() ===
            botFrom.fromName.trim().toLowerCase(),
        )
    : undefined;

  const sent = from
    ? stripHandoff(m.text)
    : boardStage
      ? boardStage.userPrompt || boardStage.reason || boardStage.prompt
      : m.text;

  // A report ends in a markdown link to its child, which this plain row would show raw: just its title.
  const text = m.report
    ? sent.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    : sent;

  const [open, setOpen] = useState(false);
  const {ref, clipped} = useClipped(text);

  return (
    <div
      className={cn(
        'flex gap-1.5 py-1',
        nested ? 'pr-1.5 pl-2.5' : 'pr-2 pl-4',
        open ? 'items-start' : 'items-center',
        !first && 'border-t border-hairline',
      )}
    >
      {/* Lined up with the first line of the text when the row is open. */}
      <span
        className={cn(
          'flex shrink-0',
          open && 'h-6 items-center',
          paused && !m.steering && !m.interrupting && 'opacity-60',
        )}
      >
        {m.steering || m.interrupting ? (
          <LoaderIcon size={12} className="animate-spin text-muted-ink" />
        ) : botPeer ? (
          botPeer.face(14)
        ) : botFrom ? (
          <BotIcon size={12} className="text-muted-ink" />
        ) : project ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  aria-label={`From ${project.name}`}
                  className="inline-flex"
                />
              }
            >
              <ProjectGlyph
                icon={project.icon}
                size={12}
                className="text-muted-ink"
              />
            </TooltipTrigger>
            <TooltipContent>{project.name}</TooltipContent>
          </Tooltip>
        ) : boardStage ? (
          boardStage.sentBack ? (
            <CornerUpLeftIcon size={12} className="text-danger" />
          ) : (
            <Columns3Icon size={12} className="text-muted-ink" />
          )
        ) : from ? (
          <MessageSquareIcon size={12} className="text-muted-ink" />
        ) : (
          <ClockIcon size={12} className="text-muted-ink" />
        )}
      </span>
      <div
        ref={ref}
        className={cn(
          'min-w-0 flex-1 py-1',
          open
            ? 'max-h-60 overflow-y-auto [overflow-wrap:anywhere]'
            : 'truncate',
          open && !botFrom && 'whitespace-pre-wrap',
          paused && !m.steering && !m.interrupting && 'text-muted-ink',
        )}
      >
        {botFrom && (
          <span className="text-muted-ink">
            {botPeer ? (
              <button
                type="button"
                title={`Open ${botPeer.name}`}
                onClick={() => void host.openThread(botPeer.threadId)}
                className="cursor-pointer font-medium text-ink underline-offset-2 hover:underline"
              >
                {botPeer.name}
              </button>
            ) : (
              <span className="font-medium text-ink">{botFrom.fromName}</span>
            )}
            {open ? '' : ' · '}
          </span>
        )}
        {boardStage && (
          <span className="text-muted-ink">
            <span
              className={cn(
                'font-medium',
                boardStage.sentBack ? 'text-danger' : 'text-ink',
              )}
            >
              {boardStage.sentBack
                ? `Sent back to ${boardStage.stageName}`
                : boardStage.fromStageName
                  ? `${boardStage.fromStageName} → ${boardStage.stageName}`
                  : boardStage.userPrompt
                    ? boardStage.stageName
                    : `Moved to ${boardStage.stageName}`}
            </span>
            {text ? ' · ' : ''}
          </span>
        )}
        {from && (
          <span className="text-muted-ink">
            From{' '}
            {from.threadId ? (
              <button
                type="button"
                title="Open the thread at the card where it sent this"
                onClick={e => revealIn(from.threadId, sent, e.currentTarget)}
                className="cursor-pointer text-ink underline-offset-2 hover:underline"
              >
                {from.title}
              </button>
            ) : (
              // Several threads' reports as one: there's no one thread to open.
              <span className="text-ink">{from.title}</span>
            )}
            {' · '}
          </span>
        )}
        {open && botFrom ? (
          <div className="mt-1 type-small text-ink">
            <Markdown text={text} />
          </div>
        ) : (
          text || <span className="text-muted-ink">Attachments only</span>
        )}
        {held && !m.steering && !m.interrupting && (
          <span className="text-muted-ink"> · sends after the git change</span>
        )}
      </div>
      {(clipped || open) && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? 'Show less' : 'Show the whole message'}
          title={open ? 'Show less' : 'Show the whole message'}
          onClick={() => setOpen(!open)}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
        >
          <ChevronDownIcon
            size={13}
            className={cn(
              'transition-transform duration-(--duration-fast)',
              open && 'rotate-180',
            )}
          />
        </button>
      )}
      {m.attachments.length > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 text-muted-ink"
          title={m.attachments.map(a => a.name).join(', ')}
        >
          <PaperclipIcon size={11} />
          {m.attachments.length}
        </span>
      )}
      {(m.steering || m.interrupting) && (
        <span className="shrink-0 px-1 text-muted-ink">
          {m.interrupting ? 'Sending…' : 'Steering…'}
        </span>
      )}
      {!m.interrupting && (
        <>
          {running && !m.steering && (
            <TabIconAction
              label="Steer: the agent reads it after its current step, without stopping"
              onClick={() => onAction(m.id, 'steer')}
            >
              <CornerDownRightIcon size={13} />
            </TabIconAction>
          )}
          <TabIconAction
            label={
              m.steering
                ? 'Stop steering: it waits for the turn to finish'
                : 'Remove from the queue'
            }
            className={held ? TAB_ICON_ACTION_LAST : undefined}
            onClick={() => onAction(m.id, m.steering ? 'unsteer' : 'remove')}
          >
            <XIcon size={13} />
          </TabIconAction>
          {/* The main action: the same shape as the others, picked out by its brighter icon. */}
          {!held && (
            <TabIconAction
              label={
                running
                  ? 'Send now: stop the agent and send this instead'
                  : 'Send now'
              }
              className={cn('text-ink', TAB_ICON_ACTION_LAST)}
              onClick={() => onAction(m.id, 'send')}
            >
              <ArrowUpIcon size={13} />
            </TabIconAction>
          )}
        </>
      )}
    </div>
  );
}
