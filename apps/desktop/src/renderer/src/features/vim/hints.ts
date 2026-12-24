import type {
  ModCommand,
  VimBinding,
  VimCommand,
  VimContext,
  VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

/**
 * What can follow the keys in `pending`, for the hint: the keys still to press and what they do. Contexts are checked
 * most-specific first, matching `matchKeys`, so a shadowed binding from a broader context is never shown beside the
 * one that actually runs. `titleOf` names a command better than its binding does: a mod's, by the title the mod gave it.
 */
export function hintsFor(
  keymap: VimKeymap,
  contexts: readonly VimContext[],
  pending: string,
  titleOf: (id: VimCommand | ModCommand) => string | undefined = () =>
    undefined,
): {keys: string; label: string}[] {
  if (!pending) return [];
  const hints: {keys: string; label: string}[] = [];
  const seen = new Set<string>();
  const bindings = Object.entries(keymap) as [
    VimCommand | ModCommand,
    VimBinding,
  ][];

  for (const context of contexts)
    for (const [id, binding] of bindings) {
      if (binding.when !== context) continue;

      for (const keys of binding.keys) {
        if (!keys.startsWith(`${pending} `)) continue;
        const rest = keys.slice(pending.length + 1);
        if (seen.has(rest)) continue;
        seen.add(rest);
        hints.push({keys: rest, label: titleOf(id) ?? binding.label});
      }
    }

  return hints;
}
