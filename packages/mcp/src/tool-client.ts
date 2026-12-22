import {isDeepStrictEqual} from 'node:util';

import {
  type CacheableRequestOptions,
  Client,
  type ClientOptions,
  type ListToolsRequest,
  type ListToolsResult,
  type Tool,
} from '@modelcontextprotocol/client';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/client/validators/ajv';

/**
 * Keeps tool list reference identity across unchanged refreshes and resets AJV's
 * `$id`-keyed validator cache whenever a server updates its tool schemas.
 */
export class ToolClient extends Client {
  private tools: Tool[] = [];
  private validator = new AjvJsonSchemaValidator();

  constructor(options?: ClientOptions) {
    super(
      {name: 'n8n-werk', version: '0.1.0'},
      {
        ...options,
        jsonSchemaValidator: {
          getValidator: schema => this.validator.getValidator(schema),
        },
      },
    );
  }

  override async listTools(
    params?: ListToolsRequest['params'],
    options?: CacheableRequestOptions,
  ): Promise<ListToolsResult> {
    const result = await super.listTools(params, options);
    if (params?.cursor !== undefined) return result;

    // Ajv caches compiled schemas by $id. Reset the validator when tools change so updated $id schemas recompile.
    if (!isDeepStrictEqual(result.tools, this.tools)) {
      this.validator = new AjvJsonSchemaValidator();
      this.tools = result.tools;
    }

    return {...result, tools: this.tools};
  }
}
