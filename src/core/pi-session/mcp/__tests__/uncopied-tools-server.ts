import type { JsonRpcMessage, McpTransport } from '@earendil-works/pi-mcp';
import { RelayedMcpTransport } from '../relayed-mcp';
import type { RelayedMcpServer } from '../../../../shared/remote-user';

/** A tool as a server lists it: wire input of any shape. */
export type ListedTool = { name: string; [key: string]: unknown };

/**
 * A server answering initialize and tools/list from `tools` as they are at each request, passing them by reference: the in-memory
 * transport clones every message, which overflows on a schema thousands of levels deep.
 */
export function uncopiedToolsServer(tools: ListedTool[]): { transport: McpTransport; notifyToolsChanged(): void } {
  const refuse = () => Promise.reject(new Error('this server only lists tools'));
  const server: RelayedMcpServer = { name: 'uncopied', tools: tools as RelayedMcpServer['tools'], resources: false };
  const transport = new RelayedMcpTransport(server, { call: refuse, resources: refuse, read: refuse });
  const listeners: ((message: JsonRpcMessage) => void)[] = [];
  const onMessage = transport.onMessage.bind(transport);
  transport.onMessage = (listener) => {
    listeners.push(listener);
    return onMessage(listener);
  };
  return {
    transport,
    notifyToolsChanged: () => {
      for (const listener of listeners) listener({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    },
  };
}
