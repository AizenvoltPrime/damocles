import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import { installPlatform } from '../../platform-host';
import { POLICY_BLOCK_MARKER } from '../../../shared/types/constants';
import { runPermissionGate, type GatePermissionContext } from '../permission-gate';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import { BROWSER_PI_TOOL_NAMES } from '../tools/browser-tools';
import { COMPASS_PI_TOOL_NAMES } from '../tools/compass-tools';
import { deferredToolNames, initialActiveToolNames, loadableToolNames, resolveToolSearchEntries, userScopeToolNames } from '../tools/deferred-tools';
import { initPiLoader } from '../pi-loader';

// the gate's control-file check reads pi's bin folder from pi
beforeAll(async () => {
  await initPiLoader();
});

describe('deferred tools whose user-scope service a daemon\'s core cannot reach', () => {
  const reach = (browser: boolean) => ({ browser, forge: true, theme: true, relayedTool: () => true });
  const eligible = ['Read', ...BROWSER_PI_TOOL_NAMES, ...COMPASS_PI_TOOL_NAMES];
  const deferred = deferredToolNames(eligible, []);

  it('stay eligible and deferred, so none becomes active, but leave the loadable snapshot', () => {
    expect(deferred).toEqual(expect.arrayContaining([...BROWSER_PI_TOOL_NAMES]));
    expect(initialActiveToolNames(eligible, deferred, new Set())).toEqual(['Read']);
    const loadable = loadableToolNames(deferred, reach(false), false);
    expect(loadable).toEqual([...COMPASS_PI_TOOL_NAMES]);
    expect(resolveToolSearchEntries(['browser'], loadable, new Map()).matches).toEqual([]);
  });

  it('are loadable on this computer\'s core', () => {
    expect(loadableToolNames(deferred, reach(true), false)).toEqual(deferred);
    expect(userScopeToolNames(reach(true)).size).toBe(0);
    expect([...userScopeToolNames(reach(false))].sort()).toEqual([...BROWSER_PI_TOOL_NAMES].sort());
  });
});

describe('a direct call of a tool whose user-scope service is unavailable', () => {
  afterEach(() => installPlatform(createFakePlatform()));

  const call = async (): Promise<{ result: Awaited<ReturnType<typeof runPermissionGate>>; asked: ReturnType<typeof vi.fn> }> => {
    const asked = vi.fn();
    const panel = {
      permissionHandler: { canUseTool: asked, decide: () => 'allow', matchRule: async () => null, isPlanFile: () => false, sessionCwd: () => path.resolve('/repo') },
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
    } as unknown as GatePermissionContext;
    const event = { type: 'tool_call', toolName: BROWSER_PI_TOOL_NAMES[0], toolCallId: 't1', input: { url: 'https://example.com' } } as unknown as ToolCallEvent;
    return { result: await runPermissionGate(event, panel, undefined), asked };
  };

  it('is blocked on a daemon core with no client attached, since the browser runs on the closed app\'s computer, before any approval or hook', async () => {
    const fake = createFakeRemoteHost();
    fake.set('clientAuth', 'client-a', undefined);
    installPlatform({ ...createFakePlatform(), remote: fake.remote });
    const { result, asked } = await call();
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).toContain('The browser runs on your computer and Damocles is closed.');
    expect(asked).not.toHaveBeenCalled();
  });

  it('reaches the gate on a daemon core while a client is attached, whose computer runs the browser', async () => {
    installPlatform({ ...createFakePlatform(), remote: createFakeRemoteHost().remote });
    const { result } = await call();
    expect(result?.reason ?? '').not.toContain('Damocles is closed');
  });

  it('runs on this computer core', async () => {
    const { result } = await call();
    expect(result?.reason ?? '').not.toContain('Damocles is closed');
  });
});
