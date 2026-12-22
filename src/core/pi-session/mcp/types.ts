import type { TextContent, ImageContent } from '@earendil-works/pi-ai';
import type { RelayedMcpServer } from '../../../shared/remote-user';
import type {
  McpOAuthConfig,
  McpProtocolSetting,
  McpServerConfig,
  McpToolExposure,
  McpToolExposureSetting,
  McpToolExposureSource,
} from '../../../shared/types/mcp';

/** A tool advertised by an MCP server (`tools/list`), as `boundedTool` builds it from the server's list or the metadata cache. */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: McpToolAnnotations;
  /** The server's input schema nested deeper than `MAX_INPUT_SCHEMA_DEPTH`; `inputSchema` is an empty stand-in. */
  schemaTooDeep?: true;
}

/** Standard MCP tool behavior hints. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Content block returned by `tools/call` over the wire. */
export interface McpContent {
  type: 'text' | 'image' | 'audio' | 'resource' | 'resource_link';
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
  uri?: string;
  name?: string;
  title?: string;
  description?: string;
  /** Bytes, on a `resource_link`. */
  size?: number;
}

/** pi content block (the inference layer's text/image union). */
export type ContentBlock = TextContent | ImageContent;

/** Flat, all-optional runtime view of a server config used by the connection layer. */
export interface McpServerDefinition {
  type?: 'stdio' | 'http' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  debug?: boolean;
  url?: string;
  headers?: Record<string, string>;
  auth?: 'oauth' | 'bearer' | false;
  oauth?: McpOAuthConfig | false;
  bearerToken?: string;
  bearerTokenEnv?: string;
  lifecycle?: 'eager' | 'lazy' | 'keep-alive';
  idleTimeout?: number;
  exposeResources?: boolean;
  description?: string;
  /** Seconds. */
  timeout?: number;
  exposure?: McpToolExposure;
  toolExposure?: Record<string, McpToolExposure>;
  protocol?: McpProtocolSetting;
}

/**
 * One enabled server as the host hands it to an MCP manager: the config plus what its values may do.
 * `valueFormat` picks the expansion rules (pi's `resolveConfigValue` or the legacy interpolation),
 * `folderScoped` and `trusted` gate `!command` values for files a repository could have authored.
 */
export interface McpServerSpec {
  config: McpServerConfig;
  valueFormat: 'pi' | 'legacy';
  folderScoped: boolean;
  trusted: boolean;
  /** A daemon's core's relayed server: it runs on the acting client, which these schemas came from; `config` opens nothing. */
  relay?: RelayedMcpServer;
}

/** Collapse the shared discriminated-union config into the flat connection view. */
export function normalizeServerConfig(config: McpServerConfig): McpServerDefinition {
  return { ...config };
}

/**
 * Handler for an `elicitation/create` request (form-only in v1, US-014.7). Receives the raw
 * request params and the originating server name; returns the MCP elicitation response. `signal`
 * aborts when the request itself is over: the server cancelled it or its connection is gone.
 */
export type McpElicitationHandler = (
  params: unknown,
  serverName: string,
  signal: AbortSignal,
) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>;

/**
 * A single pi-facing MCP tool, resolved from a server's `tools/list`. `piName` is what the model and
 * the permission gate see; ToolSearch groups by `serverName`, never by parsing it.
 */
export interface McpToolDescriptor {
  piName: string;
  /** The server's name in its config file. */
  serverName: string;
  /**
   * Opaque identity of the serving manager plus server name. A `piName` can pass to a different
   * server when names move, so a frozen snapshot compares this, never `piName` or `serverName`.
   */
  serverId: string;
  /** The server's own tool name. */
  rawToolName: string;
  description: string;
  /** The server's ToolSearch menu line: control characters stripped, at most 120 characters. */
  serverDescription?: string;
  /** JSON Schema for parameters. */
  inputSchema?: unknown;
  readOnly: boolean;
  /** Effective exposure: `off` is never eligible, `deferred` waits for ToolSearch, `direct` is active from the first turn. */
  exposure: McpToolExposureSetting;
  exposureSource: McpToolExposureSource;
  /** The server config's value alone; `exposure` overlays `damocles.mcp.toolExposure` on it. */
  configExposure: McpToolExposureSetting;
}
