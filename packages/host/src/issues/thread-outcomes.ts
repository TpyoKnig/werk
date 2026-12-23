import {generateThreadOutcome} from '@n8n-werk/core';
import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import type {ProjectActivity} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {findSecrets} from '../secret-scan';
import type {ThreadMeta} from '../stores/workspace/types';
import {smallThreadModel} from '../thread-model';
import {projectsEnabled} from './projects-flag';

type Outcome = NonNullable<ProjectActivity['outcome']>;

const stopped: Record<TurnStatus, string> = {
  completed: 'Turn completed',
  failed: 'Turn failed',
  cancelled: 'Stopped by request',
  interrupted: 'Turn interrupted',
  'step-limit': 'Step limit reached',
  'context-full': 'Context window full',
};

/** Only the last turn, never raw tool inputs, logs, attachments, reasoning or preceding replies. */
function evidence(events: readonly CoreEvent[], secrets: string[]) {
  const index = events.findLastIndex(e => e.type === 'turn.started');
  const start = events[index];
  if (
    start?.type !== 'turn.started' ||
    (start.intent &&
      // A thread's message is a request like the user's: the brief of the thread that started this one.
      !['resume', 'commit', 'resolve', 'thread'].includes(start.intent.kind))
  )
    return;

  let answer = '';
  let request = start.text;
  let calls = 0;
  let failures = 0;
  let edits = 0;

  for (let i = index + 1; i < events.length; i++) {
    const event = events[i];
    if (event?.type === 'turn.steered' && !event.intent) request = event.text;
    if (event?.type === 'assistant.delta' && answer.length <= 8192)
      answer += event.text.slice(0, 8193);

    if (event?.type === 'tool.finished') {
      answer = '';
      calls++;
      if (!event.ok) failures++;
      edits += event.fileEdits?.length ?? 0;
    }

    if (event?.type !== 'turn.finished') continue;
    if (event.withdrawn || event.errorSource === 'safety') return;
    const {status} = event;

    const clean = (text: string, limit: number) => {
      if (text.length > 8192 || findSecrets(text, secrets).length) return '';

      return text
        .replace(/```[\s\S]*?(?:```|$)|https?:\/\/\S+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, limit);
    };

    const reply = clean(answer, 1400);
    const ask = clean(request, 400);
    const fallback: Outcome = {
      title: stopped[status],
      detail: calls
        ? `Tool calls: ${calls}. Failed: ${failures}. Recorded edits: ${edits}.`
        : 'No tool calls were recorded for this turn.',
      kind: edits ? 'change' : 'other',
    };

    return {
      turn: start.seq,
      reply,
      prompt:
        (ask || reply) &&
        JSON.stringify({ask, reply, status, calls, failures, edits}),
      fallback,
    };
  }
}

async function summarize(
  ctx: AppContext,
  id: string,
  prompt: string,
): Promise<Outcome | null> {
  const small = smallThreadModel(ctx, id);

  return (
    small &&
    generateThreadOutcome({
      model: small.model,
      providerOptions: small.providerOptions,
      evidence: prompt,
    })
  );
}

export function createThreadOutcomes(
  ctx: AppContext,
  generate = summarize,
): (id: string, live?: readonly CoreEvent[]) => void {
  const pending = new Set<string>();

  /** A thread started in its parent's own place is part of the parent's work; one given another place stands alone. */
  function subThread(t: ThreadMeta) {
    const parent = t.startedBy ? ctx.store.thread(t.startedBy) : undefined;

    return Boolean(
      t.startedBy &&
      (!parent ||
        (parent.projectId === t.projectId &&
          parent.worktreeId === t.worktreeId &&
          parent.placement === t.placement)),
    );
  }

  function eligible(t: ThreadMeta) {
    return (
      projectsEnabled(ctx) &&
      !ctx.env.ephemeral &&
      !t.privateTo &&
      !t.reviewOf &&
      !t.automationId &&
      !t.archivedAt &&
      !subThread(t) &&
      !t.unattended &&
      !t.imported &&
      !ctx.cloudHidden(t) &&
      (!t.owner || t.owner.hostId === ctx.store.hostId) &&
      !ctx.bots.ofProject(t.projectId) &&
      !ctx.bots.ofThread(t.id) &&
      ctx.store.project(t.projectId)?.cloud?.setupThreadId !== t.id
    );
  }

  async function request(id: string, live?: readonly CoreEvent[]) {
    const {store, threads} = ctx;
    const meta = store.thread(id);
    if (!meta || meta.catchUp?.outcome || !eligible(meta)) return;
    const turn = meta.catchUp?.turn;
    const key = id + ':' + turn;
    if (pending.has(key)) return;
    pending.add(key);

    function current() {
      store.refresh();
      const t = store.thread(id);

      return (
        t &&
        t.catchUp?.turn === turn &&
        !t.catchUp?.outcome &&
        threads.status(id) === 'idle' &&
        eligible(t)
      );
    }

    try {
      const events = live ?? (await threads.peekEvents(id));
      if (!current()) return;
      const secrets = [
        ...ctx.settings.secretValues(),
        ...(ctx.mcp.secretValues?.() ?? []),
      ];

      const data = evidence(events, secrets);
      if (!data || (turn !== undefined && data.turn !== turn)) return;
      // Don't silently reroute historical messages to an unrelated default provider.
      const allowed =
        ctx.settings.promptSuggestions &&
        (ctx.settings.smallModel ||
          (meta.modelId && ctx.settings.model(meta.modelId)));

      const result =
        allowed && data.prompt
          ? await generate(ctx, id, data.prompt).catch(() => null)
          : null;

      if (!current()) return;
      const outcome =
        result &&
        !findSecrets(JSON.stringify(result), secrets).length &&
        ![result.detail, result.next].some(
          line => line && data.reply.includes(line),
        )
          ? result
          : data.fallback;

      store.updateThread(id, {catchUp: {turn: data.turn, outcome}});
      ctx.events.push('projectCatchUpChanged', {threadId: id});
    } finally {
      pending.delete(key);
    }
  }

  return (id: string, live?: readonly CoreEvent[]) => {
    // The registry publishes idle just after turn.finished. Never block the event stream or drawer.
    queueMicrotask(() => void request(id, live).catch(() => {}));
  };
}
