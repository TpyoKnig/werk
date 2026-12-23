import {McpServerConfig} from '@n8n-werk/protocol';

import {
  type McpFile,
  parseMcpFile,
  readMcpFile,
  updateMcpFile,
} from './config.ts';

type ChangeServers = (
  servers: Record<string, unknown>,
  usedByHiddenServer?: (name: string) => boolean,
) => void;

/**
 * Where the MCP servers' configs are kept. The service reads every server through it and changes them with `update`,
 * so the file everything started in and a split between the account and this computer look the same to it.
 */
export interface McpConfigStore {
  /** What the user is shown as where servers are configured. */
  readonly location: string;
  read(): McpFile;
  /** Changes `mcpServers` (by name) and saves; throws when what's saved can't be read. */
  update(change: ChangeServers): void | Promise<void>;
}

/** One JSON file, `~/.n8n-loop/mcp.json`: kept for tests and standalone file-backed usage. */
export class FileMcpConfig implements McpConfigStore {
  constructor(readonly location: string) {}

  read(): McpFile {
    return readMcpFile(this.location);
  }

  update(change: ChangeServers): void {
    updateMcpFile(this.location, change);
  }
}

/** A whole text document, such as a row of the account's documents. */
export interface McpDocument {
  read(): string | undefined;
  write(text: string): void | Promise<void>;
}

/** A server that runs on a computer (a command) only means something there; one reached by URL works anywhere. */
export function isHostServer(config: unknown): boolean {
  const parsed = McpServerConfig.safeParse(config);

  return parsed.success
    ? Boolean(parsed.data.command)
    : !(config as {url?: unknown})?.url;
}

export interface DocumentMcpConfigOptions {
  /** Whether local stdio command servers are allowed and exposed. Defaults to true. */
  allowLocal?: boolean;
}

/**
 * Single source of truth for MCP server configs, kept in one document (`mcp/servers.json` in storage).
 * Local hosts read and write all servers; cloud-only hosts (`allowLocal: false`) hide existing stdio servers
 * on read, preserve them on write, and reject adding new local command servers.
 */
export class DocumentMcpConfig implements McpConfigStore {
  private readonly allowLocal: boolean;
  private updateChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly document: McpDocument,
    readonly location = 'mcp/servers.json',
    options?: DocumentMcpConfigOptions,
  ) {
    this.allowLocal = options?.allowLocal ?? true;
  }

  read(): McpFile {
    const file = parseMcpFile(this.location, this.document.read());
    if (this.allowLocal) return file;

    const servers: McpFile['servers'] = {};
    for (const [name, config] of Object.entries(file.servers))
      if (!isHostServer(config)) servers[name] = config;

    return {
      file: this.location,
      servers,
      defines: file.defines,
      hash: file.hash,
      ...(file.error && {error: file.error}),
    };
  }

  update(change: ChangeServers): Promise<void> {
    const run = this.updateChain.then(() => this.applyUpdate(change));
    this.updateChain = run.catch(() => {});

    return run;
  }

  private async applyUpdate(change: ChangeServers): Promise<void> {
    const existing = this.readServers();

    if (this.allowLocal) {
      change(existing);

      await this.document.write(
        `${JSON.stringify({mcpServers: existing}, null, 2)}\n`,
      );

      return;
    }

    const hostOnly: Record<string, unknown> = {};
    const visible: Record<string, unknown> = {};

    for (const [name, config] of Object.entries(existing)) {
      if (isHostServer(config)) hostOnly[name] = config;
      else visible[name] = config;
    }

    // Keep hidden configs private, but protect their references during removal.
    const hidden = JSON.stringify(hostOnly);
    change(visible, name => hidden.includes(`\${${name}}`));

    for (const [name, config] of Object.entries(visible)) {
      if (isHostServer(config))
        throw new Error(
          `MCP server "${name}" runs a local command, which isn't supported on a cloud host. Use a remote URL server instead.`,
        );

      if (Object.hasOwn(hostOnly, name))
        throw new Error(
          `A local command MCP server named "${name}" already exists. Choose a different name or remove it on desktop first.`,
        );
    }

    const merged = {...hostOnly, ...visible};

    await this.document.write(
      `${JSON.stringify({mcpServers: merged}, null, 2)}\n`,
    );
  }

  private readServers(): Record<string, unknown> {
    const text = this.document.read();
    if (text == null) return {};
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error(`${this.location} isn't a JSON object.`);
    const {mcpServers} = data as {mcpServers?: unknown};

    return mcpServers &&
      typeof mcpServers === 'object' &&
      !Array.isArray(mcpServers)
      ? {...(mcpServers as Record<string, unknown>)}
      : {};
  }
}
