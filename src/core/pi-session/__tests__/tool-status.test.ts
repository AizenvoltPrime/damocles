import { describe, it, expect } from 'vitest';
import type { MemoryService } from '../../memory';
import type { CompassService } from '../../compass';
import { PI_NATIVE_ACTIVE_TOOLS, WEB_TOOLS } from '../pi-models';
import { CUSTOM_TOOL_NAMES } from '../tools';
import { TEAM_MAIN_PI_TOOL_NAMES } from '../tools/team-tools';
import { MEMORY_PI_TOOL_NAMES, MEMORY_WRITE_PI_TOOL_NAMES } from '../tools/memory-tools';
import { BROWSER_PI_TOOL_NAMES, DESIGN_BROWSER_TOOL_NAMES } from '../tools/browser-tools';
import { COMPASS_PI_TOOL_NAMES } from '../tools/compass-tools';
import { TOOL_TOOL_SEARCH, TOOL_GENERATE_IMAGE, MCP_RESOURCE_TOOL_NAMES } from '../../../shared/tool-names';
import { fullActiveToolNames, activeToolNamesWithDeferral, buildToolStatus, type ToolStatusDeps } from '../tool-status';
import { deferredToolNames, loadableToolNames } from '../tools/deferred-tools';
import { DESIGN_PI_TOOL_NAMES, designRuleSet } from '../../design/rule-set';
import { readContributedConfiguration } from '../../config/read-contributed-configuration';
import { TOOL_GROUP_SETTINGS, type SwitchableToolGroup } from '../../../shared/types/tools';

/** The n-th entry of a name list, failing loudly rather than widening to `undefined`. */
function nth(names: readonly string[], i: number): string {
  const name = names[i];
  if (!name) throw new Error(`expected at least ${i + 1} names, got ${names.length}`);
  return name;
}

/** The named group of a status snapshot, failing loudly rather than widening to `undefined`. */
function group(snap: ReturnType<typeof buildToolStatus>, name: string): ReturnType<typeof buildToolStatus>['groups'][number] {
  const found = snap.groups.find((g) => g.group === name);
  if (!found) throw new Error(`no '${name}' group in the tool-status snapshot`);
  return found;
}

/**
 * The Tools-panel snapshot + full-active-set assembly extracted from pi-session.ts. Fabricated
 * `ToolStatusDeps` drive the gating/de-dup/disabled-filter logic.
 */

const memEnabled = { isEnabled: true } as unknown as MemoryService;
const memDisabled = { isEnabled: false } as unknown as MemoryService;
const compassEnabled = { isEnabled: true } as unknown as CompassService;

function deps(overrides: Partial<ToolStatusDeps>): ToolStatusDeps {
  return {
    webEnabled: false,
    teamEnabled: false,
    teamAvailable: false,
    browserAvailable: false,
    browserEnabled: false,
    imageEnabled: false,
    imageAvailability: { available: false, reason: 'noModel' },
    forgeAvailable: false,
    forgeEnabled: true,
    forgeUnavailable: 'noForgeAccount',
    themeAvailable: false,
    themeEnabled: true,
    themeSwitchOnDevice: false,
    themeUnavailable: undefined,
    mcpEnabled: false,
    mcpToolNames: [],
    mcpDeferrableToolNames: [],
    mcpResourceExposure: null,
    disabled: new Set<string>(),
    designEnabled: false,
    artifactsAvailable: false,
    artifactsEnabled: true,
    designRole: false,
    ruleSet: designRuleSet({ designPreview: true }),
    ...overrides,
  };
}

describe('fullActiveToolNames', () => {
  it('always includes the native pi tools + custom tools', () => {
    const names = fullActiveToolNames(deps({}));
    for (const n of PI_NATIVE_ACTIVE_TOOLS) expect(names).toContain(n);
    for (const n of CUSTOM_TOOL_NAMES) expect(names).toContain(n);
  });

  it('gates web tools on webEnabled', () => {
    expect(fullActiveToolNames(deps({ webEnabled: false }))).not.toContain(nth(WEB_TOOLS, 0));
    expect(fullActiveToolNames(deps({ webEnabled: true }))).toContain(nth(WEB_TOOLS, 0));
  });

  it('includes team tools only when team is available AND enabled', () => {
    expect(fullActiveToolNames(deps({ teamEnabled: true, teamAvailable: false }))).not.toContain(nth(TEAM_MAIN_PI_TOOL_NAMES, 0));
    expect(fullActiveToolNames(deps({ teamEnabled: false, teamAvailable: true }))).not.toContain(nth(TEAM_MAIN_PI_TOOL_NAMES, 0));
    expect(fullActiveToolNames(deps({ teamEnabled: true, teamAvailable: true }))).toContain(nth(TEAM_MAIN_PI_TOOL_NAMES, 0));
  });

  it('includes memory tools only when the service is enabled', () => {
    expect(fullActiveToolNames(deps({ memoryService: memDisabled }))).not.toContain(nth(MEMORY_PI_TOOL_NAMES, 0));
    expect(fullActiveToolNames(deps({ memoryService: memEnabled }))).toContain(nth(MEMORY_PI_TOOL_NAMES, 0));
  });

  it('includes MCP tool names only when mcpEnabled', () => {
    expect(fullActiveToolNames(deps({ mcpEnabled: false, mcpToolNames: ['mcp__srv__a'] }))).not.toContain('mcp__srv__a');
    expect(fullActiveToolNames(deps({ mcpEnabled: true, mcpToolNames: ['mcp__srv__a'] }))).toContain('mcp__srv__a');
  });

  it('subtracts the per-tool disabled set', () => {
    const names = fullActiveToolNames(deps({ disabled: new Set([nth(PI_NATIVE_ACTIVE_TOOLS, 0)]) }));
    expect(names).not.toContain(nth(PI_NATIVE_ACTIVE_TOOLS, 0));
  });

  it('de-dups names (pi requires unique tool names)', () => {
    // An MCP name colliding with a native name must appear once.
    const collide = nth(PI_NATIVE_ACTIVE_TOOLS, 0);
    const names = fullActiveToolNames(deps({ mcpEnabled: true, mcpToolNames: [collide] }));
    expect(names.filter((n) => n === collide)).toHaveLength(1);
  });

  it('includes ToolSearch — the only way back to a deferred tool, so it is never itself deferred', () => {
    expect(fullActiveToolNames(deps({}))).toContain(TOOL_TOOL_SEARCH);
  });
});

/**
 * Slice 2: the deferral split. `fullActiveToolNames` is the ELIGIBLE universe (every tool this panel may
 * ever use); `activeToolNamesWithDeferral` is what the session actually activates for a turn — eligible
 * minus the deferred set, plus whatever ToolSearch has loaded.
 *
 * The load-bearing property is that the union is recomputed from `activated` INSIDE this function on
 * every call, so eligibility is authoritative and a loaded tool survives an unrelated recompute.
 */
describe('activeToolNamesWithDeferral', () => {
  const MCP_NAMES = ['mcp__ctx7__resolve', 'mcp__ctx7__docs'];
  const everything: Partial<ToolStatusDeps> = {
    webEnabled: true,
    teamEnabled: true,
    teamAvailable: true,
    memoryService: memEnabled,
    compassService: compassEnabled,
    browserAvailable: true,
    browserEnabled: true,
    mcpEnabled: true,
    mcpToolNames: MCP_NAMES,
    mcpDeferrableToolNames: MCP_NAMES,
  };
  const DEFERRABLE = [...BROWSER_PI_TOOL_NAMES, ...COMPASS_PI_TOOL_NAMES, ...WEB_TOOLS, ...MCP_NAMES];
  const none = new Set<string>();

  it('with nothing activated, drops exactly the browser/compass/web/MCP names and keeps everything else', () => {
    const d = deps(everything);
    const active = activeToolNamesWithDeferral(d, none);

    // Stated as a set difference rather than a handful of `toContain`s: this fails both if a deferrable
    // name leaks into the baseline AND if the deferral over-reaches and strips a non-deferrable tool
    // (memory, team, natives, custom) that has nothing to do with this feature. `webEnabled` is on here
    // precisely so the web names are ELIGIBLE and therefore have to be subtracted by the deferral rather
    // than being absent for the trivial reason that the subsystem is off.
    const expected = fullActiveToolNames(d).filter((n) => !DEFERRABLE.includes(n));
    expect([...active].sort()).toEqual([...expected].sort());
    expect(active).toContain(TOOL_TOOL_SEARCH);
    for (const n of MEMORY_PI_TOOL_NAMES) expect(active, n).toContain(n);
  });

  it('keeps activated names across a recompute driven by a DIFFERENT deps snapshot', () => {
    // The real clobber scenario: ToolSearch loads the browser group, then an unrelated settings toggle
    // fires refreshActiveTools with a NEW deps object. Recomputing with the SAME deps would pass even if
    // the function ignored `activated` and simply returned a cached array, so the second snapshot must
    // genuinely differ — and the result must reflect BOTH the new deps and the still-loaded set.
    //
    // The differentiator is MEMORY, not web: once web became deferrable, "toggle web on, observe the tool
    // appear" is false by design and proves nothing about caching. Dropping that half would have been the
    // silent damage — it is the only assertion a cached array cannot satisfy. Memory works because it is
    // NOT deferrable, so its eligibility change reaches the active set in one step.
    const before = deps({ ...everything, memoryService: memDisabled });
    const activated = new Set(BROWSER_PI_TOOL_NAMES);
    const first = activeToolNamesWithDeferral(before, activated);
    for (const n of BROWSER_PI_TOOL_NAMES) expect(first, n).toContain(n);
    expect(first).not.toContain(nth(MEMORY_PI_TOOL_NAMES, 0));

    const after = deps({ ...everything, memoryService: memEnabled });
    const second = activeToolNamesWithDeferral(after, activated);
    for (const n of BROWSER_PI_TOOL_NAMES) expect(second, n).toContain(n);
    expect(second).toContain(nth(MEMORY_PI_TOOL_NAMES, 0)); // proves the recompute read the new snapshot, not a cache
    // Compass stayed unactivated through both — activation is per-name, never "all deferred tools".
    for (const n of COMPASS_PI_TOOL_NAMES) expect(second, n).not.toContain(n);
    // And the new group behaves like the other deferred ones under the same recompute: eligible
    // throughout (`webEnabled` is on in `everything`) yet never active, because nothing activated it.
    for (const n of WEB_TOOLS) expect(second, n).not.toContain(n);
  });

  it('defers the web group, and ToolSearch can activate one web tool without its siblings', () => {
    // The new group's own algebra, asserted the way the MCP case below is: eligibility alone no longer
    // implies activity for web, and activation is per-name even though `{tools:['web']}` addresses all
    // five. Without this, the only coverage of web deferral here would be the set-difference case above,
    // which cannot distinguish "deferred" from "not eligible".
    const d = deps(everything);
    expect(fullActiveToolNames(d)).toContain(nth(WEB_TOOLS, 0));
    expect(activeToolNamesWithDeferral(d, none)).not.toContain(nth(WEB_TOOLS, 0));

    const active = activeToolNamesWithDeferral(d, new Set([nth(WEB_TOOLS, 0)]));
    expect(active).toContain(nth(WEB_TOOLS, 0));
    for (const n of WEB_TOOLS.slice(1)) expect(active, n).not.toContain(n);
  });

  it('drops an activated tool once its subsystem is disabled (eligibility wins over the preference)', () => {
    // The activated set is a PREFERENCE. Turning the browser off must remove its tools even though
    // ToolSearch loaded them — a mutation that unions `activated` in after the eligibility filter, or
    // that persists loaded names independently of `eligible`, fails here.
    const activated = new Set(BROWSER_PI_TOOL_NAMES);
    const active = activeToolNamesWithDeferral(deps({ ...everything, browserEnabled: false }), activated);
    for (const n of BROWSER_PI_TOOL_NAMES) expect(active, n).not.toContain(n);
    // The rest of the session is untouched — this is a targeted drop, not a reset of the loaded set.
    const stillActivated = new Set([...BROWSER_PI_TOOL_NAMES, ...COMPASS_PI_TOOL_NAMES]);
    const withCompass = activeToolNamesWithDeferral(deps({ ...everything, browserEnabled: false }), stillActivated);
    for (const n of COMPASS_PI_TOOL_NAMES) expect(withCompass, n).toContain(n);
  });

  it('never resurrects a tool the user disabled via damocles.tools.disabled, even when activated', () => {
    // `deferredToolNames` intersects with `eligible`, and `disabled` is subtracted BEFORE deferral — so a
    // user-disabled tool is not deferrable and ToolSearch cannot bring it back. Reversing that
    // composition order (defer first, subtract later) would let this name through.
    const banned = nth(BROWSER_PI_TOOL_NAMES, 0);
    const d = deps({ ...everything, disabled: new Set([banned]) });
    expect(fullActiveToolNames(d)).not.toContain(banned);

    const active = activeToolNamesWithDeferral(d, new Set(BROWSER_PI_TOOL_NAMES));
    expect(active).not.toContain(banned);
    for (const n of BROWSER_PI_TOOL_NAMES.slice(1)) expect(active, n).toContain(n);
  });

  it('makes GenerateImage eligible only when enabled AND available, and then defers it until ToolSearch loads it', () => {
    const ready = { imageEnabled: true, imageAvailability: { available: true } } as const;
    for (const variant of [
      { imageEnabled: false, imageAvailability: { available: true } },
      { imageEnabled: true, imageAvailability: { available: false, reason: 'noModel' } },
      { imageEnabled: true, imageAvailability: { available: false, reason: 'unknownModel' } },
      { imageEnabled: true, imageAvailability: { available: false, reason: 'noOpenRouterKey' } },
    ] as const) {
      const d = deps({ ...everything, ...variant });
      expect(fullActiveToolNames(d), JSON.stringify(variant)).not.toContain(TOOL_GENERATE_IMAGE);
      expect(activeToolNamesWithDeferral(d, new Set([TOOL_GENERATE_IMAGE])), JSON.stringify(variant)).not.toContain(TOOL_GENERATE_IMAGE);
    }
    const d = deps({ ...everything, ...ready });
    expect(fullActiveToolNames(d)).toContain(TOOL_GENERATE_IMAGE);
    // The ToolSearch menu is `deferredToolNames(eligible, …)`, so it lists the tool exactly when it is eligible.
    expect(deferredToolNames(fullActiveToolNames(d), [])).toContain(TOOL_GENERATE_IMAGE);
    expect(activeToolNamesWithDeferral(d, none)).not.toContain(TOOL_GENERATE_IMAGE);
    expect(activeToolNamesWithDeferral(d, new Set([TOOL_GENERATE_IMAGE]))).toContain(TOOL_GENERATE_IMAGE);
  });

  it('defers MCP names too, and activates one by exact name without pulling in its siblings', () => {
    const d = deps(everything);
    expect(activeToolNamesWithDeferral(d, none)).not.toContain(nth(MCP_NAMES, 0));
    const active = activeToolNamesWithDeferral(d, new Set([nth(MCP_NAMES, 0)]));
    expect(active).toContain(nth(MCP_NAMES, 0));
    expect(active).not.toContain(nth(MCP_NAMES, 1));
  });
});

describe('buildToolStatus', () => {
  it('emits exactly the 8 expected groups (guards against a group silently dropping)', () => {
    // The webview GROUP_ORDER has historically dropped the team group; this is the cheap structural
    // guard so a future extraction can't quietly omit a subsystem and still pass every other test.
    const snap = buildToolStatus(deps({}));
    const groups = snap.groups.map((g) => g.group).sort();
    expect(groups).toEqual(['browser', 'compass', 'core', 'design', 'image', 'memory', 'subagents', 'team', 'web']);
    expect(snap.groups).toHaveLength(9);
  });

  it('reports the image group like the browser group: the master switch, availability and the reason it is unavailable', () => {
    expect(group(buildToolStatus(deps({ imageEnabled: true, imageAvailability: { available: false, reason: 'noOpenRouterKey' } })), 'image'))
      .toEqual({ group: 'image', enabled: true, available: false, unavailableReason: 'noOpenRouterKey' });
    expect(group(buildToolStatus(deps({ imageEnabled: false, imageAvailability: { available: true } })), 'image'))
      .toEqual({ group: 'image', enabled: false, available: true });
  });

  it('marks group masters from the deps flags', () => {
    const snap = buildToolStatus(
      deps({ memoryService: memEnabled, compassService: compassEnabled, webEnabled: true, teamEnabled: true, teamAvailable: true }),
    );
    expect(group(snap, 'memory').enabled).toBe(true);
    expect(group(snap, 'compass').enabled).toBe(true);
    expect(group(snap, 'web').enabled).toBe(true);
    expect(group(snap, 'team').enabled).toBe(true);
    expect(group(snap, 'core').enabled).toBe(true);
  });

  it('reflects availability from service presence', () => {
    const snap = buildToolStatus(deps({ teamAvailable: false, browserAvailable: true }));
    expect(group(snap, 'team').available).toBe(false);
    expect(group(snap, 'browser').available).toBe(true);
    expect(group(snap, 'memory').available).toBe(false);
  });

  it('makes the browser tools eligible only for a session that has a browser, as their group\'s availability says', () => {
    const without = fullActiveToolNames(deps({ browserAvailable: false, browserEnabled: true }));
    for (const name of BROWSER_PI_TOOL_NAMES) expect(without, name).not.toContain(name);
    const within = fullActiveToolNames(deps({ browserAvailable: true, browserEnabled: true }));
    for (const name of BROWSER_PI_TOOL_NAMES) expect(within, name).toContain(name);
  });

  it('team group enabled reflects the raw flag even without availability', () => {
    const snap = buildToolStatus(deps({ teamEnabled: true, teamAvailable: false }));
    const team = snap.groups.find((g) => g.group === 'team')!;
    expect(team.enabled).toBe(true);
    expect(team.available).toBe(false);
  });

  it('core tools are always enabled; a toggleable tool is off when its group master is off', () => {
    const snap = buildToolStatus(deps({ memoryService: memDisabled }));
    const core = snap.tools.find((t) => !t.toggleable)!;
    expect(core.enabled).toBe(true);
    const memTool = snap.tools.find((t) => t.group === 'memory');
    expect(memTool).toBeDefined();
    expect(memTool!.enabled).toBe(false);
  });

  it('a toggleable tool is off when its group is on but the tool is per-tool disabled', () => {
    const memName = nth(MEMORY_PI_TOOL_NAMES, 0);
    const snap = buildToolStatus(deps({ memoryService: memEnabled, disabled: new Set([memName]) }));
    const memTool = snap.tools.find((t) => t.name === memName);
    expect(memTool).toBeDefined();
    expect(memTool!.enabled).toBe(false);
  });
});

describe('buildToolStatus: switches the host\'s own settings file holds', () => {
  const hostFile = (held: Record<string, unknown>): NonNullable<ToolStatusDeps['hostSettings']> => ({
    inspect: <T>(key: string) => (Object.hasOwn(held, key) ? { machineValue: held[key] as T } : {}),
  });

  // the settings store reports no machineValue for a client-only key, so these two switches never show set on host
  it('the manifest makes the image and design switches client-only', () => {
    const { clientOnlyKeys } = readContributedConfiguration(process.cwd());
    expect(clientOnlyKeys).toContain('damocles.design.enabled');
    expect(clientOnlyKeys).toContain('damocles.imageGeneration.enabled');
  });

  it.each(Object.keys(TOOL_GROUP_SETTINGS) as SwitchableToolGroup[])('marks %s setOnHost exactly when its key reports a machineValue', (name) => {
    const held = buildToolStatus(deps({ designEnabled: true, forgeAvailable: true, themeAvailable: true, artifactsAvailable: true, hostSettings: hostFile({ [TOOL_GROUP_SETTINGS[name]]: true }) }));
    expect(group(held, name).setOnHost).toBe(true);
    expect(group(buildToolStatus(deps({ designEnabled: true, forgeAvailable: true, themeAvailable: true, artifactsAvailable: true, hostSettings: hostFile({}) })), name)).not.toHaveProperty('setOnHost');
  });

  it('shows the GitHub and GitLab group only for a desktop chat, unavailable without an account, and makes its tools eligible only while switched on', () => {
    expect(buildToolStatus(deps({})).groups.map((entry) => entry.group)).not.toContain('forge');
    expect(buildToolStatus(deps({})).tools.some((tool) => tool.group === 'forge')).toBe(false);
    expect(group(buildToolStatus(deps({ forgeAvailable: true })), 'forge')).toEqual({ group: 'forge', enabled: true, available: false, unavailableReason: 'noForgeAccount' });
    expect(group(buildToolStatus(deps({ forgeAvailable: true, forgeUnavailable: undefined })), 'forge')).toEqual({ group: 'forge', enabled: true, available: true });
    // servers not read yet are not none
    expect(group(buildToolStatus(deps({ forgeAvailable: true, forgeUnavailable: 'forgeServersUnread' })), 'forge')).toEqual({ group: 'forge', enabled: true, available: false, unavailableReason: 'forgeServersUnread' });
    expect(fullActiveToolNames(deps({ forgeAvailable: true }))).toEqual(expect.arrayContaining(['ForgePipelines', 'ForgeComment']));
    expect(fullActiveToolNames(deps({ forgeAvailable: true, forgeEnabled: false }))).not.toContain('ForgePipelines');
    expect(fullActiveToolNames(deps({ forgeAvailable: false }))).not.toContain('ForgePipelines');
  });

  it('shows the theme group only where the theme tools exist (never in VS Code), and makes them eligible only while switched on and outside a design chat', () => {
    const vscode = buildToolStatus(deps({}));
    expect(vscode.groups.map((entry) => entry.group)).not.toContain('theme');
    expect(vscode.tools.some((tool) => tool.group === 'theme')).toBe(false);
    expect(fullActiveToolNames(deps({}))).not.toContain('ThemeSet');
    expect(group(buildToolStatus(deps({ themeAvailable: true })), 'theme')).toEqual({ group: 'theme', enabled: true, available: true });
    // a chat on a remote host: the app the tools change is closed, or too old
    for (const reason of ['themeAppClosed', 'themeAppOutdated'] as const) {
      expect(group(buildToolStatus(deps({ themeAvailable: true, themeUnavailable: reason })), 'theme')).toEqual({ group: 'theme', enabled: true, available: false, unavailableReason: reason });
    }
    expect(buildToolStatus(deps({ themeAvailable: true })).tools.filter((tool) => tool.group === 'theme').map((tool) => tool.name)).toEqual(['ThemeRead', 'ThemeSet', 'ThemeSchedule']);
    expect(fullActiveToolNames(deps({ themeAvailable: true }))).toEqual(expect.arrayContaining(['ThemeRead', 'ThemeSet', 'ThemeSchedule']));
    expect(fullActiveToolNames(deps({ themeAvailable: true, themeEnabled: false }))).not.toContain('ThemeSet');
    expect(fullActiveToolNames(deps({ themeAvailable: true, disabled: new Set(['ThemeSchedule']) }))).not.toContain('ThemeSchedule');
    const design = fullActiveToolNames(deps({ themeAvailable: true, designEnabled: true, designRole: true }));
    for (const name of ['ThemeRead', 'ThemeSet', 'ThemeSchedule']) expect(design).not.toContain(name);
  });

  it('marks a group setOnHost and the tool list toolsSetOnHost only for a key whose machineValue is set', () => {
    const snap = buildToolStatus(deps({ hostSettings: hostFile({ 'damocles.browser.enabled': true, 'damocles.tools.disabled': [] }) }));
    expect(group(snap, 'browser').setOnHost).toBe(true);
    for (const name of ['memory', 'compass', 'web', 'image', 'team', 'subagents', 'core']) expect(group(snap, name), name).not.toHaveProperty('setOnHost');
    expect(snap.toolsSetOnHost).toBe(true);
  });

  it('leaves both absent without host settings (this computer\'s core) or when the host file holds neither', () => {
    for (const snap of [buildToolStatus(deps({})), buildToolStatus(deps({ hostSettings: hostFile({}) }))]) {
      expect(snap.groups.some((g) => 'setOnHost' in g)).toBe(false);
      expect(snap).not.toHaveProperty('toolsSetOnHost');
    }
  });
});

describe('activeToolNamesWithDeferral — per-tool MCP exposure', () => {
  const RESOLVE = 'mcp__context7__resolve_library_id';
  const DOCS = 'mcp__context7__query_docs';

  it('an Always-loaded MCP tool is active from the first turn; a deferred one waits for ToolSearch', () => {
    const d = deps({ mcpEnabled: true, mcpToolNames: [RESOLVE, DOCS], mcpDeferrableToolNames: [DOCS] });
    const active = activeToolNamesWithDeferral(d, new Set());
    expect(active).toContain(RESOLVE);
    expect(active).not.toContain(DOCS);
    expect(activeToolNamesWithDeferral(d, new Set([DOCS]))).toContain(DOCS);
  });

  it('an Off tool is in neither set: `disabled` removes it from eligibility, so no activation brings it back', () => {
    const d = deps({ mcpEnabled: true, mcpToolNames: [RESOLVE, DOCS], mcpDeferrableToolNames: [DOCS], disabled: new Set([RESOLVE]) });
    expect(fullActiveToolNames(d)).not.toContain(RESOLVE);
    expect(activeToolNamesWithDeferral(d, new Set([RESOLVE]))).not.toContain(RESOLVE);
  });
});

describe('the MCP resource tools in the active set', () => {
  const RESOURCES = [...MCP_RESOURCE_TOOL_NAMES];

  it('are eligible only while MCP is on and a visible server offers resources with exposure on', () => {
    expect(fullActiveToolNames(deps({ mcpEnabled: true, mcpResourceExposure: null }))).not.toContain('read_mcp_resource');
    expect(fullActiveToolNames(deps({ mcpEnabled: false, mcpResourceExposure: 'direct' }))).not.toContain('read_mcp_resource');
    expect(fullActiveToolNames(deps({ mcpEnabled: true, mcpResourceExposure: 'deferred' }))).toEqual(expect.arrayContaining(RESOURCES));
  });

  it('wait for ToolSearch while every resource server is deferred, and are active from the first turn when one is Always loaded', () => {
    const deferred = deps({ mcpEnabled: true, mcpResourceExposure: 'deferred' });
    for (const name of RESOURCES) expect(activeToolNamesWithDeferral(deferred, new Set()), name).not.toContain(name);
    expect(activeToolNamesWithDeferral(deferred, new Set(RESOURCES))).toEqual(expect.arrayContaining(RESOURCES));

    const direct = deps({ mcpEnabled: true, mcpResourceExposure: 'direct' });
    expect(activeToolNamesWithDeferral(direct, new Set())).toEqual(expect.arrayContaining(RESOURCES));
  });

  it('a name in damocles.tools.disabled stays out', () => {
    const d = deps({ mcpEnabled: true, mcpResourceExposure: 'direct', disabled: new Set(['read_mcp_resource']) });
    expect(fullActiveToolNames(d)).not.toContain('read_mcp_resource');
    expect(fullActiveToolNames(d)).toContain('list_mcp_resources');
  });
});

describe('design tools in the active set (PD-15, PD-25)', () => {
  const full = designRuleSet({ designPreview: true });
  const reduced = designRuleSet({ designPreview: false });

  it('adds no tools while design mode is off, and still sends the group so Settings can turn it on', () => {
    const off = deps({ designEnabled: false });
    expect(fullActiveToolNames(off).filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual([]);
    const snapshot = buildToolStatus(off);
    expect(group(snapshot, 'design')).toEqual({ group: 'design', enabled: false, available: true });
    expect(snapshot.tools.some((t) => t.group === 'design')).toBe(false);
  });

  it('adds the parent tools to a main chat while design mode is on: DesignParity on FULL only, whatever the browser setting', () => {
    expect(fullActiveToolNames(deps({ designEnabled: true })).filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual(['StartDesign', 'DesignParity']);
    expect(fullActiveToolNames(deps({ designEnabled: true, browserEnabled: false })).filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual(['StartDesign', 'DesignParity']);
    expect(fullActiveToolNames(deps({ designEnabled: true, ruleSet: designRuleSet({ designPreview: false }) })).filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual(['StartDesign']);
    expect(group(buildToolStatus(deps({ designEnabled: true })), 'design')).toEqual({ group: 'design', enabled: true, available: true });
  });

  it('gives a design chat its rule set\'s built tools, and no plan mode, StartDesign or team tools', () => {
    for (const [ruleSet, own] of [[full, ['DesignScreenshot', 'PreviewJourney', 'DeclareTweaks', 'OpenPreview']], [reduced, []]] as const) {
      const names = fullActiveToolNames(deps({ designEnabled: true, designRole: true, ruleSet, teamAvailable: true, teamEnabled: true }));
      expect(names.filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual(['Inventory', 'ExtractTokens', 'ImportAsset', 'RecordDecision', 'DesignCheck', 'FinishDesign', 'LoadDesignSkill', 'MapReference', 'RemoveDesignFile', ...own]);
      for (const gone of ['EnterPlanMode', 'ExitPlanMode', 'StartDesign', 'DesignParity', ...TEAM_MAIN_PI_TOOL_NAMES]) expect(names).not.toContain(gone);
    }
  });

  it('defers ImportAsset in a main chat with artifacts, in the artifacts group, and keeps it a design chat\'s own active tool', () => {
    const main = deps({ artifactsAvailable: true });
    expect(fullActiveToolNames(main)).toContain('ImportAsset');
    expect(activeToolNamesWithDeferral(main, new Set())).not.toContain('ImportAsset');
    expect(activeToolNamesWithDeferral(main, new Set(['ImportAsset']))).toContain('ImportAsset');
    expect(fullActiveToolNames(deps({ artifactsAvailable: true, artifactsEnabled: false }))).not.toContain('ImportAsset');
    const design = deps({ designEnabled: true, designRole: true, artifactsAvailable: true });
    expect(activeToolNamesWithDeferral(design, new Set())).toContain('ImportAsset');
    expect(loadableToolNames(deferredToolNames(fullActiveToolNames(design), [], true), { browser: true, forge: true, theme: true, relayedTool: () => true }, true)).not.toContain('ImportAsset');
    expect(group(buildToolStatus(design), 'artifacts')).toEqual({ group: 'artifacts', enabled: true, available: false });
    expect(group(buildToolStatus(main), 'artifacts')).toEqual({ group: 'artifacts', enabled: true, available: true });
  });

  it('lists ImportAsset in a main chat\'s Artifacts group, switched by artifacts, and in a design chat\'s Design group', () => {
    const rows = (overrides: Partial<ToolStatusDeps>) => buildToolStatus(deps(overrides)).tools.filter((tool) => tool.name === 'ImportAsset');
    expect(rows({ artifactsAvailable: true })).toEqual([expect.objectContaining({ group: 'artifacts', toggleable: true, enabled: true, description: expect.stringContaining('artifact') })]);
    expect(rows({ artifactsAvailable: true, artifactsEnabled: false, designEnabled: true })).toEqual([expect.objectContaining({ group: 'artifacts', enabled: false })]);
    expect(rows({ artifactsAvailable: true, disabled: new Set(['ImportAsset']) })).toEqual([expect.objectContaining({ group: 'artifacts', enabled: false })]);
    expect(rows({ artifactsAvailable: false, designEnabled: true })).toEqual([]);
    expect(rows({ designEnabled: true, designRole: true, artifactsAvailable: true, artifactsEnabled: false })).toEqual([expect.objectContaining({ group: 'design', enabled: true, description: expect.stringContaining('design') })]);
  });

  it('keeps a design chat\'s memory reads and drops its memory writes, which reach outside its folder', () => {
    const names = fullActiveToolNames(deps({ designEnabled: true, designRole: true, memoryService: memEnabled }));
    const reads = ['SearchMemories', 'GetMemoryDetails', 'ListNotes', 'GetMemoryHistory', 'GetRelatedMemories'];
    // Every memory tool is a read or a write here, so a new memory tool must be sorted before a design chat gets it.
    expect([...MEMORY_PI_TOOL_NAMES].sort()).toEqual([...reads, ...MEMORY_WRITE_PI_TOOL_NAMES].sort());
    for (const write of MEMORY_WRITE_PI_TOOL_NAMES) expect(names).not.toContain(write);
    for (const read of ['SearchMemories', 'GetMemoryDetails', 'ListNotes', 'GetMemoryHistory', 'GetRelatedMemories']) expect(names).toContain(read);
    expect(fullActiveToolNames(deps({ designEnabled: true, memoryService: memEnabled }))).toContain('SaveMemory');
  });

  it('keeps a design chat\'s role while the setting is off, without its design tools', () => {
    const names = fullActiveToolNames(deps({ designEnabled: false, designRole: true }));
    expect(names.filter((n) => DESIGN_PI_TOOL_NAMES.has(n))).toEqual([]);
    expect(names).not.toContain('EnterPlanMode');
  });

  it('lets a design chat load only the read browser tools, and ToolSearch lists exactly the loadable set', () => {
    const chat = deps({ designEnabled: true, designRole: true, browserAvailable: true, browserEnabled: true });
    const eligible = fullActiveToolNames(chat);
    const browser = eligible.filter((n) => BROWSER_PI_TOOL_NAMES.includes(n));
    expect(new Set(browser)).toEqual(DESIGN_BROWSER_TOOL_NAMES);
    expect(eligible).not.toContain('BrowserClick');
    const loadable = loadableToolNames(deferredToolNames(eligible, []), { browser: true, forge: true, theme: true, relayedTool: () => true }, true);
    expect(loadable.filter((n) => BROWSER_PI_TOOL_NAMES.includes(n)).sort()).toEqual([...DESIGN_BROWSER_TOOL_NAMES].sort());
    const parent = loadableToolNames(deferredToolNames(fullActiveToolNames(deps({ browserAvailable: true, browserEnabled: true })), []), { browser: true, forge: true, theme: true, relayedTool: () => true }, false);
    expect(parent).toContain('BrowserClick');
  });
});
