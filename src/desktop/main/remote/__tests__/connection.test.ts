import * as net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_OPEN_STREAMS } from '../../../../remote/mux';
import { MAX_TERMINAL_IDLE_DAYS } from '../../../daemon/control-messages';
import type { HostStarters } from '../../../workspace/host-starters';
import { startInProcessDaemon, TEST_FACTS, type InProcessDaemon } from '../../../daemon/__tests__/in-process-daemon';
import { connect, OtherProtocolError, TunnelConnectError, type OtherProtocolDaemon } from '../connection';

const NO_HOSTS: HostStarters = {
  startPtyHost: () => { throw new Error('no pty host in this test'); },
  startFormatterHost: () => { throw new Error('no formatter host in this test'); },
};

const options = { appVersion: '0.0.0-test', clientId: 'test', deviceName: 'test', terminalIdleDays: 30, log: () => undefined };

let daemon: InProcessDaemon;

beforeEach(async () => {
  daemon = await startInProcessDaemon({ starters: NO_HOSTS });
});

afterEach(async () => {
  await daemon.shutdown();
});

describe('connect', () => {
  it('hands a daemon of another protocol to onOtherProtocol, whose frozen commands it then serves, and rejects the connect', async () => {
    let handed: OtherProtocolDaemon | undefined;
    await expect(connect({ ...options, protocolVersion: 99, stream: await daemon.connect(), onOtherProtocol: (other) => { handed = other; } })).rejects.toBeInstanceOf(OtherProtocolError);
    expect(handed?.protocolVersion).not.toBe(99);
    // the refusal's names: this daemon serves handOver on its frozen endpoint
    expect(handed?.frozenFeatures).toEqual(['control.handOver']);
    expect(await handed!.control.request('listRuns', {})).toEqual({ runs: [] });
    expect(await handed!.control.request('mirror.sync', { projectKey: '/srv/none', budgetBytes: 1024, files: [] })).toEqual({ changes: [] });
    handed!.close('done');
  });

  it('closes a tunnel stream the daemon could not connect, so refused connects never use up the open streams', async () => {
    const connection = await connect({ ...options, stream: await daemon.connect() });
    // a port nothing listens on
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const batch = 128;
    for (let done = 0; done <= MAX_OPEN_STREAMS; done += batch) {
      const refused = await Promise.all(Array.from({ length: batch }, () => connection.openTunnel('127.0.0.1', port).catch((err: unknown) => err)));
      expect(refused.every((err) => err instanceof TunnelConnectError)).toBe(true);
    }
    expect(connection.openStream().id).toBeGreaterThan(0);
    connection.close('done');
  });

  it('fails only the tunnel whose ports.connect the daemon would refuse, never the connection', async () => {
    const connection = await connect({ ...options, stream: await daemon.connect() });
    let closed: string | undefined;
    connection.onClose((reason) => { closed = reason; });
    await expect(connection.openTunnel('-db', 5432)).rejects.toThrow(/was not sent/);
    expect(await connection.control.request('listRuns', {})).toEqual({ runs: [] });
    expect(closed).toBeUndefined();
    connection.close('done');
  });

  it('hands back the daemon\'s facts once it welcomed the client and took its attach', async () => {
    const connection = await connect({ ...options, stream: await daemon.connect() });
    expect(connection.facts).toEqual(TEST_FACTS);
    expect(await connection.control.request('listRuns', {})).toEqual({ runs: [] });
    const closed = new Promise<string>((resolve) => connection.onClose(resolve));
    connection.close('done');
    expect(await closed).toBe('done');
  });

  it('watches the runs of a daemon that lists control.runs, and a listener hears the latest runs at once', async () => {
    const connection = await connect({ ...options, stream: await daemon.connect() });
    expect(connection.features).toContain('control.runs');
    const heard: unknown[] = [];
    connection.onRuns((runs) => heard.push(runs));
    expect(heard).toEqual([[]]);
    connection.close('done');
  });

  it('hears that another device removes the server, by that device\'s name, before its connection closes', async () => {
    const remover = await connect({ ...options, clientId: 'remover', deviceName: 'DESKTOP-A', stream: await daemon.connect() });
    const other = await connect({ ...options, clientId: 'other', deviceName: 'Laptop B', stream: await daemon.connect() });
    expect(other.features).toContain('control.removing');
    const heard: string[] = [];
    remover.onRemoving((deviceName) => heard.push(`remover heard ${deviceName}`));
    other.onRemoving((deviceName) => heard.push(`other heard ${deviceName}`));
    // the daemon's end reads as a drop, which a connection that resumes holds
    const ended = new Promise<void>((resolve) => other.onLost(() => {
      heard.push('other ended');
      resolve();
    }));
    await remover.control.request('shutdownForRemoval', {});
    await ended;
    expect(heard).toEqual(['other heard DESKTOP-A', 'other ended']);
    other.close('done');
    remover.close('done');
  });

  it('hears that another device\'s switch ends the server, by that device\'s name, before its connection ends', async () => {
    const asker = await connect({ ...options, clientId: 'asker', deviceName: 'DESKTOP-A', stream: await daemon.connect() });
    const other = await connect({ ...options, clientId: 'other', deviceName: 'Laptop B', stream: await daemon.connect() });
    expect(other.features).toContain('control.handingOver');
    const heard: string[] = [];
    asker.onHandingOver((deviceName) => heard.push(`asker heard ${deviceName}`));
    other.onHandingOver((deviceName) => heard.push(`other heard ${deviceName}`));
    const ended = new Promise<void>((resolve) => other.onLost(() => {
      heard.push('other ended');
      resolve();
    }));
    expect(await asker.control.request('handOverIfIdle', {})).toEqual({ when: 'now' });
    await ended;
    expect(heard).toEqual(['other heard DESKTOP-A', 'other ended']);
    other.close('done');
    asker.close('done');
  });

  it('runs every close listener when one throws, and logs the throw', async () => {
    const lines: string[] = [];
    const connection = await connect({ ...options, stream: await daemon.connect(), log: (line) => lines.push(line) });
    const heard: string[] = [];
    connection.onClose(() => {
      throw new Error('The app is quitting');
    });
    connection.onClose((reason) => heard.push(reason));
    connection.close('done');
    expect(heard).toEqual(['done']);
    expect(lines.some((line) => line.includes('a listener threw') && line.includes('The app is quitting'))).toBe(true);
  });

  it('ends a connection whose attach failed, so its bridge exits and the daemon stops counting it as a client', async () => {
    const stream = await daemon.connect();
    const ended = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    await expect(connect({ ...options, stream, terminalIdleDays: MAX_TERMINAL_IDLE_DAYS + 1 })).rejects.toThrow();
    await ended;
    expect(stream.destroyed).toBe(true);
  });

  it('resumes a dropped connection over a new transport inside the grace, and a request made while away is answered', async () => {
    const connection = await connect({ ...options, clientId: 'resuming', stream: await daemon.connect() });
    expect(connection.features).toContain('protocol.resume');
    const lost = new Promise<string>((resolve) => connection.onLost(resolve));
    connection.cutTransport();
    await lost;
    expect(connection.lost()).toBe(true);
    const runs = connection.control.request('listRuns', {});
    expect(await connection.resume(await daemon.connect())).toBe('resumed');
    expect(connection.lost()).toBe(false);
    expect(await runs).toEqual({ runs: [] });
    connection.close('done');
  });

  it('records every byte written to the daemon for the e2e hooks, a resumed transport\'s included', async () => {
    const sent: Buffer[] = [];
    const connection = await connect({ ...options, clientId: 'recorded', stream: await daemon.connect(), recordSent: (bytes) => sent.push(Buffer.from(bytes)) });
    const lost = new Promise<string>((resolve) => connection.onLost(resolve));
    connection.cutTransport();
    await lost;
    expect(await connection.resume(await daemon.connect())).toBe('resumed');
    const before = sent.length;
    await connection.control.request('listRuns', {});
    expect(sent.length).toBeGreaterThan(before);
    expect(Buffer.concat(sent.slice(before)).includes(Buffer.from('listRuns'))).toBe(true);
    connection.close('done');
  });

  it('measures the clock skew again when it resumes, so the mirror reads the host clock as it is now', async () => {
    await daemon.shutdown();
    let offsetMs = 600_000;
    daemon = await startInProcessDaemon({ starters: NO_HOSTS, now: () => Date.now() + offsetMs });
    const connection = await connect({ ...options, clientId: 'drifting', stream: await daemon.connect() });
    expect(Math.abs(connection.skewMs - 600_000)).toBeLessThan(5_000);
    const lost = new Promise<string>((resolve) => connection.onLost(resolve));
    connection.cutTransport();
    await lost;
    offsetMs = -300_000;
    expect(await connection.resume(await daemon.connect())).toBe('resumed');
    expect(Math.abs(connection.skewMs + 300_000)).toBeLessThan(5_000);
    connection.close('done');
  });

  it('answers refused once the daemon no longer holds the connection, and the next connection attaches fresh', async () => {
    await daemon.shutdown();
    daemon = await startInProcessDaemon({ starters: NO_HOSTS, graceMs: 1 });
    const connection = await connect({ ...options, clientId: 'late', stream: await daemon.connect() });
    const closed = new Promise<string>((resolve) => connection.onClose(resolve));
    connection.cutTransport();
    await new Promise((resolve) => connection.onLost(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await connection.resume(await daemon.connect())).toBe('refused');
    connection.close('the daemon no longer holds it');
    expect(await closed).toBe('the daemon no longer holds it');
    const fresh = await connect({ ...options, clientId: 'late', stream: await daemon.connect() });
    expect(await fresh.control.request('listRuns', {})).toEqual({ runs: [] });
    fresh.close('done');
  });
});
