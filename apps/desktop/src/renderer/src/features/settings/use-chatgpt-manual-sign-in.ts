import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {completeSignIn, SIGN_IN_ANSWER_LOST} from '@/lib/subscription-sign-in';

export interface ManualChatGptPending {
  sessionId: string;
  authorizeUrl: string;
  retried: boolean;
}

const isRecoverableCallbackError = (message: string) =>
  message === SIGN_IN_ANSWER_LOST ||
  message.includes('Paste the full callback URL') ||
  message.includes('does not match the current sign-in session');

/**
 * Manages the two-step ChatGPT subscription sign-in for remote/web hosts where the
 * 127.0.0.1 callback cannot reach the server directly.
 */
export function useChatGptManualSignIn({
  credentialId,
  onConnected,
}: {
  credentialId?: string;
  onConnected: (settings: AppSettings) => void;
}) {
  const [pending, setPending] = useState<ManualChatGptPending | null>(null);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  /** Ends the wait for a pasted callback URL's answer when its sign-in is put away. */
  const completingRef = useRef<AbortController | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const onConnectedRef = useRef(onConnected);

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      completingRef.current?.abort();
      const activeId = sessionIdRef.current;

      if (activeId) {
        sessionIdRef.current = null;
        void host.cancelChatGptSignIn(activeId).catch(() => {});
      }
    };
  }, []);

  const openAuthTab = (url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const cancel = useCallback(async () => {
    attemptRef.current += 1;
    completingRef.current?.abort();
    const activeId = sessionIdRef.current;
    sessionIdRef.current = null;
    setPending(null);
    setCallbackUrl('');
    setBusy(false);
    setError(null);

    if (activeId) {
      await host.cancelChatGptSignIn(activeId).catch(() => {});
    }
  }, []);

  const start = useCallback(async () => {
    const attempt = ++attemptRef.current;
    setBusy(true);
    setError(null);

    try {
      const prevId = sessionIdRef.current;

      if (prevId) {
        completingRef.current?.abort();
        sessionIdRef.current = null;
        void host.cancelChatGptSignIn(prevId).catch(() => {});
      }

      const started = await host.startChatGptSignIn(credentialId);

      if (!mountedRef.current || attemptRef.current !== attempt) {
        void host.cancelChatGptSignIn(started.sessionId).catch(() => {});

        return false;
      }

      sessionIdRef.current = started.sessionId;
      setPending({
        sessionId: started.sessionId,
        authorizeUrl: started.authorizeUrl,
        retried: false,
      });

      setCallbackUrl('');
      openAuthTab(started.authorizeUrl);

      return true;
    } catch (err) {
      if (mountedRef.current && attemptRef.current === attempt) {
        setError(ipcErrorMessage(err));
      }

      return false;
    } finally {
      if (mountedRef.current && attemptRef.current === attempt) setBusy(false);
    }
  }, [credentialId]);

  const complete = useCallback(async () => {
    const activeId = sessionIdRef.current;
    const trimmed = callbackUrl.trim();
    if (!activeId || !trimmed || !pending) return false;

    setBusy(true);
    setError(null);
    const completing = new AbortController();
    completingRef.current = completing;

    try {
      const result = await completeSignIn(
        {sessionId: activeId, authorizeUrl: pending.authorizeUrl},
        () => host.completeChatGptSignIn(activeId, trimmed),
        completing.signal,
      );

      if (!mountedRef.current || sessionIdRef.current !== activeId) {
        return false;
      }

      if (result.status === 'retry') {
        sessionIdRef.current = result.sessionId;
        setPending({
          sessionId: result.sessionId,
          authorizeUrl: result.authorizeUrl,
          retried: true,
        });

        setCallbackUrl('');
        openAuthTab(result.authorizeUrl);

        return false;
      }

      sessionIdRef.current = null;
      setPending(null);
      setCallbackUrl('');
      onConnectedRef.current(result.settings);

      return true;
    } catch (err) {
      // Put away while its answer was out: there's nothing left to say about it.
      if (!mountedRef.current || completing.signal.aborted) return false;
      const message = ipcErrorMessage(err);
      setError(message);

      if (!isRecoverableCallbackError(message)) {
        sessionIdRef.current = null;
        setPending(null);
        setCallbackUrl('');
      }

      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [callbackUrl, pending]);

  return {
    pending,
    callbackUrl,
    setCallbackUrl,
    busy,
    error,
    setError,
    active: pending !== null || busy,
    start,
    complete,
    cancel,
  };
}
