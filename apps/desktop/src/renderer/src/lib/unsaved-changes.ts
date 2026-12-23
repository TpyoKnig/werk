/** Holds back a navigation; returns true when it took `proceed` to run later. */
type LeaveBlocker = (proceed: () => void) => boolean;

let blocker: LeaveBlocker | undefined;

/** Registers the page that can hold back leaving it. Returns the unregister function. */
export function blockLeave(block: LeaveBlocker) {
  blocker = block;

  return () => {
    if (blocker === block) blocker = undefined;
  };
}

export const leaveBlocked = (proceed: () => void) =>
  blocker?.(proceed) ?? false;
