import {
  APPROVAL_POLICIES,
  type ApprovalPolicy,
  type AppProposal,
  describeProposal,
  type ModelSummary,
  type SettingsRequest,
} from '@n8n-werk/protocol';
import type {
  AppSettings,
  ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {CircleAlertIcon, PaletteIcon} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {
  AlertIcon,
  CheckIcon,
  KeyIcon,
  ShieldIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {type ProposalCardProps, ProposalNote} from '@/components/proposal-card';
import {SettingsCard} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {focusArrived} from '@/lib/focus';
import {host as appHost, local, secretsSavedRemotely} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {capitalize, formatTokens} from '@/lib/model-format';

import {ProviderAvatar} from './provider-avatar';
import {useProviders, useSettings} from './use-settings';

type SettingsProposal = Extract<AppProposal, {domain: 'settings'}>;
type KeyRequest = Extract<
  SettingsRequest,
  {type: 'settings.addCredential' | 'settings.updateCredential'}
>;
type Answer = ProposalCardProps<SettingsProposal>['onAnswer'];

const isKeyRequest = (r: SettingsRequest): r is KeyRequest =>
  r.type === 'settings.addCredential' || r.type === 'settings.updateCredential';

const DOT = {
  good: 'bg-success-ink',
  attention: 'bg-warning-ink',
  quiet: 'bg-muted-ink/50',
} as const;

const modelDetail = (m: ModelSummary, effort = m.effort) =>
  [
    m.providerName,
    `${formatTokens(m.contextWindow)} context`,
    effort && `${capitalize(effort)} effort`,
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * A change to settings the agent proposed: the model, the approval policy, models or API keys. A key is typed
 * into the card and goes straight to this computer's encrypted store; once applied the card shows the result live.
 */
export function SettingsProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<SettingsProposal>) {
  const settings = useSettings();
  const providers = useProviders();
  if (!settings) return null;

  if (status === 'rejected') {
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Declined: {describeProposal(proposal)}
      </ProposalNote>
    );
  }

  if (status === 'approved') {
    if (result?.status === 'error') {
      return (
        <ProposalNote icon={<AlertIcon size={12} />}>
          Didn't apply: {result.summary}
        </ProposalNote>
      );
    }

    if (result?.status === 'running') {
      return (
        <ProposalNote icon={<SpinnerIcon size={12} />}>
          {describeProposal(proposal)}…
        </ProposalNote>
      );
    }

    return (
      <Applied proposal={proposal} settings={settings} providers={providers} />
    );
  }

  const {request} = proposal;

  return isKeyRequest(request) ? (
    <PendingKey
      request={request}
      settings={settings}
      providers={providers}
      onAnswer={onAnswer}
    />
  ) : (
    <PendingChange
      proposal={proposal}
      settings={settings}
      providers={providers}
      onAnswer={onAnswer}
    />
  );
}

const policyTile = (
  <ItemIcon>
    <ShieldIcon size={16} />
  </ItemIcon>
);

const themeTile = (
  <ItemIcon>
    <PaletteIcon size={16} />
  </ItemIcon>
);

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const providerName = (
  providers: ProviderSummary[],
  id: string,
  fallback?: string,
) => providers.find(p => p.id === id)?.name ?? fallback ?? id;

/** A policy change spelled out: from what to what, what the agent will then do, and where it applies. */
function PolicyChange({
  from,
  to,
  scope,
}: {
  from?: ApprovalPolicy;
  to: ApprovalPolicy;
  scope: string;
}) {
  const {detail} = APPROVAL_POLICIES[to];

  return (
    <>
      <p className="type-small font-medium text-ink">
        {from && from !== to && (
          <>
            <span className="text-muted-ink">
              {APPROVAL_POLICIES[from].label}
            </span>
            <span className="text-muted-soft"> → </span>
          </>
        )}
        {APPROVAL_POLICIES[to].label}
      </p>
      <p className="type-caption text-pretty text-muted-ink">
        The agent {detail.charAt(0).toLowerCase()}
        {detail.slice(1)} {scope}
      </p>
    </>
  );
}

/** What a pending change is about, and the button that approves it. */
function pending(
  proposal: SettingsProposal,
  settings: AppSettings,
  providers: ProviderSummary[],
): {
  tile: ReactNode;
  /** A short name for the change, when the full description reads better in the panel. */
  title?: string;
  detail?: ReactNode;
  /** What the change does, in the inset panel under the header. */
  panel?: ReactNode;
  action: string;
  destructive?: boolean;
} {
  const r = proposal.request;
  const model = (id: string) => settings.models.find(m => m.id === id);
  // Small, to sit in the header line like the memory and bot cards' marks.
  const avatar = (id: string, name: string) => (
    <ProviderAvatar
      providerId={id}
      name={name}
      size={18}
      className="rounded-[5px]"
    />
  );

  const policyMark = <ShieldIcon size={14} className="text-muted-ink" />;

  const noKey = (m: ModelSummary | undefined) =>
    m?.keySource === 'missing' && (
      <span className="text-warning-ink"> · No API key yet</span>
    );

  switch (r.type) {
    case 'settings.setPolicy':
      return {
        tile: policyMark,
        title: 'Change approval policy',
        panel: (
          <PolicyChange
            from={settings.policy}
            to={r.policy}
            scope="Every thread, from your next message."
          />
        ),
        action: 'Change',
      };

    case 'settings.setThreadAccess':
      if (!r.policy) break;

      return {
        tile: policyMark,
        title: "Change this thread's approval policy",
        panel: (
          <PolicyChange
            to={r.policy}
            scope="Only this thread, from its next action."
          />
        ),
        action: 'Change',
      };

    case 'settings.selectModel': {
      const m = model(r.modelId);

      return {
        tile: avatar(m?.providerId ?? '', m?.providerName ?? '?'),
        detail: m && (
          <>
            {modelDetail(m, r.effort ?? m.effort)}
            {noKey(m)}
          </>
        ),
        action: 'Switch',
      };
    }

    case 'settings.updateModel': {
      const m = model(r.modelId);

      return {
        tile: avatar(m?.providerId ?? '', m?.providerName ?? '?'),
        detail: m?.name,
        action: 'Change',
      };
    }

    case 'settings.addModels': {
      const first = r.models[0]!;

      if (first.kind === 'custom') {
        const credential = settings.credentials.find(
          c => c.id === first.credentialId,
        );

        return {
          tile: avatar('custom', first.name),
          detail: [
            credential?.name,
            `${formatTokens(first.contextWindow)} context`,
          ]
            .filter(Boolean)
            .join(' · '),
          action: 'Add model',
        };
      }

      const name = providerName(providers, first.providerId);
      const hasKey = settings.credentials.some(
        c => c.providerId === first.providerId && c.hasKey,
      );

      return {
        tile: avatar(first.providerId, name),
        detail: (
          <>
            {name}
            {!hasKey && (
              <span className="text-warning-ink"> · Needs an API key</span>
            )}
          </>
        ),
        action: 'Add model',
      };
    }

    case 'settings.removeModel': {
      const m = model(r.modelId);

      return {
        tile: avatar(m?.providerId ?? '', m?.providerName ?? '?'),
        detail: m?.providerName,
        action: 'Remove',
        destructive: true,
      };
    }

    case 'settings.setTheme':
      return {
        tile: <PaletteIcon size={14} className="text-muted-ink" />,
        detail: 'Every window, straight away',
        action: 'Switch',
      };

    case 'settings.removeCredential': {
      const c = settings.credentials.find(c => c.id === r.credentialId);
      const uses = c
        ? `Used by ${c.modelCount} ${c.modelCount === 1 ? 'model' : 'models'}`
        : undefined;

      return {
        tile: avatar(c?.providerId ?? '', c?.name ?? '?'),
        detail:
          c && c.modelCount > 0
            ? `${uses}. This removes the key, its custom models and model settings.`
            : uses,
        action: 'Remove',
        destructive: true,
      };
    }

    default:
      break;
  }

  return {tile: null, action: 'Approve'};
}

function PendingChange({
  proposal,
  settings,
  providers,
  onAnswer,
}: {
  proposal: SettingsProposal;
  settings: AppSettings;
  providers: ProviderSummary[];
  onAnswer: Answer;
}) {
  const [busy, setBusy] = useState(false);
  const {tile, title, detail, panel, action, destructive} = pending(
    proposal,
    settings,
    providers,
  );

  const answer = async (approved: boolean) => {
    setBusy(true);
    await onAnswer(approved).catch(() => setBusy(false));
  };

  // Laid out like the memory and bot cards: a header line with its mark, the detail under it, then the decision.
  return (
    <div
      {...CARD_TARGET}
      className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
    >
      <div className="flex items-start gap-2 px-4 pt-2.5 pb-1 type-small text-ink">
        {tile && (
          <span className="flex h-5 w-[18px] shrink-0 items-center justify-center">
            {tile}
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="min-w-0 leading-5 font-medium text-pretty">
            {title ?? `${describeProposal(proposal)}?`}
          </span>
          {detail && (
            <span className="type-caption text-pretty text-muted-ink">
              {detail}
            </span>
          )}
        </span>
      </div>
      {panel && (
        <div className="mx-2 mt-1.5 flex flex-col gap-1 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
          {panel}
        </div>
      )}
      <div className="flex items-center justify-end gap-2 px-4 py-2">
        <Button
          size="sm"
          variant="outline"
          {...cardAnswerTarget('reject')}
          onClick={() => void answer(false)}
          disabled={busy}
        >
          Cancel
          <VimKeyHint command="card.reject" />
        </Button>
        <Button
          size="sm"
          variant={destructive ? 'destructive' : 'default'}
          {...cardAnswerTarget('allow')}
          onClick={() => void answer(true)}
          disabled={busy}
        >
          {busy && <SpinnerIcon size={13} />}
          {action}
          <VimKeyHint command="card.allow" />
        </Button>
      </div>
    </div>
  );
}

/** Asks for an API key and saves it on this computer itself; the agent only learns that it was saved. */
function PendingKey({
  request,
  settings,
  providers,
  onAnswer,
}: {
  request: KeyRequest;
  settings: AppSettings;
  providers: ProviderSummary[];
  onAnswer: Answer;
}) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const existing =
    request.type === 'settings.updateCredential'
      ? settings.credentials.find(c => c.id === request.credentialId)
      : undefined;

  const providerId =
    existing?.providerId ??
    (request.type === 'settings.addCredential'
      ? request.credential.providerId
      : '');

  const name =
    existing?.name ??
    (request.type === 'settings.addCredential'
      ? providerName(
          providers,
          providerId,
          request.credential.name || 'Custom endpoint',
        )
      : '');

  // Where the key will be sent, when that isn't the provider's own address.
  const baseURL =
    existing?.baseURL ??
    (request.type === 'settings.addCredential'
      ? request.credential.baseURL
      : undefined);

  const host = baseURL ? hostOf(baseURL) : undefined;

  const save = async () => {
    const apiKey = key.trim();
    if (!apiKey) return;
    setBusy(true);
    setError(null);

    try {
      await appHost.settings(
        request.type === 'settings.addCredential'
          ? {...request, credential: {...request.credential, apiKey}}
          : {
              type: 'settings.updateCredential',
              credentialId: request.credentialId,
              update: {apiKey},
            },
      );

      setKey('');
      await onAnswer(true);
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
    }
  };

  const detail = host
    ? `Sent only to ${host}`
    : existing
      ? 'The new key replaces the saved one'
      : undefined;

  return (
    <div className="w-[480px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <ProviderAvatar
          providerId={providerId}
          name={name}
          size={18}
          className="rounded-[5px]"
        />
        <span className="min-w-0 truncate type-small font-medium text-ink">
          {existing
            ? `Replace your ${name} API key`
            : `Add your ${name} API key`}
        </span>
      </div>

      <form
        className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5"
        onSubmit={e => {
          e.preventDefault();
          void save();
        }}
      >
        {detail && <p className="type-caption text-muted-ink">{detail}</p>}
        <label
          htmlFor="settings-proposal-key"
          className="flex h-9 items-center gap-2.5 rounded-(--radius-control) border border-hairline bg-surface-card/40 px-3 transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
        >
          <span className="sr-only">{name} API key</span>
          <KeyIcon size={13} className="shrink-0 text-muted-ink" />
          <Input
            id="settings-proposal-key"
            type="password"
            className="h-auto flex-1 rounded-none border-0 bg-transparent px-0 py-0 focus-visible:ring-0 dark:bg-transparent"
            value={key}
            onChange={e => setKey(e.target.value)}
            placeholder="Paste your API key"
            autoComplete="off"
            spellCheck={false}
            ref={focusArrived}
            disabled={busy}
          />
        </label>
        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <span className="flex items-center gap-1.5 type-caption text-muted-ink [--text-caption-size:11px]">
          <ShieldIcon size={12} className="shrink-0" />
          <span>
            {local()
              ? 'Encrypted on this computer. The agent never sees it.'
              : `${secretsSavedRemotely()}. The agent never sees it.`}
          </span>
        </span>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-ink"
            onClick={() => void onAnswer(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy || !key.trim()}>
            {busy && <SpinnerIcon size={13} />}
            Save key
          </Button>
        </div>
      </form>
    </div>
  );
}

/** A row showing what an applied change left in place, with a status dot like the settings page's. */
function AppliedRow({
  tile,
  name,
  tone,
  label,
}: {
  tile: ReactNode;
  name: ReactNode;
  tone: keyof typeof DOT;
  label: string;
}) {
  return (
    <ItemRow>
      <ItemMain>
        {tile}
        <ItemText>
          <ItemName>{name}</ItemName>
          <span className="flex min-w-0 items-center gap-1.5 type-caption text-muted-ink [--text-caption-size:11px]">
            <span className={`size-1.5 shrink-0 rounded-full ${DOT[tone]}`} />
            <span className="truncate">{label}</span>
          </span>
        </ItemText>
      </ItemMain>
    </ItemRow>
  );
}

function ModelRow({model, label}: {model: ModelSummary; label: string}) {
  const missing = model.keySource === 'missing';

  return (
    <AppliedRow
      tile={
        <ProviderAvatar
          providerId={model.providerId}
          name={model.providerName}
        />
      }
      name={model.name}
      tone={missing ? 'attention' : 'good'}
      label={missing ? `${label} · Needs an API key` : label}
    />
  );
}

function Applied({
  proposal,
  settings,
  providers,
}: {
  proposal: SettingsProposal;
  settings: AppSettings;
  providers: ProviderSummary[];
}) {
  const r = proposal.request;
  const done = (text: ReactNode) => (
    <ProposalNote icon={<CheckIcon size={12} />}>{text}</ProposalNote>
  );

  const model = (id: string) => settings.models.find(m => m.id === id);
  const gone = (what: string) => done(`${what} is no longer set up`);

  switch (r.type) {
    case 'settings.setPolicy': {
      const {label} = APPROVAL_POLICIES[r.policy];

      return (
        <SettingsCard>
          <AppliedRow
            tile={policyTile}
            name={`Approval policy: ${label}`}
            tone={settings.policy === r.policy ? 'good' : 'quiet'}
            label={
              settings.policy === r.policy
                ? 'Active from your next message'
                : `Since changed to ${APPROVAL_POLICIES[settings.policy].label}`
            }
          />
        </SettingsCard>
      );
    }

    case 'settings.setThreadAccess':
      if (!r.policy) return done(describeProposal(proposal));

      return (
        <SettingsCard>
          <AppliedRow
            tile={policyTile}
            name={`Approval policy: ${APPROVAL_POLICIES[r.policy].label}`}
            tone="good"
            label="This thread, from its next action"
          />
        </SettingsCard>
      );

    case 'settings.selectModel': {
      const m = model(r.modelId);
      if (!m) return gone(proposal.subject ?? 'That model');
      // In a thread, the effort asked for is the thread's own and the model's stays as it was.
      const effort = (r.threadId && r.effort) || m.effort;

      return (
        <SettingsCard>
          <ModelRow
            model={m}
            label={`Now using${effort ? ` · ${capitalize(effort)} effort` : ''}`}
          />
        </SettingsCard>
      );
    }

    case 'settings.updateModel': {
      const m = model(r.modelId);
      if (!m) return gone(proposal.subject ?? 'That model');

      return (
        <SettingsCard>
          <ModelRow
            model={m}
            label={m.effort ? `${capitalize(m.effort)} effort` : 'Updated'}
          />
        </SettingsCard>
      );
    }

    case 'settings.addModels': {
      const added = r.models.flatMap(a => {
        const m = settings.models.find(m =>
          a.kind === 'catalog'
            ? m.id === `${a.providerId}/${a.modelId}`
            : m.source === 'custom' &&
              m.modelId === a.modelId &&
              m.name === a.name,
        );

        return m ? [m] : [];
      });

      if (added.length === 0) return gone(proposal.subject ?? 'That model');

      return (
        <SettingsCard>
          {added.map(m => (
            <ModelRow key={m.id} model={m} label="Enabled" />
          ))}
        </SettingsCard>
      );
    }

    case 'settings.addCredential':

    case 'settings.updateCredential': {
      const c =
        r.type === 'settings.updateCredential'
          ? settings.credentials.find(c => c.id === r.credentialId)
          : settings.credentials
              .filter(c => c.providerId === r.credential.providerId)
              .at(-1);

      if (!c) return gone('That API key');
      const uses = `Used by ${c.modelCount} ${c.modelCount === 1 ? 'model' : 'models'}`;

      return (
        <SettingsCard>
          <AppliedRow
            tile={<ProviderAvatar providerId={c.providerId} name={c.name} />}
            name={`${providerName(providers, c.providerId, c.name)} API key`}
            tone={c.hasKey ? 'good' : 'attention'}
            label={
              c.hasKey
                ? `${local() ? 'Saved on this computer' : secretsSavedRemotely()} · ${uses}`
                : 'No key saved'
            }
          />
        </SettingsCard>
      );
    }

    case 'settings.setTheme': {
      const current = settings.theme === r.theme;

      return (
        <SettingsCard>
          <AppliedRow
            tile={themeTile}
            name={`Theme: ${proposal.subject ?? r.theme}`}
            tone={current ? 'good' : 'quiet'}
            label={current ? 'Now using' : 'Since changed in Settings'}
          />
        </SettingsCard>
      );
    }

    case 'settings.removeModel':
    case 'settings.removeCredential':
      return done(describeProposal(proposal).replace(/^Remove/, 'Removed'));

    default:
      return done(describeProposal(proposal));
  }
}
