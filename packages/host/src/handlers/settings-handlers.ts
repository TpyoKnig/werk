import {randomUUID} from 'node:crypto';

import {
  BIFROST_DOC_URL,
  BIFROST_PROVIDER_ID,
  ChatGptCallbackInputError,
  type ChatGptManualSignInSession,
  type ChatGptOAuth,
  chatGptOAuthSchema,
  chatgptSignIn,
  completeChatGptManualSignIn,
  startChatGptManualSignIn,
  type ClaudeCliAuth,
  claudeCliAuthSchema,
  ClaudeCliError,
  claudeCliRefresh,
  claudeCliVersionInfo,
  claudeSignIn,
  discoverBifrostModels,
  discoverChatGptSubscriptionModels,
  discoverClaudeSubscriptionModels,
  detectLocalProviders,
  discoverOpenAICompatibleModels,
  inspectClaudeCliSession,
  isLocalProvider,
  listProviders,
  localProviderDef,
  minimalReasoning,
  resolveModel,
  testModelConnection,
  updateClaudeCli,
} from '@n8n-werk/core';
import type {SettingsRequest} from '@n8n-werk/protocol';
import type {
  AppSettings,
  ChatGptSignInCompleteResult,
  ClaudeSignInStart,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {onOwnMachine} from '../env';
import {logger} from '../log';
import {
  applySettings,
  type SettingsDeps,
  startCredentialCheck,
} from '../settings-apply';
import {
  isChatGptSubscriptionModel,
  PRESET_PROVIDERS,
} from '../stores/settings-store';

type SettingsHandlers = Pick<
  Handlers,
  | 'getSettings'
  | 'updateSettings'
  | 'getCatalog'
  | 'refreshCatalog'
  | 'getProviders'
  | 'detectLocalProviders'
  | 'addCredential'
  | 'updateCredential'
  | 'removeCredential'
  | 'testCredential'
  | 'subscriptionCliStatus'
  | 'claudeCliVersion'
  | 'updateClaudeCli'
  | 'signInSubscription'
  | 'cancelSubscriptionSignIn'
  | 'startChatGptSignIn'
  | 'completeChatGptSignIn'
  | 'cancelChatGptSignIn'
  | 'startClaudeSignIn'
  | 'completeClaudeSignIn'
  | 'checkSubscriptionSignIn'
  | 'discoverCredentialModels'
  | 'testModelKey'
  | 'addModels'
  | 'updateModel'
  | 'removeModel'
  | 'selectModel'
  | 'settings'
>;

const log = logger('settings');

const SIGN_IN_EXPIRED =
  'This sign-in request has expired. Start a new connection.';

/** A ChatGPT sign-in waiting for the callback URL its page ends on. */
interface ManualChatGptSignIn {
  session: ChatGptManualSignInSession;
  credentialId?: string;
  controller: AbortController;
  /** The pasted callback being exchanged. A call that arrives meanwhile gets its answer. */
  completing?: Promise<ChatGptSignInCompleteResult>;
  /** How it ended, kept for a client whose answer was lost on the way. */
  ended?: {error?: string};
}

/** A Claude sign-in waiting for the code Claude Code's page shows. */
interface ClaudeCodeSignIn {
  sessionId: string;
  authorizeUrl: string;
  /** Hands Claude Code the code; absent once it has one. */
  submit?: (code: string) => void;
  /** Settles once Claude Code has signed in and the connection is saved, for every call waiting on it. */
  outcome: Promise<AppSettings>;
  ended?: {error?: string};
}

export function settingsHandlers(
  ctx: SettingsDeps &
    Pick<
      AppContext,
      | 'env'
      | 'syncFromDisk'
      | 'refreshCatalog'
      | 'cloudChanged'
      | 'broadcastWorkspace'
    > &
    Partial<Pick<AppContext, 'mods'>>,
): SettingsHandlers {
  const {settings, store} = ctx;
  const {activeSignIns} = settings;
  let inFlightClaudeCliUpdate: ReturnType<typeof updateClaudeCli> | undefined;
  const pendingManualChatGpt = new Map<string, ManualChatGptSignIn>();
  /** One at a time: they share the folder Claude Code keeps the sign-in in. */
  let claudeCodeSignIn: ClaudeCodeSignIn | undefined;

  const pruneManualChatGpt = () => {
    const now = Date.now();

    for (const [id, entry] of pendingManualChatGpt) {
      if (now > entry.session.expiresAt) {
        entry.controller.abort();
        pendingManualChatGpt.delete(id);
      }
    }

    while (pendingManualChatGpt.size > 16) {
      const oldest = pendingManualChatGpt.keys().next().value;
      if (!oldest) break;
      pendingManualChatGpt.get(oldest)?.controller.abort();
      pendingManualChatGpt.delete(oldest);
    }
  };

  const publicSettings = () => settings.toPublic(ctx.catalog);

  const saveChatGptSubscription = (
    auth: ChatGptOAuth,
    credentialId?: string,
  ) => {
    const id = settings.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: auth.email,
      secretJson: JSON.stringify(auth),
      credentialId,
    });

    if (!credentialId) {
      ctx.telemetry?.track('provider_connected', {
        provider: 'openai',
        billing: 'plan',
        source: 'user',
      });
    }

    ctx.threads.invalidateAll();
    startCredentialCheck(ctx, id);
    ctx.broadcastSession(false);
    ctx.broadcastSettings();

    return publicSettings();
  };

  /** Exchanges the pasted callback and saves the connection, leaving how it ended for a client that asks later. */
  const completeChatGpt = async (
    entry: ManualChatGptSignIn,
    callbackUrl: string,
  ): Promise<ChatGptSignInCompleteResult> => {
    if (entry.credentialId) {
      settings.refresh();
      settings.assertSubscriptionReconnectTarget(
        entry.credentialId,
        'openai',
        'chatgpt-subscription',
      );
    }

    try {
      const result = await completeChatGptManualSignIn({
        session: entry.session,
        callbackUrl,
        signal: entry.controller.signal,
      });

      if (result.kind === 'retry') {
        entry.session = result.session;

        return {
          status: 'retry',
          sessionId: result.session.sessionId,
          authorizeUrl: result.session.authorizeUrl,
        };
      }

      if (entry.controller.signal.aborted) {
        throw new Error('ChatGPT sign-in was canceled.');
      }

      const connected = saveChatGptSubscription(
        result.auth,
        entry.credentialId,
      );

      entry.ended = {};

      return {status: 'connected', settings: connected};
    } catch (error) {
      // A mistyped callback leaves the sign-in waiting for the right one.
      if (!(error instanceof ChatGptCallbackInputError)) {
        entry.ended = {
          error: error instanceof Error ? error.message : String(error),
        };
      }

      throw error;
    }
  };

  const saveClaudeSubscription = (
    auth: ClaudeCliAuth,
    credentialId?: string,
  ) => {
    const id = settings.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: auth.email,
      accountPlan: auth.plan,
      secretJson: JSON.stringify(auth),
      credentialId,
    });

    if (!credentialId) {
      ctx.telemetry?.track('provider_connected', {
        provider: 'anthropic',
        billing: 'plan',
        source: 'user',
      });
    }

    ctx.threads.invalidateAll();
    startCredentialCheck(ctx, id);
    ctx.broadcastSession(false);
    ctx.broadcastSettings();

    return publicSettings();
  };

  /** The UI shows a short message when a Claude sign-in fails; what Claude Code printed goes to the log in full. */
  const loggingFailure = (signIn: Promise<ClaudeCliAuth>) =>
    signIn.catch((err: unknown) => {
      if (err instanceof ClaudeCliError)
        log.warn(
          `Claude sign-in: ${err.problem}${err.detail ? `\n${err.detail}` : ''}`,
        );
      throw err;
    });

  const catalogList = () => {
    const ids = new Set<string>(PRESET_PROVIDERS);
    for (const c of settings.credentials) ids.add(c.providerId);

    return [...ids].flatMap(id => {
      const p = ctx.catalog[id];
      if (!p) return [];
      const models = p.models.map(
        ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
          id,
          name,
          contextWindow,
          reasoning,
          cost,
          releaseDate,
          lab,
        }),
      );

      return [{id: p.id, name: p.name, adapter: p.adapter, models}];
    });
  };

  const DEFAULT_VOICE_MODEL_BY_PROVIDER: Record<
    'openai' | 'google' | 'xai',
    string
  > = {
    openai: 'gpt-realtime-2.1',
    google: 'gemini-live-1',
    xai: 'grok-voice-2.0',
  };

  const resolveVoiceModelInfo = (
    voiceModelId: string | null | undefined,
    availableProviders: readonly ('openai' | 'google' | 'xai')[] | undefined,
  ): {provider: string; model: string; is_default_model: boolean} => {
    if (voiceModelId) {
      const slash = voiceModelId.indexOf('/');

      if (slash > 0) {
        return {
          provider: voiceModelId.slice(0, slash),
          model: voiceModelId.slice(slash + 1),
          is_default_model: false,
        };
      }

      return {
        provider: 'unknown',
        model: voiceModelId,
        is_default_model: false,
      };
    }

    const provider = availableProviders?.[0] ?? 'openai';

    return {
      provider,
      model: DEFAULT_VOICE_MODEL_BY_PROVIDER[provider],
      is_default_model: true,
    };
  };

  const apply = (req: SettingsRequest) => {
    applySettings(ctx, req);

    return publicSettings();
  };

  return {
    getSettings() {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return publicSettings();
    },

    settings: apply,

    updateSettings({policy, defaultModelId, ...rest}) {
      // Policy and the default model have their own paths below; everything else goes straight to the store, so a
      // new field in SettingsUpdate is saved without being listed here.
      if (Object.values(rest).some(v => v !== undefined)) {
        const prevFlags = rest.featureFlags
          ? {...settings.featureFlags}
          : undefined;

        const prevVoice =
          rest.voiceModelId !== undefined
            ? (() => {
                const pub = publicSettings();

                return resolveVoiceModelInfo(
                  pub.voiceModelId,
                  pub.voiceAvailableProviders,
                );
              })()
            : undefined;

        settings.update(rest);

        if (rest.telemetryEnabled !== undefined) {
          ctx.telemetry?.setEnabled(settings.telemetryEnabled);
        }

        if (prevFlags) {
          const nextFlags = settings.featureFlags;
          ctx.telemetry?.setSuperProperties({feature_flags: nextFlags});

          for (const [flag, enabled] of Object.entries(nextFlags)) {
            if (prevFlags[flag as keyof typeof prevFlags] !== enabled) {
              ctx.telemetry?.track('feature_flag_changed', {flag, enabled});

              if (flag === 'voiceControl') {
                const pub = publicSettings();
                const voice = resolveVoiceModelInfo(
                  pub.voiceModelId,
                  pub.voiceAvailableProviders,
                );

                ctx.telemetry?.track('voice_mode_toggled', {
                  enabled,
                  ...voice,
                  input_mode: pub.voiceInputMode,
                  spoken_replies: pub.voiceSpokenReplies,
                });
              }
            }
          }

          if (prevFlags.mods !== nextFlags.mods && ctx.mods) {
            void (nextFlags.mods ? ctx.mods.start() : ctx.mods.stop()).catch(
              () => {},
            );
          }
        }

        if (rest.voiceModelId !== undefined) {
          const pub = publicSettings();
          const nextVoice = resolveVoiceModelInfo(
            pub.voiceModelId,
            pub.voiceAvailableProviders,
          );

          if (
            !prevVoice ||
            prevVoice.provider !== nextVoice.provider ||
            prevVoice.model !== nextVoice.model
          ) {
            ctx.telemetry?.track('voice_model_changed', {
              provider: nextVoice.provider,
              model: nextVoice.model,
              ...(prevVoice
                ? {
                    previous_provider: prevVoice.provider,
                    previous_model: prevVoice.model,
                  }
                : {}),
            });
          }
        }

        // Sessions build their subagent tool and memory, and their models, when they're created.
        ctx.threads.invalidateAll();
        // Where threads can run follows the cloud flag and its connection: the sidebar and composer read it.
        ctx.broadcastSession(ctx.cloudChanged());
        ctx.broadcastWorkspace();
        ctx.broadcastSettings();
      }

      if (policy !== undefined)
        applySettings(ctx, {type: 'settings.setPolicy', policy});
      if (defaultModelId !== undefined)
        applySettings(ctx, {
          type: 'settings.selectModel',
          modelId: defaultModelId,
        });

      return publicSettings();
    },

    // Preset providers, plus any provider the user has a credential for, can have models added from the catalog.
    async getCatalog() {
      await ctx.refreshCatalog();

      return catalogList();
    },

    async refreshCatalog() {
      await ctx.refreshCatalog({force: true});

      return catalogList();
    },

    async getProviders() {
      await ctx.refreshCatalog();

      return listProviders(ctx.catalog).map(
        ({id, name, adapter, baseURL, env}) => ({
          id,
          name,
          adapter,
          baseURL,
          envKey: env[0],
          modelCount: ctx.catalog[id]?.models.length ?? 0,
          docUrl:
            ctx.catalog[id]?.docUrl ??
            localProviderDef(id)?.docUrl ??
            (id === BIFROST_PROVIDER_ID ? BIFROST_DOC_URL : undefined),
          ...(isLocalProvider(id) ? {local: true} : {}),
        }),
      );
    },

    async detectLocalProviders() {
      if (ctx.env.cloudOnly) return [];
      await ctx.refreshCatalog();

      return detectLocalProviders(ctx.catalog);
    },

    addCredential: credential =>
      apply({type: 'settings.addCredential', credential}),
    updateCredential: (credentialId, update) =>
      apply({type: 'settings.updateCredential', credentialId, update}),
    removeCredential: credentialId =>
      apply({type: 'settings.removeCredential', credentialId}),
    testCredential(credentialId) {
      settings.refresh();
      if (!settings.credentials.some(c => c.id === credentialId))
        throw new Error('Credential not found.');
      startCredentialCheck(ctx, credentialId);

      return publicSettings();
    },
    async subscriptionCliStatus(provider) {
      if (!onOwnMachine(ctx.env) || provider !== 'anthropic') return null;

      return inspectClaudeCliSession();
    },
    async claudeCliVersion() {
      if (!onOwnMachine(ctx.env)) return null;

      return claudeCliVersionInfo();
    },
    async updateClaudeCli(credentialId) {
      if (!onOwnMachine(ctx.env)) {
        throw new Error(
          'Updating Claude Code CLI is only available on the local desktop app.',
        );
      }

      const status = await (inFlightClaudeCliUpdate ??=
        updateClaudeCli().finally(() => {
          inFlightClaudeCliUpdate = undefined;
        }));

      if (!credentialId) return status;

      let modelsRefreshed = false;
      let refreshError: string | undefined;

      try {
        settings.refresh();
        const target = settings.credentialDiscoveryTarget(credentialId);

        if (target?.authKind === 'claude-cli-config' && target.usable) {
          await ctx.refreshCatalog();
          const discovered = await discoverClaudeSubscriptionModels(
            target.configDir,
            ctx.catalog,
            {mode: 'user-config'},
          );

          if (discovered && discovered.length > 0) {
            settings.setSubscriptionModels(
              credentialId,
              discovered,
              target.fingerprint,
            );

            modelsRefreshed = true;
          } else {
            refreshError = 'Could not discover Claude models after updating.';
          }

          ctx.broadcastSession(false);
          ctx.broadcastSettings();
        } else if (
          target?.authKind === 'claude-subscription' &&
          target.usable
        ) {
          const stored = claudeCliAuthSchema.safeParse(
            settings.subscriptionSecret(credentialId),
          ).data;

          if (stored) {
            const refreshed = await claudeCliRefresh(stored);
            const fingerprint = settings.refreshSubscriptionMetadata(
              credentialId,
              {
                accountEmail: refreshed.email,
                accountPlan: refreshed.plan,
                secretJson: JSON.stringify(refreshed),
              },
              target.fingerprint,
            );

            await ctx.refreshCatalog();
            const discovered = await discoverClaudeSubscriptionModels(
              refreshed.configDir,
              ctx.catalog,
            );

            if (fingerprint && discovered && discovered.length > 0) {
              settings.setSubscriptionModels(
                credentialId,
                discovered,
                fingerprint,
              );

              modelsRefreshed = true;
            } else {
              refreshError = 'Could not discover Claude models after updating.';
            }

            ctx.broadcastSession(false);
            ctx.broadcastSettings();
          } else {
            refreshError =
              'Claude subscription credentials are not available on this device.';
          }
        } else {
          refreshError =
            'Claude subscription credentials are not available on this device.';
        }
      } catch (err: unknown) {
        refreshError =
          err instanceof Error
            ? err.message
            : 'Could not refresh Claude models.';

        logger('settings').warn(
          'Claude CLI updated, but model re-discovery failed',
          {err, credentialId},
        );
      }

      return {
        ...status,
        modelsRefreshed,
        ...(refreshError ? {refreshError} : {}),
      };
    },
    async signInSubscription(provider, credentialId) {
      // A subscription is one person's: it signs in only on a machine of their own, never on an accounts server.
      if (!onOwnMachine(ctx.env)) {
        throw new Error(
          'Subscription sign-in is only available on the local desktop app.',
        );
      }

      if (credentialId) {
        settings.refresh();
        settings.assertSubscriptionReconnectTarget(
          credentialId,
          provider,
          provider === 'anthropic'
            ? 'claude-subscription'
            : 'chatgpt-subscription',
        );
      }

      activeSignIns.get(provider)?.abort();
      const controller = new AbortController();
      activeSignIns.set(provider, controller);

      try {
        if (provider === 'anthropic') {
          const previous = credentialId
            ? claudeCliAuthSchema.safeParse(
                settings.subscriptionSecret(credentialId),
              ).data
            : undefined;

          const auth = await loggingFailure(
            claudeSignIn({
              signal: controller.signal,
              previous,
              // Without a desktop there's no browser here to sign in with, so only a session Claude Code already has
              // counts: `startClaudeSignIn` is how a remote client makes one.
              login: Boolean(ctx.env.desktop),
            }),
          );

          if (controller.signal.aborted) {
            throw new Error('Claude sign-in was canceled.');
          }

          return saveClaudeSubscription(auth, credentialId);
        }

        const openUrl = ctx.env.desktop?.openExternal;

        if (!openUrl) {
          throw new Error(
            'ChatGPT sign-in requires the desktop app to open your browser.',
          );
        }

        const previous = credentialId
          ? chatGptOAuthSchema.safeParse(
              settings.subscriptionSecret(credentialId),
            ).data
          : undefined;

        const auth = await chatgptSignIn({
          signal: controller.signal,
          hostId: settings.hostId,
          previous,
          openUrl: url => openUrl(url),
        });

        if (controller.signal.aborted) {
          throw new Error('ChatGPT sign-in was canceled.');
        }

        return saveChatGptSubscription(auth, credentialId);
      } finally {
        if (activeSignIns.get(provider) === controller) {
          activeSignIns.delete(provider);
        }
      }
    },
    cancelSubscriptionSignIn(provider) {
      activeSignIns.get(provider)?.abort();
      activeSignIns.delete(provider);
    },
    startChatGptSignIn(credentialId) {
      pruneManualChatGpt();

      if (credentialId) {
        settings.refresh();
        settings.assertSubscriptionReconnectTarget(
          credentialId,
          'openai',
          'chatgpt-subscription',
        );
      }

      const previous = credentialId
        ? chatGptOAuthSchema.safeParse(
            settings.subscriptionSecret(credentialId),
          ).data
        : undefined;

      const session = startChatGptManualSignIn({
        hostId: settings.hostId,
        previous,
      });

      pendingManualChatGpt.set(session.sessionId, {
        session,
        credentialId,
        controller: new AbortController(),
      });

      return {
        sessionId: session.sessionId,
        authorizeUrl: session.authorizeUrl,
      };
    },
    async completeChatGptSignIn(sessionId, callbackUrl) {
      pruneManualChatGpt();
      const entry = pendingManualChatGpt.get(sessionId);
      if (!entry) throw new Error(SIGN_IN_EXPIRED);

      // The answer to an earlier call was lost on the way, and the callback is sent again.
      if (entry.ended) {
        if (entry.ended.error !== undefined) throw new Error(entry.ended.error);

        return {status: 'connected', settings: publicSettings()};
      }

      entry.completing ??= completeChatGpt(entry, callbackUrl).finally(() => {
        entry.completing = undefined;
      });

      return entry.completing;
    },
    cancelChatGptSignIn(sessionId) {
      const entry = pendingManualChatGpt.get(sessionId);
      if (!entry) return;
      pendingManualChatGpt.delete(sessionId);
      entry.controller.abort();
    },
    startClaudeSignIn(credentialId) {
      // Set only on a host that belongs to one person and has no screen of its own.
      const configDir = ctx.env.claudeConfigDir;

      if (!configDir) {
        throw new Error(
          'Signing in to Claude with a pasted code is only available on a server of your own.',
        );
      }

      if (credentialId) {
        settings.refresh();
        settings.assertSubscriptionReconnectTarget(
          credentialId,
          'anthropic',
          'claude-subscription',
        );
      }

      activeSignIns.get('anthropic')?.abort();
      const controller = new AbortController();
      activeSignIns.set('anthropic', controller);

      const previous = credentialId
        ? claudeCliAuthSchema.safeParse(
            settings.subscriptionSecret(credentialId),
          ).data
        : undefined;

      return new Promise<ClaudeSignInStart>((resolve, reject) => {
        let signIn: ClaudeCodeSignIn | undefined;

        const outcome = loggingFailure(
          claudeSignIn({
            signal: controller.signal,
            previous,
            login: false,
            remote: {
              configDir,
              onPrompt: (authorizeUrl, submit) => {
                const sessionId = randomUUID();
                signIn = {sessionId, authorizeUrl, submit, outcome};
                claudeCodeSignIn = signIn;
                resolve({status: 'code', sessionId, authorizeUrl});
              },
            },
          }),
        )
          .then(auth => {
            if (controller.signal.aborted) {
              throw new Error('Claude sign-in was canceled.');
            }

            return saveClaudeSubscription(auth, credentialId);
          })
          .finally(() => {
            if (activeSignIns.get('anthropic') === controller) {
              activeSignIns.delete('anthropic');
            }

            // Canceled or failed once Claude Code had signed in: no connection shows that sign-in, so it can't stay.
            // A newer sign-in may need it.
            if (!activeSignIns.has('anthropic')) {
              settings.removeUnusedClaudeSignIn();
            }
          });

        outcome.then(
          connected => {
            if (signIn) signIn.ended = {};
            resolve({status: 'connected', settings: connected});
          },
          (error: unknown) => {
            if (signIn) {
              signIn.ended = {
                error: error instanceof Error ? error.message : String(error),
              };
            }

            reject(error);
          },
        );
      });
    },
    async completeClaudeSignIn(sessionId, code) {
      const signIn =
        claudeCodeSignIn?.sessionId === sessionId
          ? claudeCodeSignIn
          : undefined;

      if (!signIn) throw new Error(SIGN_IN_EXPIRED);

      // Absent when the answer to an earlier call was lost and the code is sent again: then only the outcome is still
      // to come, and every call waiting gets it.
      signIn.submit?.(code);
      signIn.submit = undefined;
      await signIn.outcome;

      return publicSettings();
    },
    checkSubscriptionSignIn(sessionId) {
      pruneManualChatGpt();
      const chatGpt = pendingManualChatGpt.get(sessionId);
      const claude =
        claudeCodeSignIn?.sessionId === sessionId
          ? claudeCodeSignIn
          : undefined;

      const ended = (chatGpt ?? claude)?.ended;

      if (ended) {
        return ended.error === undefined
          ? {status: 'connected', settings: publicSettings()}
          : {status: 'failed', error: ended.error};
      }

      if (chatGpt) {
        return chatGpt.completing
          ? {status: 'completing'}
          : {status: 'waiting', authorizeUrl: chatGpt.session.authorizeUrl};
      }

      if (claude) {
        return claude.submit
          ? {status: 'waiting', authorizeUrl: claude.authorizeUrl}
          : {status: 'completing'};
      }

      // Unknown here: canceled, timed out, or begun before the host restarted.
      return {status: 'expired'};
    },
    async discoverCredentialModels(credentialId) {
      settings.refresh();
      const target = settings.credentialDiscoveryTarget(credentialId);
      if (!target) throw new Error('Credential not found.');

      if (target.authKind === 'claude-cli-config') {
        if (!onOwnMachine(ctx.env)) {
          throw new Error(
            'Claude Code configuration discovery is only available on the local desktop app.',
          );
        }

        if (!target.usable) {
          throw new Error(
            'Claude Code configuration credentials are not available on this device.',
          );
        }

        await ctx.refreshCatalog();
        const discovered = await discoverClaudeSubscriptionModels(
          target.configDir,
          ctx.catalog,
          {mode: 'user-config'},
        );

        if (discovered && discovered.length > 0) {
          settings.setSubscriptionModels(
            credentialId,
            discovered,
            target.fingerprint,
          );
        }

        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        const catalogModels = ctx.catalog.anthropic?.models ?? [];
        const savedModels = settings.subscriptionDiscoveredModels(credentialId);
        const savedIds = settings.subscriptionModelIds(credentialId);
        const models =
          discovered && discovered.length > 0
            ? discovered
            : savedModels && savedModels.length > 0
              ? savedModels
              : savedIds && savedIds.length > 0
                ? catalogModels.filter(m => savedIds.includes(m.id))
                : catalogModels;

        return models.map(
          ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            capabilities,
          }) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            ...(capabilities ? {capabilities} : {}),
          }),
        );
      }

      if (target.authKind === 'claude-subscription') {
        if (!onOwnMachine(ctx.env)) {
          throw new Error(
            'Claude subscription discovery is only available on the local desktop app.',
          );
        }

        if (!target.usable) {
          throw new Error(
            'Claude subscription credentials are not available on this device.',
          );
        }

        const stored = claudeCliAuthSchema.safeParse(
          settings.subscriptionSecret(credentialId),
        ).data;

        if (!stored) {
          throw new Error(
            'Claude subscription credentials are not available on this device.',
          );
        }

        const refreshed = await claudeCliRefresh(stored);
        const fingerprint = settings.refreshSubscriptionMetadata(
          credentialId,
          {
            accountEmail: refreshed.email,
            accountPlan: refreshed.plan,
            secretJson: JSON.stringify(refreshed),
          },
          target.fingerprint,
        );

        if (!fingerprint) {
          throw new Error('Credential changed while refreshing. Try again.');
        }

        await ctx.refreshCatalog();
        const discovered = await discoverClaudeSubscriptionModels(
          refreshed.configDir,
          ctx.catalog,
        );

        if (discovered && discovered.length > 0) {
          settings.setSubscriptionModels(credentialId, discovered, fingerprint);
        }

        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        const catalogModels = ctx.catalog.anthropic?.models ?? [];
        const savedModels = settings.subscriptionDiscoveredModels(credentialId);
        const savedIds = settings.subscriptionModelIds(credentialId);
        const models =
          discovered ??
          savedModels ??
          (savedIds
            ? catalogModels.filter(m => savedIds.includes(m.id))
            : catalogModels);

        return models.map(
          ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            capabilities,
          }) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            ...(capabilities ? {capabilities} : {}),
          }),
        );
      }

      if (target.authKind === 'chatgpt-subscription') {
        const probe = settings.credentialProbe(credentialId, ctx.catalog);

        if (probe?.keys.subscription?.kind !== 'chatgpt-oauth') {
          throw new Error(
            'Reconnect your ChatGPT subscription in Settings → Models.',
          );
        }

        const {getAccessToken} = probe.keys.subscription;
        let fingerprint = target.fingerprint;

        await ctx.refreshCatalog();
        const discovered = await discoverChatGptSubscriptionModels(
          async forceRefresh => {
            const token = await getAccessToken(forceRefresh);
            // Renewing the token can change the fingerprint; the models found belong to the one it has now.
            fingerprint =
              settings.credentialDiscoveryTarget(credentialId)?.fingerprint ??
              fingerprint;

            return token;
          },
          ctx.catalog,
        );

        if (discovered && discovered.length > 0) {
          settings.setSubscriptionModels(credentialId, discovered, fingerprint);
        }

        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        const catalogModels = ctx.catalog.openai?.models ?? [];
        const savedIds = settings.subscriptionModelIds(credentialId);
        const filteredCatalog = catalogModels.filter(m =>
          isChatGptSubscriptionModel(m.id),
        );

        const models =
          discovered ??
          (savedIds
            ? catalogModels.filter(m => savedIds.includes(m.id))
            : filteredCatalog.length > 0
              ? filteredCatalog
              : catalogModels);

        return models.map(
          ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            capabilities,
          }) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            ...(capabilities ? {capabilities} : {}),
          }),
        );
      }

      if (target.providerId === BIFROST_PROVIDER_ID) {
        if (!target.baseURL)
          throw new Error('Set a Bifrost gateway URL to discover models.');
        if (!target.apiKey)
          throw new Error('Set a Bifrost virtual key to discover models.');
      } else if (target.adapter === 'openai-compatible') {
        await ctx.refreshCatalog();
        const baseURL =
          target.baseURL ?? ctx.catalog[target.providerId]?.baseURL;

        const catalogModels = ctx.catalog[target.providerId]?.models ?? [];

        const discovered = baseURL
          ? await discoverOpenAICompatibleModels(
              baseURL,
              target.apiKey,
              target.providerId,
              ctx.catalog,
              {providerName: target.name, headers: target.headers},
            )
          : null;

        if (discovered && discovered.length > 0) {
          settings.setDiscoveredModels(
            credentialId,
            discovered,
            target.fingerprint,
          );

          ctx.broadcastSettings();
        }

        const models = discovered ?? catalogModels;

        return models.map(
          ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            capabilities,
          }) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
            ...(capabilities ? {capabilities} : {}),
          }),
        );
      } else {
        return [];
      }

      await ctx.refreshCatalog();
      const models = await discoverBifrostModels(
        target.baseURL,
        target.apiKey,
        ctx.catalog,
        {headers: target.headers},
      );

      settings.setCredentialCheck(credentialId, {
        ok: true,
        fingerprint: target.fingerprint,
        models,
      });

      ctx.broadcastSettings();

      return models.map(
        ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
          id,
          name,
          contextWindow,
          reasoning,
          cost,
          releaseDate,
          lab,
        }),
      );
    },
    async testModelKey(modelId, apiKey) {
      settings.refresh();
      const connection = settings.connection(modelId);
      if (!connection) throw new Error('Model not found.');
      const config = {...connection.config};

      const existingCred = config.credentialId
        ? settings.credentials.find(c => c.id === config.credentialId)
        : undefined;

      if (
        connection.keys.subscription ||
        existingCred?.authKind === 'claude-subscription' ||
        existingCred?.authKind === 'chatgpt-subscription'
      ) {
        throw new Error(
          'Subscription credentials cannot be updated with an API key. Reconnect your subscription or add an API key credential instead.',
        );
      }

      await testModelConnection(
        resolveModel(
          minimalReasoning(config),
          {
            model: apiKey,
            ...(connection.keys.headers
              ? {headers: connection.keys.headers}
              : {}),
          },
          {},
        ),
      );

      // Don't overwrite a connection changed in Settings (or another window) while the test was running.
      settings.refresh();
      const current = settings.connection(modelId);

      if (
        !current ||
        current.config.credentialId !== config.credentialId ||
        current.config.baseURL !== config.baseURL ||
        current.config.adapter !== config.adapter ||
        current.config.modelId !== config.modelId ||
        current.keys.model !== connection.keys.model
      ) {
        throw new Error(
          "The model's connection changed during the test. Try again.",
        );
      }

      if (config.credentialId) {
        settings.updateCredential(config.credentialId, {apiKey});
        if (
          settings.credentials.some(
            c =>
              c.id === config.credentialId &&
              c.providerId === BIFROST_PROVIDER_ID,
          )
        )
          startCredentialCheck(ctx, config.credentialId);
      } else {
        const credentialId = settings.addCredential(
          {
            name: `${config.providerName} key`,
            providerId: config.providerId,
            adapter: config.adapter,
            baseURL: config.baseURL,
            apiKey,
          },
          listProviders(ctx.catalog),
        );

        settings.updateModel(modelId, {credentialId});

        ctx.telemetry?.track('provider_connected', {
          provider: config.providerId,
          billing: 'api',
          source: 'user',
        });
      }

      ctx.threads.invalidateAll();
      // No session broadcast: reloading the transcript would remount the card and lose its inline result.
      ctx.broadcastSettings();

      return publicSettings();
    },
    addModels: models => apply({type: 'settings.addModels', models}),
    updateModel: (modelId, update) =>
      apply({type: 'settings.updateModel', modelId, update}),
    removeModel: modelId => apply({type: 'settings.removeModel', modelId}),
    selectModel: modelId =>
      apply({
        type: 'settings.selectModel',
        modelId,
        ...(store.activeThreadId ? {threadId: store.activeThreadId} : {}),
      }),
  };
}
