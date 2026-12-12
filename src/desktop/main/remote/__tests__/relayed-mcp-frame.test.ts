import { describe, expect, it } from 'vitest';
import { boundedTool, MAX_INPUT_SCHEMA_DEPTH } from '../../../../core/pi-session/mcp/bounded-tool';
import { channelTransport } from '../../../../remote/channel-transport';
import { CodecError, decode, MAX_DEPTH } from '../../../../remote/codec';
import { CHANNEL, type MessageChannel } from '../../../../remote/mux';
import type { RelayedMcpServer } from '../../../../shared/remote-user';
import { attachedTransport, CORE_MAX_MESSAGE_BYTES, createCoreEndpoint, createMainEndpoint } from '../../../core-protocol';
import { MAIN_TO_CORE } from '../../../core-protocol/messages';
import { INVALID } from '../../../core-protocol/schema';
import { relayedServersOf } from '../user-relays';

const ATTACH = 1;
// the margin a relayed schema at the limit keeps below the codec's depth in its clientMcp frame
const HEADROOM = 8;

/** A schema whose innermost object sits `levels` levels deep, as boundedTool counts them. */
function schemaOf(levels: number): Record<string, unknown> {
  let schema: Record<string, unknown> = { type: 'string' };
  for (let level = 1; level < levels; level++) schema = { not: schema };
  return schema;
}

const serversWith = (levels: number): RelayedMcpServer[] =>
  relayedServersOf([{ name: 'notes', tools: [{ name: 'deep', inputSchema: schemaOf(levels) }], resources: false }]);

/** Main's and a daemon's ends of the core channel: what main's endpoint sends is the bytes the daemon's end decodes. */
function coreChannel() {
  const sent: Uint8Array[] = [];
  const delivered = new Set<(message: Uint8Array) => void>();
  const channel = (send: (message: Uint8Array) => void, listeners: Set<(message: Uint8Array) => void>): MessageChannel => ({
    id: CHANNEL.core,
    send,
    onMessage: (listener) => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    drained: () => Promise.resolve(),
  });
  const violations: string[] = [];
  const main = attachedTransport(channelTransport(channel((message) => sent.push(message), new Set()), CORE_MAX_MESSAGE_BYTES, (reason) => violations.push(reason)), ATTACH, (reason) => violations.push(reason));
  main.open();
  const mainEndpoint = createMainEndpoint(main, () => undefined, (error) => violations.push(error.message));
  const daemon = attachedTransport(channelTransport(channel(() => undefined, delivered), CORE_MAX_MESSAGE_BYTES, (reason) => violations.push(reason)), ATTACH, (reason) => violations.push(reason));
  daemon.open();
  const daemonEndpoint = createCoreEndpoint(daemon, () => undefined, (error) => violations.push(error.message));
  const received: unknown[] = [];
  daemonEndpoint.onMirror('clientMcp', (patch) => received.push(patch));
  const deliver = (bytes: Uint8Array): void => {
    for (const listener of [...delivered]) listener(bytes);
  };
  return { sent, publish: (servers: RelayedMcpServer[]) => mainEndpoint.publish('clientMcp', { value: { servers } }), deliver, received, violations };
}

describe('a relayed MCP schema in the clientMcp frame main sends a daemon', () => {
  it('crosses the core channel at the input schema depth limit, and the daemon parses it', () => {
    const servers = serversWith(MAX_INPUT_SCHEMA_DEPTH);
    expect(boundedTool(servers[0]!.tools[0]!)).not.toHaveProperty('schemaTooDeep');
    const wire = coreChannel();
    wire.publish(servers);
    expect(wire.sent).toHaveLength(1);
    const frame = decode(wire.sent[0]!, { maxBytes: CORE_MAX_MESSAGE_BYTES }) as { envelope: { patch: unknown } };
    expect(MAIN_TO_CORE.mirrors.clientMcp(frame.envelope.patch)).not.toBe(INVALID);
    wire.deliver(wire.sent[0]!);
    expect(wire.violations).toEqual([]);
    expect(wire.received).toEqual([{ value: { servers } }]);
  });

  it(`keeps ${HEADROOM} levels of the codec's depth to spare past the limit, and a schema that deep still reaches the daemon`, () => {
    expect(boundedTool(serversWith(MAX_INPUT_SCHEMA_DEPTH + 1)[0]!.tools[0]!)).toHaveProperty('schemaTooDeep', true);
    let deepest = MAX_INPUT_SCHEMA_DEPTH - 1;
    for (let levels = MAX_INPUT_SCHEMA_DEPTH; levels <= MAX_DEPTH; levels++) {
      try {
        coreChannel().publish(serversWith(levels));
      } catch (err) {
        expect(err).toBeInstanceOf(CodecError);
        break;
      }
      deepest = levels;
    }
    expect(deepest, `the clientMcp frame encodes schemas only up to ${deepest} levels, under the limit ${MAX_INPUT_SCHEMA_DEPTH} plus ${HEADROOM}`).toBeGreaterThanOrEqual(MAX_INPUT_SCHEMA_DEPTH + HEADROOM);
    // an older client's limit lets it send any schema the frame encodes; the parser refuses none of them
    const wire = coreChannel();
    wire.publish(serversWith(deepest));
    wire.deliver(wire.sent[0]!);
    expect(wire.violations).toEqual([]);
    expect(wire.received).toEqual([{ value: { servers: serversWith(deepest) } }]);
  });
});
