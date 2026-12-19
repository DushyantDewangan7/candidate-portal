import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, toApiError } from './api';

export interface Loaded<T> {
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  /** Time of the last successful load (ms since epoch). */
  at: number | null;
  reload: () => void;
}

/**
 * Runs `fn` now and then every `ms` milliseconds (null = once). Keeps the last good data if a
 * later poll fails, never overlaps calls, and slows down while the tab is hidden.
 */
export function usePoll<T>(fn: () => Promise<T>, ms: number | null, deps: readonly unknown[] = []): Loaded<T> {
  const [state, setState] = useState<{ data: T | undefined; error: ApiError | null; loading: boolean; at: number | null }>({
    data: undefined,
    error: null,
    loading: true,
    at: null,
  });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const ctrl = { stopped: false };
    setState((s) => ({ ...s, loading: true }));
    const run = async () => {
      try {
        const data = await fnRef.current();
        if (alive) setState({ data, error: null, loading: false, at: Date.now() });
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        if (alive) setState((s) => ({ data: s.data, error: toApiError(e), loading: false, at: s.at }));
      }
      if (alive && ms && !ctrl.stopped) {
        timer = window.setTimeout(run, document.hidden ? ms * 4 : ms);
      }
    };
    run();
    return () => {
      alive = false;
      ctrl.stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, nonce, ...deps]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

/** One-shot load (re-runs when deps change). */
export function useLoad<T>(fn: () => Promise<T>, deps: readonly unknown[] = []): Loaded<T> {
  return usePoll(fn, null, deps);
}

export interface Action<A extends unknown[], R> {
  run: (...args: A) => Promise<R | undefined>;
  busy: boolean;
  error: ApiError | null;
  result: R | undefined;
  reset: () => void;
}

/** A button-driven call: tracks busy, error and the last result. Never throws. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>): Action<A, R> {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [result, setResult] = useState<R | undefined>(undefined);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(async (...args: A) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fnRef.current(...args);
      if (mounted.current) setResult(r);
      return r;
    } catch (e) {
      if (mounted.current) setError(toApiError(e));
      return undefined;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, []);
  const reset = useCallback(() => {
    setError(null);
    setResult(undefined);
  }, []);
  return { run, busy, error, result, reset };
}

/** Re-renders every `ms` (for ticking clocks). */
export function useTick(ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setN((x) => x + 1), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return n;
}
