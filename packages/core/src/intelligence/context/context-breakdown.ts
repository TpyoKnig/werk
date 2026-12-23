import {
  CALL_TOOL,
  type ContextBreakdown,
  FIND_TOOLS,
  LOAD_SKILL,
  parseMcpToolName,
} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';

import {countAttachmentRefs, IMAGE_CHARS} from '../attachments.ts';
import {toolDefinitionSize, type ToolSpecs as Tools} from '../tool-view.ts';
import type {ContextSection} from './context-block.ts';

export interface PromptSizes {
  /** Characters of the system prompt and of the context that isn't counted elsewhere. */
  system: number;
  /** Characters from project rule files such as AGENTS.md. */
  rules: number;
  /** Characters of tool definitions; the built-in tools when absent. */
  tools?: number;
  /** Characters from the skills list and the `load_skill` tool. */
  skills?: number;
  /** Characters from the tool catalog, the MCP servers list and the tools that reach them, in total. */
  mcp?: number;
  /** The part of `mcp` from tools defined per server. */
  mcpServers?: Record<string, number>;
  /** How much of `rules`, `skills` and `mcp` is context the conversation holds, so it isn't counted twice. */
  inMessages?: number;
}

/** Tool definition characters, grouped by where the tools come from. */
export function toolSizes(
  set: Tools,
): Pick<PromptSizes, 'tools' | 'skills' | 'mcp' | 'mcpServers'> {
  let tools = 0;
  let skills = 0;
  /** The tools that look up and call deferred tools, which are mostly MCP servers'. */
  let catalog = 0;
  const mcpServers: Record<string, number> = {};

  for (const [name, t] of Object.entries(set)) {
    const size = toolDefinitionSize(name, t);
    const mcp = parseMcpToolName(name);
    if (mcp) mcpServers[mcp.server] = (mcpServers[mcp.server] ?? 0) + size;
    else if (name === FIND_TOOLS || name === CALL_TOOL) catalog += size;
    else if (name === LOAD_SKILL) skills += size;
    else tools += size;
  }

  const mcp = Object.values(mcpServers).reduce((n, v) => n + v, catalog);

  return {tools, skills, mcp, mcpServers};
}

/** Split a measured prompt into the slices shown in the context panel. The parts sum to input + output. */
export function contextBreakdown(
  sizes: PromptSizes,
  messages: readonly ModelMessage[],
  input: number,
  output: number,
): ContextBreakdown {
  const toolChars = sizes.tools ?? 0;
  const servers = Object.entries(sizes.mcpServers ?? {});
  const shares = allocate(input, [
    sizes.system,
    sizes.rules,
    toolChars,
    sizes.skills ?? 0,
    sizes.mcp ?? 0,
    Math.max(0, textLength(messages) - (sizes.inMessages ?? 0)),
  ]);

  const mcp = shares[4] ?? 0;
  const perServer = allocate(
    mcp,
    servers.map(([, chars]) => chars),
  );

  return {
    system: shares[0] ?? 0,
    rules: shares[1] ?? 0,
    tools: shares[2] ?? 0,
    skills: shares[3] ?? 0,
    mcp,
    mcpServers: servers
      .map(([server], i) => ({server, tokens: perServer[i] ?? 0}))
      .filter(s => s.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens),
    conversation: (shares[5] ?? 0) + output,
  };
}

/**
 * The system prompt's size and the context's, by slice. Context sections count toward their slice (the project's
 * instructions as rules, the skills list as skills, the catalog and MCP servers as MCP); the rest counts as system.
 */
export function promptSizes(
  system: string,
  context: readonly ContextSection[] = [],
): PromptSizes & Required<Pick<PromptSizes, 'skills' | 'mcp' | 'inMessages'>> {
  const sizes = {
    system: system.length,
    rules: 0,
    skills: 0,
    mcp: 0,
    inMessages: 0,
  };

  for (const s of context) {
    const chars = `# ${s.title}\n${s.body}\n\n`.length;
    sizes.inMessages += chars;
    if (s.kind) sizes[s.kind] += chars;
    else sizes.system += chars;
  }

  return sizes;
}

/** Spread `total` across weights, keeping the sum exact. A zero weight stays zero. */
function allocate(total: number, weights: number[]): number[] {
  const safe = weights.map(w => Math.max(0, w));
  const sum = safe.reduce((n, w) => n + w, 0);
  if (total <= 0 || sum <= 0) return safe.map(() => 0);
  const exact = safe.map(w => (w / sum) * total);
  const floors = exact.map(n => Math.floor(n));
  let leftover = total - floors.reduce((n, v) => n + v, 0);
  const order = exact
    .map((n, i) => ({i, frac: n - floors[i]!}))
    .sort((a, b) => b.frac - a.frac);

  for (const {i} of order) {
    if (leftover <= 0) break;
    if (safe[i] === 0) continue;
    floors[i]! += 1;
    leftover -= 1;
  }

  return floors;
}

function jsonLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return value.length;

  return JSON.stringify(value).length;
}

/**
 * Prompt characters of one content part, leaving out non-billed provider metadata: Anthropic thinking signatures and
 * `anthropic.message_start` custom parts, OpenAI encrypted reasoning, and Gemini thought signatures.
 */
function partTextLength(part: unknown): number {
  if (!part || typeof part !== 'object') return jsonLength(part);
  const p = part as Record<string, unknown>;

  switch (p.type) {
    case 'text':
      return typeof p.text === 'string' ? p.text.length : 0;
    case 'reasoning':
    case 'custom':
      return 0;
    case 'tool-call':
      return (
        (typeof p.toolName === 'string' ? p.toolName.length : 0) +
        jsonLength(p.input)
      );

    case 'tool-result': {
      const output = p.output as Record<string, unknown> | undefined;
      const outLen =
        output?.type === 'text' && typeof output.value === 'string'
          ? output.value.length
          : jsonLength(output);

      return (typeof p.toolName === 'string' ? p.toolName.length : 0) + outLen;
    }

    case 'file':
    case 'image':
      return 0;

    default: {
      const {providerOptions: _po, providerMetadata: _pm, ...rest} = p;

      return jsonLength(rest);
    }
  }
}

/** Characters a model is sent for these messages, counting each attachment as a typical image. */
export function textLength(messages: readonly ModelMessage[]): number {
  const text = messages.reduce((n, message) => {
    const content = message.content;
    if (typeof content === 'string') return n + content.length;
    if (!Array.isArray(content)) return n + jsonLength(content);

    return n + content.reduce((sum, part) => sum + partTextLength(part), 0);
  }, 0);

  return text + countAttachmentRefs(messages) * IMAGE_CHARS;
}
