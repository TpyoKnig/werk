import type {AppContext} from '../app-context';

export function projectsEnabled(ctx: Pick<AppContext, 'settings'>): boolean {
  return ctx.settings?.featureFlag?.('projects') ?? false;
}

export function requireProjects(ctx: Pick<AppContext, 'settings'>): void {
  if (!projectsEnabled(ctx)) {
    throw new Error(
      'Projects is turned off. Enable it in Settings → Feature flags.',
    );
  }
}
