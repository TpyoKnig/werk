import {useSyncExternalStore} from 'react';

const KEY = 'rokura:accessibility';
const CONTRAST_STYLE_ID = 'accessibility-contrast';
/** Unlayered, so Increase contrast overrides tokens set by unlayered `#user-theme` styles. */
const CONTRAST_CSS = `
:root[data-increased-contrast] {
  --color-prose: var(--color-ink);
  --color-muted: var(--color-ink);
  --color-muted-soft: var(--color-ink);
  --color-hairline-soft: color-mix(in srgb, var(--color-ink) 38%, transparent);
  --color-hairline: color-mix(in srgb, var(--color-ink) 55%, transparent);
  --color-hairline-strong: var(--color-ink);
  --color-input-border: var(--color-ink);
  --color-focus-ring: var(--color-ink);
  --focus-ring-width: 3px;
}

:root[data-increased-contrast] body[data-platform='darwin'] {
  --color-floor: var(--floor-solid);
}

:root[data-increased-contrast].dark [data-slot='switch-thumb']:not([data-checked]) {
  background-color: var(--color-canvas);
}
`;

const defaults = {
  reduceMotion: false,
  increaseContrast: false,
  announceProgress: true,
  screenReader: false,
  showLineCounts: false,
};

type Preferences = typeof defaults;

let preferences = defaults;
let motion: MediaQueryList | undefined;
let contrast: MediaQueryList | undefined;
let contrastStyle: HTMLStyleElement | undefined;
const listeners = new Set<() => void>();

function read(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    const result = {...defaults};

    for (const key of Object.keys(defaults) as (keyof Preferences)[]) {
      if (typeof stored?.[key] === 'boolean') result[key] = stored[key];
    }

    return result;
  } catch {
    return defaults;
  }
}

export function reducedMotion(): boolean {
  return preferences.reduceMotion || Boolean(motion?.matches);
}

export function increasedContrast(): boolean {
  return preferences.increaseContrast || Boolean(contrast?.matches);
}

export function screenReaderEnabled(): boolean {
  return preferences.screenReader;
}

function update(): void {
  const root = document.documentElement;
  root.toggleAttribute('data-reduced-motion', reducedMotion());
  root.toggleAttribute('data-increased-contrast', increasedContrast());
  for (const listener of listeners) listener();
}

function ensureContrastStyle(): void {
  if (contrastStyle || !document.head || !document.createElement) return;
  contrastStyle = document.createElement('style');
  contrastStyle.id = CONTRAST_STYLE_ID;
  contrastStyle.textContent = CONTRAST_CSS;
  document.head.append(contrastStyle);
}

/** Apply preferences before the first frame. Keep all open windows in sync. */
export function applyAccessibility(): void {
  if (motion) return;
  preferences = read();
  ensureContrastStyle();
  motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  contrast = window.matchMedia('(prefers-contrast: more)');
  motion.addEventListener('change', update);
  contrast.addEventListener('change', update);
  window.addEventListener('storage', event => {
    if (event.key !== KEY && event.key !== null) return;
    preferences = read();
    update();
  });

  update();
}

export function setAccessibility(patch: Partial<Preferences>): void {
  preferences = {...preferences, ...patch};

  try {
    localStorage.setItem(KEY, JSON.stringify(preferences));
  } catch {
    // Keep the preference for this session.
  }

  update();
}

export function subscribeAccessibility(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeAccessibility, reducedMotion);
}

export function useIncreasedContrast(): boolean {
  return useSyncExternalStore(subscribeAccessibility, increasedContrast);
}

export function useAccessibility(): Preferences {
  return useSyncExternalStore(subscribeAccessibility, () => preferences);
}
