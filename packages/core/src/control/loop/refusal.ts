import {APICallError, RetryError} from 'ai';

import {
  contextOverflow,
  imageDecodeError,
  ModelCallError,
  providerMessage,
  refusalText,
} from './errors.ts';
import {safetyPolicyError} from './safety.ts';

/** Statuses a provider refuses a request's contents with, as opposed to the key, the rate or the provider itself. */
const REFUSED = new Set([400, 413, 415, 422]);

/** Where in the request a provider says the problem is, once `[3]` is written `.3`: "messages.60.content.0.image". */
const CONVERSATION_PATH =
  /\b(messages|input|contents)\.(\d{1,6})((?:\.\w{1,40}){0,20})/;
/** The same as an error's `param`, which may name the whole conversation. */
const CONVERSATION_PARAM = /^(?:messages|input|contents)\b/;
/** How a refusal starts when it's about another part of the request, which no change to the conversation can fix. */
const OTHER_PATH =
  /^(?:tools|functions|system|model|max_(?:output_|completion_)?tokens|temperature|top_[pk]|thinking|reasoning(?:_effort)?|output_config|tool_choice|metadata)\b[\w.[\]]{0,200}\s?:/i;

/**
 * Refusals some providers answer 400 for that are about the account, the model's name or a setting. Not every one there
 * is: those missed are tried as something in the history once, and that is taken back when it doesn't help.
 */
const ACCOUNT =
  /credit balance|billing|insufficient (?:credits|funds)|quota|spend(?:ing)? limit|api[ _]key|\borganization\b|user location|(?:valid|unknown|invalid) model|\bmodel\b.{0,80}\b(?:not found|does not exist)/i;
const SETTING =
  /unsupported (?:parameter|value)|['"`]\w{1,60}['"`] (?:does not support|is not supported)/i;

const IMAGE = /\bimages?\b|\bimage_url\b|\binput_image\b/i;
/** What gateways answer 404 when no provider of the model takes images, unlike a model that isn't there. */
const NO_IMAGE_INPUT = /\bsupports? images?\b|\bimage input\b/i;
const PDF = /\bpdfs?\b/i;
const DOCUMENT = /\b(?:documents?|files?|input_file|file_(?:data|url|id))\b/i;
const FILE = /\b(?:images?|pdfs?|documents?|files?|media)\b|image_url|input_/i;

/** The AI SDK's own refusals to turn the conversation into a request, which it repeats for as long as it's unchanged. */
const PROMPT_ERRORS = new Set([
  'AI_InvalidPromptError',
  'AI_InvalidMessageRoleError',
  'AI_InvalidDataContentError',
  'AI_MessageConversionError',
  'AI_MissingToolResultsError',
  'AI_UnsupportedFunctionalityError',
]);

function unwrap(err: unknown): unknown {
  if (err instanceof ModelCallError) err = err.cause;

  return RetryError.isInstance(err) ? err.lastError : err;
}

/** The provider's message, no more of it than could say what's wrong. */
const messageOf = (err: APICallError) => providerMessage(err).slice(0, 2_000);

/** Whether a refusal is about the account or the model's name, by its message or its code ("insufficient_quota"). */
function aboutAccount(err: APICallError): boolean {
  const {code} =
    (err.data as {error?: {code?: unknown}} | undefined)?.error ?? {};

  return ACCOUNT.test(
    `${messageOf(err)} ${typeof code === 'string' ? code : ''}`,
  );
}

/** The request field an OpenAI-style error names, e.g. `messages[3].content[1].image_url`. */
function paramOf(err: APICallError): string | undefined {
  const param = (err.data as {error?: {param?: unknown}} | undefined)?.error
    ?.param;

  return typeof param === 'string' && param ? param : undefined;
}

/**
 * The kind of file the provider refused the request over: one it can't read, one too large, or any at all, when the
 * model takes none. Undefined when it was about something else.
 */
export function refusedKind(err: unknown): 'image' | 'pdf' | undefined {
  if (safetyPolicyError(err)) return undefined;
  if (imageDecodeError(err)) return 'image';
  const e = unwrap(err);
  if (!APICallError.isInstance(e)) return undefined;
  const said = `${paramOf(e) ?? ''} ${refusalText(e)}`;
  if (e.statusCode === 404)
    return NO_IMAGE_INPUT.test(said) ? 'image' : undefined;
  if (!REFUSED.has(e.statusCode ?? 0)) return undefined;
  const message = messageOf(e);
  // A tool or a model can have "image" in its name.
  if (
    OTHER_PATH.test(message) ||
    OTHER_PATH.test(`${paramOf(e) ?? ''}:`) ||
    aboutAccount(e)
  )
    return undefined;

  if (PDF.test(message)) return 'pdf';
  if (IMAGE.test(said)) return 'image';

  return PDF.test(said) || DOCUMENT.test(`${paramOf(e) ?? ''} ${message}`)
    ? 'pdf'
    : undefined;
}

interface NamedPart {
  /** The part named and everything it's inside of, innermost first; empty when the request has no such part. */
  trail: unknown[];
  /** Whether it's in a message before the newest one, as far as the request can tell. */
  earlier: boolean;
}

const fieldOf = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** The part of the conversation a refusal names, as it was sent. */
function namedPart(err: APICallError): NamedPart | undefined {
  // Only the provider's own words: a path a gateway passes on is one into the request it made of ours.
  const path = CONVERSATION_PATH.exec(
    `${paramOf(err) ?? ''} ${messageOf(err)}`.replace(
      /\.?\[(\d{1,6})\]/g,
      '.$1',
    ),
  );

  if (!path) return undefined;
  const [, field = '', index = '', rest = ''] = path;
  const list = fieldOf(err.requestBodyValues, field);
  const message = Array.isArray(list) ? list[Number(index)] : undefined;
  if (message === undefined) return {trail: [], earlier: false};
  const earlier = Number(index) < (list as unknown[]).length - 1;
  const trail: unknown[] = [message];

  for (const key of rest.split('.').filter(Boolean)) {
    const next = fieldOf(trail[0], key);
    if (next !== undefined) trail.unshift(next);
    // Anthropic also names the kind of each part on the way (`content.0.image.source`), which isn't a field. Anything
    // else that isn't there means the path is into another request than the one sent.
    else if (fieldOf(trail[0], 'type') !== key) return {trail: [], earlier};
  }

  return {trail, earlier};
}

/** The base64 of every file in a part of a request, as Anthropic and Google (`data`) and OpenAI (data URLs) take them. */
function filesIn(value: unknown, key?: string): string[] {
  if (typeof value === 'string') {
    const url = /^data:[^,]{0,100};base64,/.exec(value);
    if (url) return [value.slice(url[0].length)];

    return key === 'data' && value ? [value] : [];
  }

  return value && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => filesIn(v, k))
    : [];
}

/**
 * The bytes of the one file the refusal names, as they were sent. Undefined when it names none, something with several
 * files in it, or a part that isn't a file, however close to one.
 */
export function namedFile(err: unknown): Buffer | undefined {
  if (safetyPolicyError(err)) return undefined;
  const e = unwrap(err);
  if (!APICallError.isInstance(e) || !REFUSED.has(e.statusCode ?? 0))
    return undefined;
  if (!FILE.test(`${paramOf(e) ?? ''} ${messageOf(e)}`)) return undefined;

  for (const part of namedPart(e)?.trail ?? []) {
    const [file, ...others] = filesIn(part);
    if (file !== undefined)
      return others.length ? undefined : Buffer.from(file, 'base64');
    // A text or a tool call: a file beside it isn't what was refused.
    if (typeof fieldOf(part, 'type') === 'string') return undefined;
  }

  return undefined;
}

/**
 * Whether a request was refused for what the conversation holds, so sending it again would fail the same way for good:
 * `history` when the error says so, `unclear` when it doesn't say what was wrong, names the newest message, which may
 * be the only one at fault, or one that isn't in the request. Undefined for anything else: the key, the account, a
 * tool's definition, a passing failure.
 */
export function historyRefusal(
  err: unknown,
): 'history' | 'unclear' | undefined {
  if (safetyPolicyError(err) || contextOverflow(err)) return undefined;
  const e = unwrap(err);
  if (e instanceof Error && PROMPT_ERRORS.has(e.name)) return 'history';
  if (!APICallError.isInstance(e) || !REFUSED.has(e.statusCode ?? 0))
    return undefined;
  const named = namedPart(e);
  if (named) return named.earlier ? 'history' : 'unclear';
  const message = messageOf(e);
  if (OTHER_PATH.test(message) || SETTING.test(message) || aboutAccount(e))
    return undefined;
  const param = paramOf(e);

  return param && !CONVERSATION_PARAM.test(param) ? undefined : 'unclear';
}
