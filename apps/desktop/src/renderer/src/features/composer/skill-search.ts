import {bareSkillName, type SkillInfo} from '@n8n-werk/protocol';

/** Names starting with the query first, then names containing it, then descriptions mentioning it. */
export function matchSkills(skills: SkillInfo[], query: string): SkillInfo[] {
  const q = query.trim().toLowerCase();

  const rank = (s: SkillInfo) => {
    const name = s.name.toLowerCase();
    if (name.startsWith(q) || bareSkillName(name).startsWith(q)) return 0;
    if (name.includes(q)) return 1;
    if (s.description.toLowerCase().includes(q)) return 2;

    return -1;
  };

  return skills
    .map(s => ({s, r: rank(s)}))
    .filter(x => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.s.name.localeCompare(b.s.name))
    .map(x => x.s);
}
