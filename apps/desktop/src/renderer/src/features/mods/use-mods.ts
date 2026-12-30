import type {
  ModApplyImportResult,
  ModImportPreview,
  ModOpenImportInput,
  ModSettingValue,
  ModsView,
} from '@n8n-werk/protocol/host-api/mods';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';

export interface ModsState {
  view: ModsView | null;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  inspectorOpen: boolean;
  setInspectorOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  selectMod: (id: string | null, open?: boolean) => void;
  refresh: () => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  setWorkspaces: (id: string, workspaceIds: string[] | null) => Promise<void>;
  /** Re-reads the mod from disk and starts it again; resolves to whether it works now. */
  retry: (id: string) => Promise<boolean>;
  approve: (id: string, enable?: boolean) => Promise<void>;
  setGroup: (id: string, groupId: string) => Promise<void>;
  /** Null goes back to the manifest's icon. */
  setIcon: (id: string, icon: string | null) => Promise<void>;
  /** Null goes back to the manifest's name. */
  setName: (id: string, name: string | null) => Promise<void>;
  setSecrets: (
    id: string,
    secrets: Record<string, string>,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  setSettings: (
    id: string,
    settings: Record<string, ModSettingValue | null>,
    workspaceId?: string,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  remove: (id: string) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  createGroup: (name: string) => Promise<void>;
  setGroupEnabled: (id: string, enabled: boolean) => Promise<void>;
  openFolder: (id?: string) => Promise<void>;
  exportMods: (
    modIds: string[],
    includeSettings?: boolean,
  ) => Promise<
    {ok: true; count: number; cancelled: boolean} | {ok: false; error: string}
  >;
  openImport: (
    input?: ModOpenImportInput,
  ) => Promise<
    {ok: true; preview: ModImportPreview | null} | {ok: false; error: string}
  >;
  applyImport: (
    token: string,
    items: Array<{id: string; enable: boolean}>,
  ) => Promise<
    {ok: true; result: ModApplyImportResult} | {ok: false; error: string}
  >;
  discardImport: (token: string) => void;
}

export function useMods(active: boolean): ModsState {
  const [view, setView] = useState<ModsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const seqRef = useRef(0);
  const lastAppliedRef = useRef(0);

  const applyView = useCallback((seq: number, next: ModsView) => {
    if (seq < lastAppliedRef.current) return;
    lastAppliedRef.current = seq;
    setView(next);
    setError(null);
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const initialSeq = ++seqRef.current;

    void host
      .modsList()
      .then(next => {
        if (cancelled) return;
        applyView(initialSeq, next);
      })
      .catch(err => {
        if (cancelled || initialSeq < lastAppliedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    const off = host.onModsChanged(() => {
      const changeSeq = ++seqRef.current;
      void host
        .modsList()
        .then(next => {
          if (cancelled) return;
          applyView(changeSeq, next);
        })
        .catch(() => {});
    });

    return () => {
      cancelled = true;
      off();
    };
  }, [active, applyView]);

  const effectiveSelectedId =
    selectedId && (!view || view.mods.some(m => m.id === selectedId))
      ? selectedId
      : null;

  const effectiveInspectorOpen = Boolean(effectiveSelectedId && inspectorOpen);

  const selectMod = useCallback((id: string | null, open = true) => {
    setSelectedId(id);
    setInspectorOpen(Boolean(id && open));
  }, []);

  const run = useCallback(
    async (op: () => Promise<ModsView>) => {
      const seq = ++seqRef.current;

      try {
        const next = await op();
        applyView(seq, next);
      } catch (err) {
        if (seq >= lastAppliedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [applyView],
  );

  const retry = useCallback(
    async (id: string) => {
      const seq = ++seqRef.current;

      try {
        const next = await host.modsRetry(id);
        applyView(seq, next);

        return !next.mods.some(m => m.id === id && m.status === 'error');
      } catch (err) {
        if (seq >= lastAppliedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }

        return false;
      }
    },
    [applyView],
  );

  const loading = active && view === null && error === null;

  return {
    view,
    loading,
    error,
    selectedId: effectiveSelectedId,
    inspectorOpen: effectiveInspectorOpen,
    setInspectorOpen,
    selectMod,
    refresh: () => run(() => host.modsRefresh()),
    setEnabled: (id, enabled) => run(() => host.modsSetEnabled({id, enabled})),
    setWorkspaces: (id, workspaceIds) =>
      run(() => host.modsSetWorkspaces({id, workspaceIds})),
    retry,
    approve: (id, enable = true) => run(() => host.modsApprove(id, enable)),
    setGroup: (id, groupId) => run(() => host.modsSetGroup({id, groupId})),
    setIcon: (id, icon) => run(() => host.modsSetIcon({id, icon})),
    setName: (id, name) => run(() => host.modsSetName({id, name})),
    setSecrets: async (id, secrets) => {
      const seq = ++seqRef.current;

      try {
        const next = await host.modsSetSecrets({id, secrets});
        applyView(seq, next);

        return {ok: true as const};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (seq >= lastAppliedRef.current) setError(message);

        return {ok: false as const, error: message};
      }
    },
    setSettings: async (id, settings, workspaceId) => {
      const seq = ++seqRef.current;

      try {
        const next = await host.modsSetSettings({
          id,
          settings,
          ...(workspaceId ? {workspaceId} : {}),
        });

        applyView(seq, next);

        return {ok: true as const};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (seq >= lastAppliedRef.current) setError(message);

        return {ok: false as const, error: message};
      }
    },
    remove: id => run(() => host.modsRemove(id)),
    setPaused: paused => run(() => host.modsSetPaused(paused)),
    createGroup: name => run(() => host.modsCreateGroup({name})),
    setGroupEnabled: (id, enabled) =>
      run(() => host.modsSetGroupEnabled({id, enabled})),
    openFolder: async id => {
      await host.modsOpenFolder(id);
    },
    exportMods: async (modIds, includeSettings = false) => {
      try {
        const res = await host.modsExport({modIds, includeSettings});
        setError(null);

        return {
          ok: true as const,
          count: res.count,
          cancelled: res.path === null,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        return {ok: false as const, error: message};
      }
    },
    openImport: async input => {
      try {
        const preview = await host.modsOpenImport(input);
        setError(null);

        return {ok: true as const, preview};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);

        return {ok: false as const, error: message};
      }
    },
    applyImport: async (token, items) => {
      const seq = ++seqRef.current;

      try {
        const result = await host.modsApplyImport({token, items});
        applyView(seq, result.view);

        return {ok: true as const, result};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        return {ok: false as const, error: message};
      }
    },
    discardImport: token => {
      void host.modsDiscardImport(token).catch(() => {});
    },
  };
}
