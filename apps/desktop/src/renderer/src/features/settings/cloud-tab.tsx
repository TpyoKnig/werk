import {API_ROUTES} from '@n8n-werk/protocol/constants';
import type {
  AccountStatus,
  AppSettings,
} from '@n8n-werk/protocol/host-api/types';

import type {Save} from './agent-tab';
import {gitTokenUpdate, shownTokenHost} from './git-token-host';

type CloudMachineSize = 'small' | 'medium' | 'large';
import {
  CheckCircle2Icon,
  CloudOffIcon,
  Loader2Icon,
  LogOutIcon,
  RefreshCwIcon,
} from 'lucide-react';
import {useEffect, useState} from 'react';

import {
  AccountErrorBanner,
  SyncProgressBar,
} from '@/components/account-sync-status';
import {GoogleMark} from '@/components/google-mark';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  accountInitial,
  formatAccountError,
  setAccountStatus,
  useAccountStatus,
} from '@/lib/account';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {markExplicitWebSignOut} from '@/lib/web-session';

const TOKEN_KEY = 'rokura.deviceToken';
interface WebAccount {
  id: string;
  email: string;
  name: string;
}

const SIZES: {value: CloudMachineSize; label: string; hint: string}[] = [
  {value: 'small', label: 'Small', hint: '2 vCPU, 4 GB RAM'},
  {value: 'medium', label: 'Medium', hint: '4 vCPU, 8 GB RAM'},
  {value: 'large', label: 'Large', hint: '8 vCPU, 16 GB RAM'},
];

const PLACEMENTS: {value: 'cloud' | 'local'; label: string}[] = [
  {value: 'cloud', label: 'Cloud sandbox'},
  {value: 'local', label: 'This computer'},
];

function syncStatusLabel(status: AccountStatus): {
  icon: 'synced' | 'syncing' | 'offline' | 'error';
  text: string;
} {
  if (status.syncProgress || status.syncState === 'syncing') {
    return {icon: 'syncing', text: 'Syncing in background…'};
  }

  if (status.syncState === 'offline') {
    return {icon: 'offline', text: 'Offline · will sync when reconnected'};
  }

  if (status.syncState === 'error') {
    return {icon: 'error', text: 'Sync paused · retrying automatically'};
  }

  return {icon: 'synced', text: 'Synced with Cloud'};
}

/**
 * Account & Cloud settings: sign in for cloud sandboxes and automatic background sync,
 * pick default sandbox placement and machine size, and manage your git token and the host it's for.
 */
export function CloudTab({
  settings,
  blurb,
  onSave,
}: {
  settings: AppSettings;
  blurb: string;
  onSave: Save;
}) {
  const isDesktop = Boolean(local());
  const account = useAccountStatus();
  const signedIn = isDesktop ? Boolean(account?.signedIn) : true;
  const daytona = settings.daytona;
  const size = daytona?.machineSize ?? 'medium';
  const placement = daytona?.defaultPlacement ?? 'cloud';
  /** What's typed as the token's host and not saved yet. A token saved meanwhile goes to it. */
  const [typedHost, setTypedHost] = useState<string>();
  const [replacing, setReplacing] = useState(false);
  // Absent from older hosts, which have no token host and refuse one: they aren't shown the row it's typed in.
  const savedHost = daytona?.gitTokenHost;
  /** A token is being entered. Its host is saved with it, so the row has nothing to save by itself. */
  const newToken = !daytona?.hasGitToken || replacing;
  const tokenHost = shownTokenHost(typedHost, savedHost, newToken);

  const saveHost = () =>
    onSave({gitTokenHost: tokenHost}).then(
      () => setTypedHost(undefined),
      // What was typed stays, to be put right.
      (err: unknown) => notify(ipcErrorMessage(err), 'error'),
    );

  return (
    <>
      <SettingsHeader title="Account & Cloud" description={blurb} />
      {isDesktop ? <DesktopAccountSection /> : <WebAccountSection />}
      {signedIn && (
        <>
          <SettingsSection
            title="Cloud sandboxes"
            hint="Where new threads run and the machine size for cloud sandboxes."
          >
            <SettingsCard>
              {isDesktop && (
                <SettingsRow
                  title="New threads run in"
                  description="You can still switch individual threads between this computer and a cloud sandbox."
                >
                  <Select
                    value={placement}
                    onValueChange={value => {
                      if (value === 'local' || value === 'cloud') {
                        void onSave({defaultPlacement: value});
                      }
                    }}
                  >
                    <SelectTrigger className="h-8 w-44">
                      <SelectValue>
                        {PLACEMENTS.find(p => p.value === placement)?.label ??
                          placement}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {PLACEMENTS.map(p => (
                        <SelectItem key={p.value} value={p.value}>
                          {p.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsRow>
              )}
              <SettingsRow
                title="Machine size"
                description="Applied to new cloud sandboxes."
              >
                <Select
                  value={size}
                  onValueChange={value => {
                    if (
                      value === 'small' ||
                      value === 'medium' ||
                      value === 'large'
                    ) {
                      void onSave({machineSize: value});
                    }
                  }}
                >
                  <SelectTrigger className="h-8 w-52">
                    <SelectValue>
                      {SIZES.find(s => s.value === size)?.label ?? size}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {SIZES.map(s => (
                      <SelectItem key={s.value} value={s.value}>
                        <span>{s.label}</span>
                        <span className="ml-2 text-muted-soft">{s.hint}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="Git"
            hint="Used by cloud sandboxes to clone private repositories and push branches."
          >
            <SettingsCard>
              {savedHost !== undefined && (
                <SettingsRow
                  title="Token’s host"
                  description={
                    newToken
                      ? 'Saved with the new token, which is sent to this host only. Leave empty for github.com.'
                      : 'The token is sent to this host only. Repositories elsewhere are cloned without it.'
                  }
                >
                  <div className="flex w-80 max-w-full items-center gap-2 max-md:w-full">
                    <Input
                      autoComplete="off"
                      aria-label="Token’s host"
                      placeholder="github.com"
                      className="h-8 flex-1"
                      value={tokenHost}
                      onChange={e => setTypedHost(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !newToken) void saveHost();
                      }}
                    />
                    <Button
                      size="sm"
                      className="h-8 px-3"
                      disabled={newToken || tokenHost === savedHost}
                      onClick={() => void saveHost()}
                    >
                      Save
                    </Button>
                  </div>
                </SettingsRow>
              )}
              <GitTokenRow
                isSet={Boolean(daytona?.hasGitToken)}
                isDesktop={isDesktop}
                editing={replacing}
                onEditing={setReplacing}
                onSave={value =>
                  onSave(gitTokenUpdate(value, typedHost)).then(() =>
                    setTypedHost(undefined),
                  )
                }
              />
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </>
  );
}

/**
 * Desktop account card:
 * - Signed out: single Google sign-in row.
 * - Signed in: account details, quiet background sync status, and instant Sign out.
 */
function DesktopAccountSection() {
  const status = useAccountStatus();
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<{
    signedIn: boolean;
    message: string;
  } | null>(null);

  if (!status) return null;

  const signedIn = status.signedIn;
  const working = busy || Boolean(status.busy);
  const shownError =
    (localError?.signedIn === signedIn ? localError.message : null) ||
    status.error;

  const setError = (message: string | null) =>
    setLocalError(message ? {signedIn, message} : null);

  const signIn = async () => {
    const api = local();
    if (!api) return;
    setBusy(true);
    setError(null);

    try {
      const next = await api.accountSignIn();
      setAccountStatus(next);
    } catch (err) {
      setError(formatAccountError(err));
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    const api = local();
    if (!api) return;
    setBusy(true);
    setError(null);

    try {
      const next = await api.accountSignOut();
      setAccountStatus(next);
    } catch (err) {
      setError(formatAccountError(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelSignIn = async () => {
    const api = local();
    if (!api) return;

    try {
      const next = await api.accountCancelSignIn();
      setAccountStatus(next);
    } catch (err) {
      setError(formatAccountError(err));
    }
  };

  if (!signedIn) {
    return (
      <SettingsSection
        title="Account"
        hint="Sign in to sync your threads, settings, and bots automatically and unlock cloud sandboxes."
      >
        <SettingsCard>
          <SettingsRow
            title={working ? 'Signing in with Google…' : 'Sign in with Google'}
            description={
              working
                ? 'Finish signing in in your browser. Your local threads stay right here.'
                : status.unexpectedSignOut
                  ? 'Your cloud session expired. Your local work is safe — sign in again to resume cloud sync.'
                  : 'Your existing local threads and settings stay on this computer and sync in the background.'
            }
          >
            {working ? (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 type-caption text-muted-soft">
                  <Loader2Icon size={13} className="animate-spin" />
                  Waiting for browser…
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2.5"
                  onClick={() => void cancelSignIn()}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                className="h-8 gap-2 px-3"
                onClick={() => void signIn()}
              >
                <GoogleMark size={14} />
                Continue with Google
              </Button>
            )}
          </SettingsRow>
          {shownError && (
            <div className="border-t border-hairline-soft py-3.5">
              <AccountErrorBanner error={shownError} />
            </div>
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const syncInfo = syncStatusLabel(status);

  return (
    <SettingsSection
      title="Account"
      hint="Your threads, settings, and bots stay on this computer and sync automatically. Signing out pauses cloud sync and sandboxes without removing local data."
    >
      <SettingsCard>
        <SettingsRow
          icon={
            <span className="flex size-8 items-center justify-center rounded-full border border-hairline bg-floor-hover type-small font-medium text-ink">
              {accountInitial(status.account)}
            </span>
          }
          title={status.account?.name || status.account?.email || 'Signed in'}
          description={
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {status.account?.name && status.account?.email && (
                <span>{status.account.email}</span>
              )}
              <span className="inline-flex items-center gap-1 text-muted-soft">
                {syncInfo.icon === 'syncing' && (
                  <Loader2Icon size={11} className="animate-spin" />
                )}
                {syncInfo.icon === 'synced' && (
                  <CheckCircle2Icon size={11} className="text-ok" />
                )}
                {syncInfo.icon === 'offline' && <CloudOffIcon size={11} />}
                {syncInfo.text}
              </span>
            </span>
          }
        >
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 px-3"
            disabled={working}
            onClick={() => void signOut()}
          >
            {working ? (
              <Loader2Icon size={13} className="animate-spin" />
            ) : (
              <LogOutIcon size={13} />
            )}
            Sign out
          </Button>
        </SettingsRow>
        {status.syncProgress && (
          <div className="border-t border-hairline-soft py-3.5">
            <SyncProgressBar progress={status.syncProgress} />
            <p className="mt-2 type-caption text-muted-soft">
              You can keep working normally. Newer threads sync first, and your
              local copy stays on this computer.
            </p>
          </div>
        )}
        {shownError && (
          <div className="border-t border-hairline-soft py-3.5">
            <AccountErrorBanner error={shownError} />
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Signed-in account info and Sign out button when running in the web client. */
function WebAccountSection() {
  const [account, setAccount] = useState<WebAccount | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let live = true;
    void fetch(API_ROUTES.me, {credentials: 'same-origin'})
      .then(res => (res.ok ? res.json() : null))
      .then((data: {account?: WebAccount} | null) => {
        if (!live) return;
        setAccount(data?.account ?? null);
        setLoaded(true);
      })
      .catch(() => {
        if (live) setLoaded(true);
      });

    return () => {
      live = false;
    };
  }, []);

  if (!loaded || !account) return null;

  const signOut = async () => {
    setSigningOut(true);
    markExplicitWebSignOut();

    try {
      await fetch(API_ROUTES.signOut, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {'content-type': 'application/json'},
      });
    } finally {
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch {
        // Ignore storage errors.
      }

      location.reload();
    }
  };

  return (
    <SettingsSection title="Account" hint="Your signed-in cloud account.">
      <SettingsCard>
        <SettingsRow
          icon={
            <span className="flex size-8 items-center justify-center rounded-full border border-hairline bg-floor-hover type-small font-medium text-ink">
              {accountInitial(account)}
            </span>
          }
          title={signingOut ? 'Signing out' : account.name || account.email}
          description={
            signingOut
              ? 'Ending your session on this browser…'
              : account.name
                ? account.email
                : 'Signed in on this browser.'
          }
        >
          {signingOut ? (
            <span className="inline-flex items-center gap-1.5 type-caption text-muted-soft">
              <Loader2Icon size={13} className="animate-spin" />
              Signing out…
            </span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-3"
              onClick={() => void signOut()}
            >
              <LogOutIcon size={13} />
              Sign out
            </Button>
          )}
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

/** Unified git token row: paste a token or pull GitHub's from your local gh CLI on desktop. */
function GitTokenRow({
  isSet,
  isDesktop,
  editing,
  onEditing: setEditing,
  onSave,
}: {
  isSet: boolean;
  isDesktop: boolean;
  /** The saved token is being replaced. Kept by the tab, which shows the new token's host. */
  editing: boolean;
  onEditing: (editing: boolean) => void;
  onSave: (value: string | null) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [ghBusy, setGhBusy] = useState(false);
  const [ghMsg, setGhMsg] = useState<string | null>(null);

  const save = async () => {
    if (!value.trim()) return;

    try {
      await onSave(value.trim());
    } catch (err) {
      // Refused, as a token is with a host that isn't one: what was typed stays.
      notify(ipcErrorMessage(err), 'error');

      return;
    }

    setValue('');
    setEditing(false);
    setGhMsg(null);
  };

  const syncFromGh = async () => {
    const api = local();
    if (!api) return;
    setGhBusy(true);
    setGhMsg(null);

    try {
      const res = await api.syncGhToken();

      if (res.status === 'synced' || res.status === 'unchanged') {
        setGhMsg('Synced from gh CLI');
      } else {
        setGhMsg('Sign in with gh auth login first');
      }
    } catch (err) {
      setGhMsg(formatAccountError(err));
    } finally {
      setGhBusy(false);
    }
  };

  return (
    <SettingsRow
      title="Git token"
      description={
        ghMsg ?? 'Paste a personal access token or sync from your local gh CLI.'
      }
    >
      {isSet && !editing ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="type-small text-muted-ink">Saved</span>
          {isDesktop && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-3"
              disabled={ghBusy}
              onClick={() => void syncFromGh()}
            >
              {ghBusy ? (
                <Loader2Icon size={12} className="animate-spin" />
              ) : (
                <RefreshCwIcon size={12} />
              )}
              Sync from gh CLI
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-3"
            onClick={() => setEditing(true)}
          >
            Replace
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-8 px-3"
            onClick={() => void onSave(null)}
          >
            Remove
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 max-md:w-full">
          {isDesktop && !editing && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-3"
              disabled={ghBusy}
              onClick={() => void syncFromGh()}
            >
              {ghBusy ? (
                <Loader2Icon size={12} className="animate-spin" />
              ) : (
                <RefreshCwIcon size={12} />
              )}
              Use gh CLI
            </Button>
          )}
          <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
            <Input
              type="password"
              autoComplete="off"
              aria-label="Git token"
              placeholder="ghp_…"
              className="h-8 flex-1"
              value={value}
              onChange={e => setValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void save();

                if (e.key === 'Escape' && isSet) {
                  e.stopPropagation();
                  setEditing(false);
                }
              }}
            />
            <Button
              size="sm"
              className="h-8 px-3"
              disabled={!value.trim()}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        </div>
      )}
    </SettingsRow>
  );
}
