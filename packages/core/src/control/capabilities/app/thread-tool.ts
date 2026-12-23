import {
  APP_TOOLS,
  type AppProposal,
  ASK_USER,
  ContextLimit,
} from '@n8n-werk/protocol';
import {ScheduleInput} from '@n8n-werk/protocol/host-api/schedule';
import {z} from 'zod';

import {askUserTools} from '../tools/ask-user.ts';
import {fail, ok, type RunContext, type Tool} from '../tools/define-tool.ts';
import {appTool} from './app-tool.ts';

type Proposal = Extract<AppProposal, {domain: 'thread'}> & {
  /** Host-only binding retained when the approval card revises the title. */
  orchestratorGroupId?: string;
  /**
   * Host-only, start: the project (group) of `projectId` the child would be in, 'default' for none: the one asked
   * for, else the starting thread's. The card names it by `groupName`, and the two are dropped together. Unlike
   * `orchestratorGroupId` it links the child to nothing.
   */
  groupId?: string;
};

/** What a new thread would be, worked out by the host before the user is asked. */
export type ThreadPlan = Omit<Proposal, 'domain' | 'reason'>;

/** Where the host keeps threads; the tool starts and reads other threads only through it. */
export interface ThreadStarterHost {
  /**
   * The thread a call would start; throws, saying why, when it can't. With `branch`, it would start in a new worktree
   * on that branch, cut from `from` or else from the branch this thread is on.
   */
  plan(input: {
    title: string;
    prompt: string;
    project?: string;
    branch?: string;
    from?: string;
    existing?: boolean;
    /** A project of the target workspace by name or id, or 'default'; this thread's own when absent. */
    inProject?: string;
    /** An enabled model, by name or id; this thread's when absent. */
    model?: string;
    /** A reasoning level `model` offers; this thread's when it offers that one, else the model's setting. */
    effort?: string;
    /** A cap on its context window, in tokens; this thread's (up to the model's window) when absent. */
    contextLimit?: number;
  }): ThreadPlan | Promise<ThreadPlan>;
  /** Starts the thread the user approved, without opening it, making its worktree first when it asks for a new one. */
  start(proposal: Proposal, automatic?: boolean): string | Promise<string>;
  /** Present only for a live project orchestrator. */
  orchestration?():
    | {groupId: string; askBeforeStart: boolean; sharedFolder?: boolean}
    | undefined;
  /** Live group authorizing messages between this orchestrator and a direct child, in either direction. */
  autoReplyGroup?(threadId: string): string | undefined;
  /** Checks a child or, for orchestrators, a project thread by id. Without an id, checks children only. */
  check(threadId?: string): string | Promise<string>;
  /** The user's recent threads, in one project when named, as text for the agent. */
  list?(project?: string): string;
  /** The message a call would send to an existing thread; throws, saying why, when it can't. */
  planMessage?(
    threadId: string,
    text: string,
  ): ThreadPlan | Promise<ThreadPlan>;
  /**
   * Sends an existing thread a message; for a bot, its answer comes back here. `report` marks a child's automatic
   * outcome for its Orchestrator, which waits for the other children's.
   */
  message?(
    threadId: string,
    text: string,
    orchestratorGroupId?: string,
    report?: boolean,
  ): string | Promise<string>;
  /** Lists bot-queued messages on a thread (or all threads with queued bot messages when `threadId` is absent). */
  queueList?(threadId?: string): string;
  /** Updates the text of a queued bot message that this bot created. */
  queueUpdate?(
    threadId: string,
    messageId: string,
    text: string,
  ): string | Promise<string>;
  /** Removes a queued bot message that this bot created. */
  queueRemove?(threadId: string, messageId: string): string | Promise<string>;
  /** The settings change a call would make to a thread (rename, archive/unarchive); throws when it can't. */
  planUpdate?(input: {
    threadId?: string;
    title?: string;
    archived?: boolean;
  }): ThreadPlan | Promise<ThreadPlan>;
  /** Applies the thread settings update the user approved. */
  update?(proposal: Proposal): string | Promise<string>;
  /**
   * What putting a schedule on, or taking one off, another thread would be, for the card; null for this thread's own,
   * which needs no card. Throws, saying why, when it can't (a bot's conversation, an unknown thread or schedule).
   */
  planSchedule?(input: ScheduleCall): ThreadPlan | null;
  /** Adds a schedule (a reminder or a recurring ask) to a thread, this one by default, or changes one by `id`. */
  schedule?(input: ScheduleCall): string;
  /** A thread's schedules, this one's by default, as text for the agent. */
  schedules?(threadId?: string): string;
  /** Removes one of a thread's schedules, this one's by default. */
  unschedule?(input: {threadId?: string; id: string}): string;
}

/** A schedule the agent asks for: on `threadId` (this thread when absent), new or, with `id`, a change to one. */
export interface ScheduleCall {
  threadId?: string;
  id?: string;
  prompt?: string;
  schedule?: ScheduleInput;
  /** Taking the schedule `id` off rather than setting it. */
  remove?: boolean;
}

const Input = z.object({
  action: z.enum([
    'start',
    'plan',
    'check',
    'list',
    'message',
    'update',
    'queue_list',
    'queue_update',
    'queue_remove',
    'schedule',
    'schedules',
    'unschedule',
  ]),
  items: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(190),
        branch: z.string().trim().min(1).max(200).optional(),
        prompt: z.string().trim().min(1).max(500),
        in_project: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(5)
    .optional()
    .describe(
      'plan: up to five independent tasks, each with a self-contained brief. In a Git workspace, a task with a new branch starts in a new worktree; without branch it starts in the main checkout. Keep branch and prompt together under 470 characters. Every task starts in your own project; in_project may only name that one.',
    ),
  title: z
    .string()
    .max(200)
    .optional()
    .describe(
      "start, update: a short title for the sidebar, e.g. 'Fix flaky login test'.",
    ),
  prompt: z
    .string()
    .max(20_000)
    .optional()
    .describe(
      "start: the new thread's first message. It starts from nothing and can't see this conversation, so brief it fully: the goal, what you already know, where to start, and what done looks like. schedule: the message the thread gets when the schedule fires, written as an instruction to the agent there, e.g. 'Remind the user to review the login fix; recap where we left off in two lines.'",
    ),
  workspace: z
    .string()
    .optional()
    .describe(
      "start, list: the workspace to run in or list from, by name; this thread's workspace when absent. The user can change it on the card.",
    ),
  project: z.string().optional().describe('Deprecated alias for workspace.'),
  in_project: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "start: the project of the target workspace the new thread, or its new worktree, goes in, by name or id, or 'default' for No project. Omit to keep it in the project this thread is in (when it starts in this workspace). werk_worktree show lists projects and ids.",
    ),
  branch: z
    .string()
    .max(200)
    .optional()
    .describe(
      "start: run it in a new worktree on this branch, e.g. 'fix/login-timeout', made when the thread starts. Cuts a new branch by default, or opens an existing local or remote branch with existing: true. Use it when the work needs its own branch, instead of the new thread moving itself. Name it from the task. On this computer only.",
    ),
  from: z
    .string()
    .max(200)
    .optional()
    .describe(
      'start, with branch: the branch to cut it from; the branch this thread is on when absent (the default branch for another workspace).',
    ),
  existing: z
    .boolean()
    .optional()
    .describe(
      'start, with branch: open branch as it is (local or remote) instead of cutting a new one.',
    ),
  model: z
    .string()
    .max(200)
    .optional()
    .describe(
      "start: the enabled model to run it on, by name or id, e.g. 'Claude Opus 5.5'. Only when the user asked for one; this thread's model when absent.",
    ),
  effort: z
    .string()
    .max(40)
    .optional()
    .describe(
      "start: its reasoning effort, a level the model offers, e.g. 'high'. Only when the user asked for one; this thread's effort when absent (the model's own setting when that model doesn't offer it).",
    ),
  context_limit: ContextLimit.optional().describe(
    "start: a cap on its context window in tokens, up to the model's window. Only when the user asked for one; this thread's when absent.",
  ),
  thread: z
    .string()
    .optional()
    .describe(
      'check: a child id or, for orchestrators, a project thread id (all children when absent). message/queue_update/queue_remove: the id of the thread. queue_list: optional thread id (all threads with queued bot messages when absent). update, schedule, schedules, unschedule: the id of the thread (this thread when absent).',
    ),
  schedule: ScheduleInput.optional().describe(
    'schedule: when it fires, on the local clock: {kind:"once", inMinutes:30} or {kind:"once", date:"YYYY-MM-DD", time:"HH:MM"} for a reminder (removed once it fires), or {kind:"daily"|"weekdays", time:"09:00"}, {kind:"weekly", day:0-6 (0 Sunday), time}, {kind:"hourly", minute}.',
  ),
  schedule_id: z
    .string()
    .max(200)
    .optional()
    .describe(
      'schedule: change this schedule instead of adding one (only the fields you pass change). unschedule: the schedule to remove, as schedules lists it.',
    ),
  message_id: z
    .string()
    .optional()
    .describe(
      'queue_update, queue_remove: the id of the queued bot message you created.',
    ),
  message: z
    .string()
    .max(20_000)
    .optional()
    .describe(
      'message, queue_update: what to send the thread, complete on its own: it sees its own conversation, not yours.',
    ),
  archived: z
    .boolean()
    .optional()
    .describe('update: true to archive the thread, false to unarchive it.'),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe('start/message/update: one sentence for the user on why.'),
  for_user: z
    .boolean()
    .optional()
    .describe(
      "start, a bot only: true when the user asked for this thread or will want to follow it; it then shows in their sidebar. Otherwise it's your own working thread and stays out of their lists.",
    ),
});

/** What the tool takes while workspace projects are off: no plans. */
const InputWithoutProjects = Input.omit({
  items: true,
  in_project: true,
}).extend({
  action: Input.shape.action.exclude(['plan']),
}) as unknown as typeof Input;

const PROJECT_MESSAGES =
  "Asks first unless automatic replies are enabled between a project orchestrator and its direct child. Send useful progress or questions to the orchestrator and answers or direction to children. Don't acknowledge acknowledgments or echo status back and forth.";

const description = (
  projects: boolean,
) => `Starts a new thread that works on its own, alongside this one, as if the user had sent it a first message; lists, messages, or updates existing threads; and checks on the threads this one started.
- start: proposes a new thread with title and prompt, in this thread's place, or with branch in a new worktree made for it. It runs on this thread's model, effort and context limit unless the user asked for others: then pass model, effort or context_limit (the enabled models are listed by werk_settings show). The user approves it on a card, and may pick another workspace or worktree for it there, unless they chose to start threads without asking; you get the outcome once they answer. The new thread runs in the background, shows in the sidebar like any thread, and can do everything a thread can, including asking the user. It doesn't report back here${projects ? " except in project orchestration mode. A thread started in this workspace, or the new worktree made for it, stays in the project this thread is in; pass in_project to put it in another one, or 'default' for No project (werk_worktree show lists projects and ids). One started in an existing worktree keeps that worktree's project" : ''}.
- list: the user's recent threads, with their ids, in workspace when given. Runs right away.
- message: proposes sending message to an existing thread, by its id in thread, as its next turn (it waits for a turn running there). ${projects ? PROJECT_MESSAGES : "The user approves it on a card. It doesn't report back here."}
- update: proposes renaming or archiving/unarchiving this thread (or another thread named in \`thread\`). Shown to the user as a card before saving.
- check: how the threads you started are doing (running, waiting on the user, finished) and the last thing each wrote. Runs right away.
- schedule: puts a reminder or a recurring ask on this thread (or another, by id in thread): at that time prompt arrives here as a new message and the agent works on it, even if nobody is watching, and the thread shows as unread. Use it when the user asks to be reminded or to come back to something later ("remind me in an hour", "check this again tomorrow at 9", "every Monday look at..."), rather than making a bot. Pass schedule_id to change one. On this thread it runs right away; on another thread the user approves it on a card.
- schedules: lists a thread's schedules with their ids and next run. Runs right away.
- unschedule: removes a schedule by schedule_id. On this thread it runs right away; on another thread the user approves it on a card.
Use it for work that should go on independently of this thread, e.g. separate tasks the user asked for at once, a follow-up worth its own thread, or continuing work in an existing thread. For research whose answer you need here, use spawn_agent instead.`;

/**
 * For a bot's conversation: the thread it starts or messages does its task, and comes back with the answer. A bot keeps
 * one conversation, so its threads go in the user's workspaces, never its own place.
 */
const BOT_DESCRIPTION = `Hands work to a thread in one of the user's workspaces, a new one or one already there; updates threads; and checks on the threads you started.
- start: starts a new thread with title, prompt and workspace (one of the user's workspaces, by name; required), or with branch in a new worktree made for it. It starts at once, runs in the background on a stronger model (the default one, unless the user asked for another: then pass model, effort or context_limit), and asks the user itself when it needs to. It's your own working thread, kept out of the user's sidebar, unless you set for_user: do that only when the user asked for a thread or will want to follow this one. When it's done, its answer arrives as a new message in this conversation, starting "[Message from <title>]".
- list: the user's recent threads, with their ids, in workspace when given. Runs right away.
- message: queues message for an existing thread, by its id in thread, in the thread's bot message queue. If the user is actively working on that thread or typing, the queue pauses until activity stalls or the input box is empty. Its answer arrives here when it finishes. Check queued bot messages first if other bots may already be messaging the same thread, or if you already have a message queued from an earlier run.
- queue_list: lists queued bot messages waiting on a thread (or across all threads when \`thread\` is absent), including their message ids, senders, and pause status. Runs right away.
- queue_update: updates the text of a queued bot message you created, by \`thread\` and \`message_id\`, with the replacement text in \`message\`. Runs right away.
- queue_remove: removes a queued bot message you created from a thread's queue, by \`thread\` and \`message_id\`. Runs right away.
- update: proposes renaming or archiving/unarchiving a thread (by id in \`thread\`).
- check: how the threads you started are doing (running, waiting on the user, finished) and the last thing each wrote. Runs right away.
- schedule, schedules, unschedule: put a reminder or a recurring ask on one of the user's threads (by id in thread), list or remove them. The user approves each change on a card. Your own reminders and schedules are routines: change them with werk_bots.
You keep this one conversation: you can't start threads in your own folder. Work for another bot goes to it with message_bot. Use this for work that would take more than a minute or so, and for any change to code: write the title the way you'd name the job to a colleague, e.g. 'Explore alternative sidebar designs', and brief it fully, since it can't see this conversation.`;

export interface ThreadToolOptions {
  /** A bot's conversation: threads it starts report back to it, and it describes them so. */
  reportsBack?: boolean;
  /** Whether the user lets new threads start without a card, where they were proposed. */
  autoApprove?: () => boolean;
  /** Whether the user lets worktrees be made without a card; a thread proposed in a new worktree needs this too. */
  autoApproveWorktree?: () => boolean;
  /** Whether workspace projects are on. Off, the agent is told nothing of plans or orchestrators. */
  projects?: boolean;
}

/** A child starts in a new worktree on a new branch, or without one in the orchestrator's own checkout or folder. */
function matchesDelegation(plan: ThreadPlan, sharedFolder = false): boolean {
  return (
    plan.worktreeId === null &&
    (!plan.newWorktree || (!sharedFolder && !plan.newWorktree.existing))
  );
}

/** Where a planned child starts, said plainly on the card. */
function startsIn(plan: ThreadPlan): string {
  if (plan.newWorktree) return `a new worktree on ${plan.newWorktree.branch}`;
  const main = plan.places.find(
    p => p.projectId === plan.projectId && p.worktreeId === null,
  );

  return `${main?.name ?? 'the main checkout'} (no worktree)`;
}

export function threadAppTool(
  host: ThreadStarterHost,
  opts: ThreadToolOptions = {},
) {
  // Keep standing permission distinct from a user-approved card, without accepting flags from tool input.
  const automatic = new WeakMap<Proposal, string>();
  const orchestration = host.orchestration?.();
  const projects = Boolean(opts.projects || orchestration);

  const tool: Tool = appTool({
    domain: 'thread',
    description: opts.reportsBack
      ? BOT_DESCRIPTION
      : description(projects) +
        (orchestration
          ? '\nProject orchestrator: ' +
            (orchestration.sharedFolder
              ? 'Children share the workspace folder. Omit branch.'
              : 'In this Git workspace a child starts either with branch, in a new worktree on that new branch, or without branch, in the main checkout with no worktree. Prefer a distinct branch for each child; use the main checkout only when the user asks for no worktree.') +
            ' Use plan with items to let the user select which tasks to launch together. Tell children to message you with progress and questions. Use check or message by id for any active thread in this project. Only direct children can reply automatically. Wait for results rather than polling.'
          : ''),
    schema: projects ? Input : InputWithoutProjects,
    noRemember: (p: Proposal) => Boolean(p.orchestratorGroupId),
    // "Ask before starting" and "Automatic replies" are choices about the project itself, so Full access keeps them.
    needsUser: (p: Proposal) => Boolean(p.orchestratorGroupId),
    autoApprove(p: Proposal) {
      if (p.action === 'update' || p.action === 'schedule') return false;

      if (p.action === 'message') {
        const group = host.autoReplyGroup?.(p.threadId);
        if (!group || group !== p.orchestratorGroupId) return false;
        automatic.set(p, group);

        return true;
      }

      if (p.orchestratorGroupId) {
        const live = host.orchestration?.();
        if (
          live?.groupId !== p.orchestratorGroupId ||
          !matchesDelegation(p, live.sharedFolder) ||
          live.askBeforeStart
        )
          return false;
        automatic.set(p, live.groupId);

        return true;
      }

      return (
        Boolean(opts.autoApprove?.()) &&
        (!p.newWorktree || Boolean(opts.autoApproveWorktree?.()))
      );
    },
    async propose(input) {
      if (input.action === 'schedule' || input.action === 'unschedule') {
        const call = scheduleCall(input);
        if (!call.threadId) return null;
        if (!host.planSchedule)
          throw new Error('This host cannot schedule on threads.');
        const plan = host.planSchedule(call);

        return (
          plan && {
            domain: 'thread',
            action: 'schedule',
            ...plan,
            ...(input.reason && {reason: input.reason}),
          }
        );
      }

      if (input.action === 'message') {
        // Bots run unattended and message threads without a card; other threads use the app gate.
        if (opts.reportsBack) return null;
        if (!host.planMessage || !host.message)
          throw new Error('This host cannot message threads.');
        const thread = input.thread?.trim();
        const text = input.message?.trim();
        if (!thread || !text)
          throw new Error('message needs a thread id and a message.');

        return {
          domain: 'thread',
          action: 'message',
          ...(await host.planMessage(thread, text)),
          ...(input.reason && {reason: input.reason}),
        };
      }

      if (input.action === 'update') {
        if (!host.planUpdate || !host.update)
          throw new Error('This host cannot update threads.');
        const threadId = input.thread?.trim() || undefined;
        const title =
          input.title !== undefined ? input.title.trim() : undefined;

        if (title === undefined && input.archived === undefined)
          throw new Error('update needs title or archived.');

        return {
          domain: 'thread',
          action: 'update',
          ...(await host.planUpdate({
            ...(threadId && {threadId}),
            ...(title !== undefined && {title}),
            ...(input.archived !== undefined && {archived: input.archived}),
          })),
          ...(input.reason && {reason: input.reason}),
        };
      }

      if (input.action !== 'start') return null;
      const title = input.title?.trim();
      const prompt = input.prompt?.trim();
      const branch = input.branch?.trim();
      const from = input.from?.trim();
      const workspace = input.workspace?.trim() || input.project?.trim();
      const model = input.model?.trim();
      const effort = input.effort?.trim();
      if (!title || !prompt)
        throw new Error('start needs a title and a prompt.');
      if (from && !branch)
        throw new Error(
          'from goes with branch, the new branch to cut from it.',
        );
      if (input.existing && !branch)
        throw new Error(
          'existing goes with branch, the existing branch to open.',
        );
      if (input.existing && from)
        throw new Error(
          'from cannot be used with existing; an existing branch is opened as it is.',
        );

      return {
        domain: 'thread',
        ...(await host.plan({
          title,
          prompt,
          ...(workspace && {project: workspace}),
          ...(branch && {branch}),
          ...(from && {from}),
          ...(input.existing && {existing: true}),
          ...(input.in_project && {inProject: input.in_project}),
          ...(model && {model}),
          ...(effort && {effort}),
          ...(input.context_limit !== undefined && {
            contextLimit: input.context_limit,
          }),
        })),
        ...(input.reason && {reason: input.reason}),
        // A bot's thread is its own unless the user asked for it.
        ...(opts.reportsBack && !input.for_user && {private: true}),
      };
    },
    revise(proposed, revised) {
      if (
        proposed.action === 'message' ||
        proposed.action === 'update' ||
        proposed.action === 'schedule'
      )
        throw new Error("This proposal can't be changed.");
      const title = revised.title.trim().slice(0, 200) || proposed.title;
      // The new worktree the agent proposed, as it was: its workspace, branch and base aren't the user's to change here.
      if (
        proposed.newWorktree &&
        revised.newWorktree &&
        revised.newWorktree.branch === proposed.newWorktree.branch &&
        revised.newWorktree.base === proposed.newWorktree.base &&
        Boolean(revised.newWorktree.existing) ===
          Boolean(proposed.newWorktree.existing)
      )
        return {...proposed, title};

      if (revised.newWorktree)
        throw new Error("That isn't a worktree this thread can start in.");

      // Else only another of the places offered, which drops the new worktree.
      const {newWorktree: _, ...rest}: Proposal = proposed;
      const place = proposed.places.find(
        p =>
          p.projectId === revised.projectId &&
          p.worktreeId === revised.worktreeId &&
          p.placement === revised.placement,
      );

      if (!place) throw new Error("That isn't a place this thread can run.");

      // The project on the card holds for the place proposed and its workspace's main checkout. Elsewhere it goes,
      // with its name, so the card never names a project the child won't be in.
      if (
        place.projectId !== proposed.projectId ||
        (place.worktreeId !== null && place.worktreeId !== proposed.worktreeId)
      ) {
        delete rest.groupId;
        delete rest.groupName;
      }

      return {
        ...rest,
        projectId: place.projectId,
        worktreeId: place.worktreeId,
        placement: place.placement,
        title,
      };
    },
    async run(input, approved, ctx) {
      try {
        if (input.action === 'plan')
          return await runPlan(host, input.items, ctx, tool);

        if (input.action === 'list') {
          if (!host.list) return fail('This host cannot list threads.');
          const workspace = input.workspace?.trim() || input.project?.trim();

          return ok(host.list(workspace), 'Listed threads');
        }

        if (input.action === 'queue_list') {
          if (!host.queueList)
            return fail('This host cannot inspect bot message queues.');

          return ok(
            host.queueList(input.thread?.trim() || undefined),
            'Listed bot message queue',
          );
        }

        if (input.action === 'queue_update') {
          if (!host.queueUpdate)
            return fail('This host cannot update queued bot messages.');
          const thread = input.thread?.trim();
          const messageId = input.message_id?.trim();
          const text = input.message?.trim();
          if (!thread || !messageId || !text)
            return fail('queue_update needs thread, message_id, and message.');

          return ok(
            await host.queueUpdate(thread, messageId, text),
            'Updated queued bot message',
          );
        }

        if (input.action === 'queue_remove') {
          if (!host.queueRemove)
            return fail('This host cannot remove queued bot messages.');
          const thread = input.thread?.trim();
          const messageId = input.message_id?.trim();
          if (!thread || !messageId)
            return fail('queue_remove needs thread and message_id.');

          return ok(
            await host.queueRemove(thread, messageId),
            'Removed queued bot message',
          );
        }

        if (input.action === 'schedules') {
          if (!host.schedules) return fail('This host cannot schedule.');

          return ok(
            host.schedules(input.thread?.trim() || undefined),
            'Listed schedules',
          );
        }

        if (input.action === 'schedule' || input.action === 'unschedule') {
          if (!host.schedule || !host.unschedule)
            return fail('This host cannot schedule.');
          const call = scheduleCall(input);
          const threadId = approved?.proposal.threadId ?? call.threadId;

          if (input.action === 'unschedule') {
            if (!call.id) return fail('unschedule needs schedule_id.');

            return ok(
              host.unschedule({...(threadId && {threadId}), id: call.id}),
              'Removed a schedule',
            );
          }

          // On another thread, what the user approved: a reminder in minutes was fixed to a time on the card.
          const schedule = approved?.proposal.schedule;

          return ok(
            host.schedule({
              ...call,
              ...(threadId && {threadId}),
              ...(schedule && {schedule}),
            }),
            call.id ? 'Changed a schedule' : 'Scheduled',
          );
        }

        if (input.action === 'message') {
          if (!host.message) return fail('This host cannot message threads.');
          const thread = approved?.proposal.threadId ?? input.thread?.trim();
          const text = approved?.proposal.prompt ?? input.message?.trim();
          if (!thread || !text)
            return fail('message needs a thread id and a message.');

          const group = approved && automatic.get(approved.proposal);
          if (group && host.autoReplyGroup?.(thread) !== group)
            return fail(
              'Automatic replies are no longer allowed. Propose the message again.',
            );

          return ok(
            await host.message(
              thread,
              text,
              (approved?.proposal as Proposal | undefined)?.orchestratorGroupId,
            ),
            approved
              ? `Messaged ${approved.proposal.title}`
              : 'Messaged a thread',
          );
        }

        if (input.action === 'update') {
          if (!host.update) return fail('This host cannot update threads.');
          if (!approved) return fail('Thread update requires approval.');

          return ok(
            await host.update(approved.proposal),
            `Updated ${approved.proposal.title}`,
          );
        }

        if (!approved)
          return ok(await host.check(input.thread), 'Checked threads');

        return ok(
          await host.start(approved.proposal, automatic.has(approved.proposal)),
          `Started ${approved.proposal.title}`,
        );
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  });

  return tool;
}

/** The schedule a `schedule` or `unschedule` call asks for. */
function scheduleCall(input: z.infer<typeof Input>): ScheduleCall {
  const threadId = input.thread?.trim() || undefined;
  const id = input.schedule_id?.trim() || undefined;
  const prompt = input.prompt?.trim() || undefined;

  if (input.action === 'unschedule') {
    if (!id) throw new Error('unschedule needs schedule_id.');

    return {...(threadId && {threadId}), id, remove: true};
  }

  if (!id && (!prompt || !input.schedule))
    throw new Error(
      'schedule needs a prompt and a schedule (or schedule_id to change one).',
    );

  return {
    ...(threadId && {threadId}),
    ...(id && {id}),
    ...(prompt && {prompt}),
    ...(input.schedule && {schedule: input.schedule}),
  };
}

/** The choices themselves approve exactly the displayed briefs. No selection, including Skip, starts nothing. */
async function runPlan(
  host: ThreadStarterHost,
  items: z.infer<typeof Input>['items'],
  ctx: RunContext,
  tool: Tool,
) {
  const group = host.orchestration?.();
  if (!group || !ctx.authorizeTool)
    return fail(
      'A selectable plan requires an interactive project orchestrator.',
    );
  if (!items?.length || items.length > 5)
    return fail('plan needs one to five items.');
  const branches = items.flatMap(i => (i.branch ? [i.branch] : []));
  if (!group.sharedFolder && new Set(branches).size !== branches.length)
    return fail(
      'Each child with a branch needs its own: two items name the same branch.',
    );
  const plans: {
    plan: ThreadPlan;
    option: {label: string; description: string};
  }[] = [];

  for (const {title, branch, prompt, in_project} of items) {
    const plan = await host.plan({
      title,
      branch,
      prompt,
      ...(in_project && {inProject: in_project}),
    });

    if (
      plan.orchestratorGroupId !== group.groupId ||
      !matchesDelegation(plan, group.sharedFolder)
    )
      return fail('The project changed. Propose the plan again.');
    // Every Git item says where it starts: "In a new worktree on <branch>" or "In <default branch> (no worktree)".
    const description = group.sharedFolder
      ? plan.prompt
      : `In ${startsIn(plan)}: ${plan.prompt}`;

    if (description.length > 500)
      return fail(
        'Each branch and prompt together must fit 470 characters. Shorten the prompt of "' +
          plan.title +
          '".',
      );
    plans.push({
      plan,
      option: {label: `${plans.length + 1}. ${plan.title}`, description},
    });
  }

  const options = plans.map(p => p.option);
  const single = options.length === 1 ? options[0] : undefined;
  const question = single
    ? {
        type: 'confirm',
        threadPlan: true,
        prompt: group.sharedFolder
          ? 'Start this thread in the shared folder?'
          : `Start this thread in ${startsIn(plans[0]!.plan)}?`,
        details: single.label + '\n\n' + single.description,
      }
    : {
        type: 'choice',
        multiple: true,
        threadPlan: true,
        prompt: group.sharedFolder
          ? 'Which threads should start in the shared folder?'
          : 'Which threads should start? Each says where it runs: in a new worktree on its branch, or in the main checkout with no worktree.',
        options,
      };

  const ask = askUserTools().tools[ASK_USER]!;
  const parsed = ask.spec.parse({questions: [question]});
  if (!parsed.ok) return fail(parsed.error);
  const auth = await ctx.authorizeTool(ask, parsed.input, ASK_USER);
  if ('refused' in auth) return fail(auth.refused.reason);
  const action = auth.approved;
  const answer =
    action?.kind === 'question' && !action.skipped ? action.answers?.[0] : null;

  const selected = new Set(answer?.choices);
  const results: string[] = [];
  let started = 0;

  for (const {plan: p, option} of plans) {
    if (!(single ? answer?.yes === true : selected.has(option.label))) continue;
    if (ctx.signal.aborted) break;

    try {
      // The selection is consent for this exact proposal. Still run app rules and middleware,
      // including any deny added while the card was open, without asking for a second card.
      const proposal: Proposal = {domain: 'thread', ...p};
      const authorization = await ctx.authorizeTool(
        {
          ...tool,
          policy: {
            ...tool.policy,
            approval: async () => ({
              decision: 'allow',
              noRemember: true,
              action: {kind: 'app', proposal},
            }),
          },
        },
        {
          action: 'start',
          title: p.title,
          branch: p.newWorktree?.branch,
          prompt: p.prompt,
        },
        APP_TOOLS.thread,
      );

      if ('refused' in authorization)
        throw new Error(authorization.refused.reason);
      if (
        authorization.approved?.kind !== 'app' ||
        authorization.approved.proposal !== proposal ||
        ctx.signal.aborted ||
        host.orchestration?.()?.groupId !== group.groupId
      )
        throw new Error('The selected start is no longer authorized.');
      results.push(await host.start(proposal));
      started++;
    } catch (err) {
      results.push(p.title + ': ' + (err as Error).message);
    }
  }

  if (!started && results.length) return fail(results.join('\n'));

  return ok(
    results.join('\n') || 'No threads started.',
    'Started ' + started + ' threads',
  );
}
