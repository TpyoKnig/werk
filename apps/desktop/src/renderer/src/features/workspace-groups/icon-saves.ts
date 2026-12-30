import type {
  WorkspaceGroup,
  WorkspaceIcon,
} from '@n8n-werk/protocol/host-api/types';

type Icon = WorkspaceIcon | null;

const sameIcon = (a: Icon, b: Icon): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.glyph === b.glyph &&
    a.color === b.color &&
    a.image === b.image &&
    Boolean(a.background) === Boolean(b.background));

export interface IconSaves {
  /** Shows an icon at once and saves it; null removes the icon. */
  pick: (icon: Icon) => void;
  /** Takes the project as the host has it now. */
  arrived: (group: WorkspaceGroup) => void;
  /** The icon to show: the last pick until the host has it, then the host's. */
  shown: () => Icon;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Keeps quick picks from undoing each other, e.g. a color and then an icon before the host answers. The next pick builds
 * on `shown`, saves go out one at a time, and picks made during one are saved together as the last of them. `save` gets
 * the project as it is when the save goes out, since it can wait for an earlier one.
 */
export function iconSaves(
  initial: WorkspaceGroup,
  save: (group: WorkspaceGroup, icon: Icon) => Promise<unknown>,
  onError: (err: unknown) => void,
): IconSaves {
  const listeners = new Set<() => void>();
  let group = initial;
  let host: Icon = initial.icon ?? null;
  let draft: {icon: Icon} | null = null;
  let saving = false;
  // What the host can still report from before the last pick: the icon it had, and the ones saved since.
  let earlier: Icon[] = [];

  const drop = () => {
    draft = null;
    earlier = [];
  };

  const changed = () => {
    for (const listener of listeners) listener();
  };

  /** Goes back to the host's icon once it has the pick, or one that another window saved after it. */
  const settle = () => {
    if (!draft || saving) return;
    const {icon} = draft;
    if (sameIcon(host, icon) || !earlier.some(e => sameIcon(e, host))) drop();
  };

  const run = async () => {
    saving = true;

    while (draft) {
      const sent: {icon: Icon} = draft;

      try {
        await save(group, sent.icon);
      } catch (err) {
        // A newer pick replaces the one that failed, so only the last one is reported.
        if (draft === sent) {
          drop();
          onError(err);
        }
      }

      if (draft === sent) break;
      earlier.push(sent.icon);
    }

    saving = false;
    settle();
    changed();
  };

  return {
    pick(icon) {
      if (!draft) earlier = [host];
      else if (!saving) earlier.push(draft.icon);
      draft = {icon};
      changed();
      if (!saving) void run();
    },
    arrived(latest) {
      group = latest;
      host = latest.icon ?? null;
      settle();
      changed();
    },
    shown: () => (draft ? draft.icon : host),
    subscribe(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
}
