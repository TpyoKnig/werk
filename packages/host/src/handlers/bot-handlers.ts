import {generateBotDraft} from '@n8n-werk/core';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';

import type {AppContext} from '../app-context';
import {botActivity, botPace} from '../bots/bot-activity';
import {smallModel} from '../bots/bot-gate';
import {saveBot, usableApps} from '../composition/bots';
import type {Handlers} from '../dispatcher';

type BotHandlers = Pick<
  Handlers,
  | 'listBots'
  | 'saveBot'
  | 'deleteBot'
  | 'moveBot'
  | 'muteBot'
  | 'runBotRoutine'
  | 'draftBot'
  | 'botActivity'
  | 'botPace'
>;

export function botHandlers(
  ctx: Pick<
    AppContext,
    | 'bots'
    | 'botEvents'
    | 'settings'
    | 'catalog'
    | 'mcp'
    | 'threads'
    | 'telemetry'
  >,
): BotHandlers {
  return {
    listBots: async () => {
      const view = await ctx.bots.view();
      ctx.botEvents?.describe(view.bots);

      return view;
    },
    saveBot: async (id, input) => {
      const bot = await saveBot(ctx, id, input);

      if (!id) {
        ctx.telemetry.track('bot_created', {
          has_routines: (input.routines?.length ?? 0) > 0,
          has_triggers: (input.triggers?.length ?? 0) > 0,
          mcp_count: input.mcpServers?.length ?? 0,
          source: 'user',
        });
      }

      return bot;
    },
    deleteBot: id => {
      const res = ctx.bots.delete(id);
      ctx.telemetry.track('bot_interacted', {action: 'deleted'});

      return res;
    },
    moveBot: (id, index, parentId) => ctx.bots.move(id, index, parentId),
    muteBot: (id, muted) => {
      const res = ctx.bots.setMuted(id, muted);
      ctx.telemetry.track('bot_interacted', {
        action: muted ? 'muted' : 'unmuted',
      });

      return res;
    },
    runBotRoutine: (botId, routineId) => {
      ctx.telemetry.track('routine_triggered', {trigger_type: 'schedule'});

      return ctx.bots.runRoutine(botId, routineId);
    },
    draftBot: async need => {
      const draft = await draftBot(ctx, need);
      ctx.telemetry.track('bot_interacted', {action: 'drafted'});

      return draft;
    },
    botActivity: async id => {
      const bot = ctx.bots.all().find(b => b.id === id);
      if (!bot) throw new Error('Bot not found.');

      return botActivity(await ctx.threads.peekEvents(bot.threadId));
    },
    botPace: async id => {
      const bot = ctx.bots.all().find(b => b.id === id);
      if (!bot) throw new Error('Bot not found.');

      return botPace(await ctx.threads.peekEvents(bot.threadId));
    },
  };
}

/** A bot proposed from one sentence about the job, by the small model, for the user to look over before saving. */
async function draftBot(
  ctx: Pick<AppContext, 'settings' | 'catalog' | 'mcp'>,
  need: string,
): Promise<BotInput> {
  const small = smallModel(ctx);
  if (!small) throw new Error('Set up a model first.');
  const {model, providerOptions} = small;

  const apps = usableApps(ctx);
  const draft = await generateBotDraft({model, providerOptions, need, apps});

  return {
    name: draft.name,
    job: draft.job,
    mcpServers: draft.apps,
    // A new bot checks with the user before it changes anything; they can loosen it once they trust it.
    policy: 'ask',
    // It reads freely in its apps and checks before changing anything there, until the user trusts it with more.
    access: Object.fromEntries(draft.apps.map(a => [a, 'ask' as const])),
    routines: draft.routines.map(r => ({...r, enabled: true})),
  };
}
