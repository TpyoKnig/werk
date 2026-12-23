import type {LocalApi, RunningWork} from '@n8n-werk/protocol/host-api/ipc';

const REFRESH_MS = 2000;

/** Tells what a restart would cut short, now and as it changes, until the returned function is called. */
export function watchRunningWork(
  local: LocalApi,
  onWork: (work: RunningWork | null) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const look = async () => {
    const work = await local.updateRunningWork().catch(() => null);
    if (stopped) return;
    onWork(work);
    timer = setTimeout(() => void look(), REFRESH_MS);
  };

  void look();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
