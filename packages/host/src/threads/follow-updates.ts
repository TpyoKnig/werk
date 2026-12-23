import {isFollowUrl, type McpFollow, McpUpdateCard} from '@n8n-werk/protocol';
import {z} from 'zod';

type Fields = Record<string, unknown>;
type Rule = NonNullable<McpFollow['notices']>[number];
type Snapshot = NonNullable<Rule['snapshot']>;
export type ReadPage = (tool: string, args: Fields) => Promise<unknown>;

const MAX_PAGES = 50;
const scalar = z.union([z.string().min(1), z.number()]);
const rows = z.array(z.record(z.string(), z.unknown()));
export const Reference = z.object({
  id: z.string(),
  rule: z.number().int().nonnegative().optional(),
  value: scalar.optional(),
});
const Display = McpUpdateCard.pick({detail: true, link: true});
export const Notice = Reference.extend({
  message: z.string(),
  display: Display.optional(),
});
export type Notice = z.infer<typeof Notice>;

export function checkSnapshot(snapshot?: Snapshot) {
  if (
    snapshot?.page &&
    Object.hasOwn(snapshot.arguments ?? {}, snapshot.page.before)
  )
    throw new Error('A page cursor cannot replace a fixed lookup argument.');
}

export function checkLookups(f: McpFollow): void {
  for (const {key, snapshot, response} of f.notices ?? []) {
    if (snapshot?.key && !key) throw new Error('Specify a matching event key.');
    checkSnapshot(snapshot);
    if (snapshot?.onMissingDetail && !key)
      throw new Error('A detail lookup requires a matching event key.');
    if (!response) continue;
    if (
      !snapshot ||
      !key ||
      key === '$timestamp' ||
      response.text === key ||
      (snapshot.key && snapshot.key !== key) ||
      Object.hasOwn(snapshot.arguments ?? {}, key)
    )
      throw new Error(
        'A response requires a snapshot with the same lookup key.',
      );
  }
}

function matches(data: Fields, where?: Fields) {
  return Object.entries(where ?? {}).every(
    ([field, value]) => Object.hasOwn(data, field) && data[field] === value,
  );
}

function display(rule: Rule, data: Fields): z.infer<typeof Display> {
  const value = rule.detail && data[rule.detail];
  const url = rule.link && data[rule.link.field];

  return {
    detail: scalar.safeParse(value).success
      ? String(value).slice(0, 4000)
      : undefined,
    link:
      rule.link &&
      typeof url === 'string' &&
      url.length <= 2048 &&
      isFollowUrl(url)
        ? {label: rule.link.label, url}
        : undefined,
  };
}

/** Only the approved rule selects fields. Never persist display text from a push that needs revalidation. */
function project(
  rule: Rule,
  index: number,
  data: Fields,
  event?: {eventId: string; timestamp?: string},
): Notice | undefined {
  const key = event ? rule.key : (rule.snapshot?.key ?? rule.key);
  const value = key === '$timestamp' ? event?.timestamp : key && data[key];
  const parsed = scalar.safeParse(value);
  if (key && !parsed.success) return;

  return {
    id: JSON.stringify([
      index,
      parsed.data ?? (rule.snapshot ? null : event?.eventId),
    ]),
    rule: index,
    value: parsed.data,
    message: rule.label,
    display: rule.response ? undefined : display(rule, data),
  };
}

export function notice(
  f: McpFollow,
  data: Fields,
  eventId: string,
  timestamp?: string,
): Notice | undefined {
  if (!f.notices)
    return {id: eventId, message: JSON.stringify(data).slice(0, 4000)};
  const index = f.notices.findIndex(rule => matches(data, rule.when));
  const rule = f.notices[index];

  return rule && project(rule, index, data, {eventId, timestamp});
}

export async function* items(
  read: ReadPage,
  snapshot: Snapshot,
  lookup?: Fields,
) {
  const {tool, page, where} = snapshot;
  const args = {...snapshot.arguments, ...lookup};
  const seen = new Set<unknown>();
  let input = args;
  let pages = 0;

  for (;;) {
    if (++pages > MAX_PAGES) throw new Error('Too many snapshot pages.');
    const result = z
      .record(z.string(), z.unknown())
      .parse(await read(tool, input));

    for (const row of rows.parse(result[snapshot.rows])) {
      if (matches(row, where) && matches(row, lookup)) yield row;
    }

    if (!page || lookup || result[page.next] == null) return;
    const cursor = scalar.parse(result[page.next]);
    if (seen.has(cursor)) throw new Error('Repeated page cursor.');
    seen.add(cursor);
    input = {...args, [page.before]: cursor};
  }
}

/** Optional enrichment must never suppress a push or borrow another item's detail. */
export async function fillDetail(
  rule: Rule,
  item: Notice,
  read: ReadPage,
): Promise<void> {
  if (
    !rule.snapshot?.onMissingDetail ||
    !rule.key ||
    item.value === undefined ||
    !rule.detail ||
    !item.display ||
    item.display.detail
  )
    return;
  const key = rule.snapshot.key ?? rule.key;

  try {
    for await (const row of items(read, rule.snapshot)) {
      if (row[key] !== item.value) continue;
      const fields = display(rule, row);
      item.display.detail = fields.detail;
      item.display.link ??= fields.link;

      return;
    }
  } catch {
    // Best effort only; keep the original alert if the read is unavailable.
  }
}

/** A response is bound to an item still present in the approved read, not to the occurrence. */
export async function currentItem(
  f: McpFollow,
  ref: z.infer<typeof Reference>,
  read: ReadPage,
): Promise<(z.infer<typeof Display> & {prompt: string}) | undefined> {
  const rule = ref.rule === undefined ? undefined : f.notices?.[ref.rule];
  if (!rule?.response || !rule.snapshot || !rule.key || ref.value === undefined)
    return;

  for await (const row of items(read, rule.snapshot, {[rule.key]: ref.value})) {
    const fields = display(rule, row);

    return {...fields, prompt: fields.detail ?? rule.label};
  }
}

export async function currentNotices(
  f: McpFollow,
  read: ReadPage,
): Promise<Notice[]> {
  const notices: Notice[] = [];
  const pages = new Map<string, Promise<unknown>>();

  const once: ReadPage = (tool, args) => {
    const key = JSON.stringify([tool, args]);
    const result = pages.get(key) ?? read(tool, args);
    pages.set(key, result);

    return result;
  };

  for (const [index, rule] of (f.notices ?? []).entries()) {
    if (!rule.snapshot) continue;

    for await (const row of items(once, rule.snapshot)) {
      const item = project(rule, index, row);
      if (item) notices.push(item);
    }
  }

  return notices;
}
