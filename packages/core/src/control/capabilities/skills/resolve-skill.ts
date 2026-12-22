import {bareSkillName, type SkillInfo} from '@n8n-werk/protocol';

/**
 * The listed skill `name` refers to. Skills from a plugin or a team's folder may be listed with a namespace
 * (`n8n:create-pr`) that the agent leaves off, or the agent may add one to a skill listed without: after an exact
 * miss, a bare name matches the skills listed as `<namespace>:<name>`, and a namespaced one the skill listed by its
 * bare name. More than one match is an error naming them, so the agent picks.
 */
export function resolveSkill(
  byName: ReadonlyMap<string, SkillInfo>,
  name: string,
): {skill: SkillInfo} | {error: string} {
  const exact = byName.get(name);
  if (exact) return {skill: exact};
  const bare = bareSkillName(name);

  const matches =
    bare === name
      ? [...byName.values()].filter(
          s => s.name.includes(':') && bareSkillName(s.name) === bare,
        )
      : [byName.get(bare)].filter(s => s !== undefined);

  const [only] = matches;
  if (only && matches.length === 1) return {skill: only};
  if (matches.length > 1)
    return {
      error: `"${name}" could be any of: ${matches
        .map(s => s.name)
        .sort()
        .join(', ')}. Pass the full name as listed.`,
    };

  return {
    error: `No skill named "${name}". Skills: ${[...byName.keys()].sort().join(', ') || '(none)'}`,
  };
}
