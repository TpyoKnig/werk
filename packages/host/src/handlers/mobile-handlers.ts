import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {DESKTOP_ONLY} from '../env';
import type {MobileAccess} from '../http/mobile-access';

/** Settings → Mobile. Only the desktop app has it, so other hosts refuse. */
export function mobileHandlers(
  ctx: Pick<AppContext, 'mobile'>,
): Pick<
  Handlers,
  | 'mobileAccess'
  | 'setMobileAccess'
  | 'startMobilePairing'
  | 'stopMobilePairing'
  | 'revokeMobileDevice'
> {
  const mobile = (): MobileAccess => {
    if (!ctx.mobile) throw new Error(DESKTOP_ONLY);

    return ctx.mobile;
  };

  return {
    mobileAccess: () => mobile().state,
    setMobileAccess: update => mobile().set(update),
    startMobilePairing: () => mobile().pair(),
    stopMobilePairing: () => mobile().stopPairing(),
    revokeMobileDevice: id => mobile().revoke(id),
  };
}
