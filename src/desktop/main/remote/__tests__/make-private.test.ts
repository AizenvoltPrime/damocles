import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findOnAbsolutePathAsync } from '../../../../core/system-tools';
import { runProcess, type RunOutput } from '../../../../core/process-launcher';
import { damoclesSecretEntries } from '../../../../core/damocles-secrets';
import { gitExecutable } from '../../../../core/git-executable';
import { buildPosixPrivatize, buildPosixRepair, buildWindowsPrivatize, buildWindowsRepair, carryRepair, privatizeOutcome, repairLine, repairOutcome, type PrivatizeOutcome, type RepairOutcome } from '../../../../core/private-home';
import PRIVATIZE_POSIX from '../../../../core/private-home/privatize-posix.sh';
import PRIVATIZE_WINDOWS from '../../../../core/private-home/privatize-windows.ps1';
import REPAIR_POSIX from '../../../../core/private-home/repair-posix.sh';
import REPAIR_WINDOWS from '../../../../core/private-home/repair-windows.ps1';
import { machineRunKey, runKeyOf } from '../../../daemon/machine-id';
import { reconnectWorktreeCommand } from '../../../../shared/repair-commands';
import { WINDOWS_STDIO_SETUP } from '../bootstrap/stage0';
import { absentDrive, codexRanIn, grantSid, insertAfter, joinedAt, MADE_UP, permissionsDenied, powerShell, protectedStaleAce, runPowerShell, runSh, scratchDir, SHORT_PATHS, windowsAccounts } from '../bootstrap/__tests__/shells';

// pinned as scripts/server-targets.ts ALPINE_TARGET_IMAGE pins it
const ALPINE = 'alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a';
const MARKER = '@@DAMOCLES ';
const SECRETS = 'sshKeys:ssh;piAuth:pi/agent/auth.json;mcpOAuth:mcp/oauth;browserProfile:browser-profile;browserProfiles:browser-profiles;configFile:mcp.json;configFile:pi/agent/models.json';
const PARAMETERS = /# BEGIN PARAMETERS\r?\n[\s\S]*?# END PARAMETERS/;

// The stage's status lines without their marker, as the ssh stage runner hands them on.
const stageLines = (output: string): string[] => output.split(/\r?\n/).flatMap((line) => {
  const at = line.indexOf(MARKER);
  return at < 0 ? [] : [line.slice(at + MARKER.length)];
});

/** The stage with the one place that is from replaced; throws when there is none, so no case runs an unchanged stage. */
function swap(stage: string, from: string, to: string): string {
  if (stage.split(from).length !== 2) throw new Error(`the stage does not hold ${from} once`);
  return stage.replace(from, () => to);
}
const SYSTEM_PATH = '\nPATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin\n';
const withPath = (folder: string) => (stage: string): string => swap(stage, SYSTEM_PATH, `\nPATH=${folder}\n`);
// a folder with every program of the system but the names given, for withPath
const toolsWithout = (folder: string, ...names: readonly string[]): string => `mkdir ${folder} && for f in /usr/bin/* /bin/* /usr/sbin/* /sbin/*; do case \${f##*/} in ${names.join('|')}) ;; *) ln -sf "$f" ${folder}/ ;; esac; done`;
// the shells a target's /bin/sh is, by the end of a case's name: BusyBox' own, dash, and bash as sh, which BASH_AS_SH makes
const SHELLS = { Ash: '/bin/sh', Dash: '/usr/bin/dash', Bash: '/opt/bash/sh' } as const;
const BASH_AS_SH = 'mkdir /opt/bash && ln -s /bin/bash /opt/bash/sh';
// every program of the system but one that shows an ACL, for withPath('/opt/noaclreader')
const NO_ACL_READER = `${toolsWithout('/opt/noaclreader', 'getfacl', 'setfacl', 'ls')}; ln -s /bin/busybox /opt/noaclreader/ls`;
// an awk that is killed where the classification runs it, told by the variable only that one gets, for withPath('/opt/killedawk')
const KILLED_AWK = `${toolsWithout('/opt/killedawk', 'awk')}\nprintf '%s\\n' '#!/bin/sh' '[ -z "\${CL_SERVER+x}" ] || kill -KILL $$' 'exec /usr/bin/awk "$@"' > /opt/killedawk/awk && chmod 755 /opt/killedawk/awk`;

// The Windows read repair whose classification is blind, as to an entry another account could change only right after it was judged; and
// unseen, whose look before anything is deleted is blind too.
const blind = (stage: string): string => swap(stage, '# BEGIN MAIN', "function Get-DamoclesExposure([string]$data) { @{ folder = $data; exposure = 'read'; entry = $data; access = 'read'; whoKind = 'everyone'; whoName = ''; acl = 0; sshKeys = 0 } }\n# BEGIN MAIN");
const unseen = (stage: string): string => swap(blind(stage), '$changeable = [Damocles.Entries]::FirstChangeable($top, $trusted)', '$changeable = $null');

// a Windows stage as a computer joined to a domain runs it
const joined = (home: string) => (stage: string): string => joinedAt(home).reduce((text, [from, to]) => swap(text, from, to), stage);

// pi's sign-in file by its text, undefined for none, with one name beside it, a folder where it ends in /, and whether that holds no
// credential for certain
const authCases: readonly (readonly [string, string | undefined, string | undefined, boolean])[] = [
  ['empty', '{}', undefined, true], ['spaced', ' {\r\n\t}\n', undefined, true], ['locked', '{}', 'auth.json.lock/', true], ['lockAlone', undefined, 'auth.json.lock/', true],
  ['copied', '{}', 'auth.json.tmp', false], ['copyAlone', undefined, 'auth.json~', false], ['lockFile', '{}', 'auth.json.lock', false], ['folderBeside', '{}', 'auth.json.d/', false],
  ['blank', '', undefined, false], ['cut', '{', undefined, false], ['padded', '{}\0\0', undefined, false], ['list', '[]', undefined, false], ['null', 'null', undefined, false],
  ['provider', '{"anthropic":{"type":"api_key","key":"k"}}', undefined, false], ['unknownType', '{"anthropic":{"type":"other"}}', undefined, false],
];

describe('the read repair\'s stage text', () => {
  it('replaces only the POSIX parameter block, with the secret entries and the install folder as quoted literals', () => {
    const text = buildPosixPrivatize({ secrets: damoclesSecretEntries(), installFolder: "/opt/my 'x' $y" });
    expect(text).toBe(PRIVATIZE_POSIX.replace(PARAMETERS, `# BEGIN PARAMETERS\nD_SECRETS='${SECRETS}'\nD_INSTALL_FOLDER='/opt/my '\\''x'\\'' $y'\n# END PARAMETERS`));
    expect(buildPosixPrivatize({ secrets: damoclesSecretEntries() })).toContain("\nD_INSTALL_FOLDER=''\n");
  });

  it('replaces only the Windows parameter block, with each value as a PowerShell literal', () => {
    const text = buildWindowsPrivatize({ secrets: damoclesSecretEntries() });
    expect(text).toBe(PRIVATIZE_WINDOWS.replace(PARAMETERS, `# BEGIN PARAMETERS\n$D_SECRETS = '${SECRETS}'\n# END PARAMETERS`));
  });

  it('refuses an entry outside the home, one the parameter\'s separators would split, and an install folder on two lines', () => {
    for (const entry of ['/etc/passwd', '../x', 'a/../b', 'a:b', 'a;b', 'a\nb', '', 'ssh/']) {
      expect(() => buildPosixPrivatize({ secrets: [{ kind: 'sshKeys', path: entry }] }), entry).toThrow(RangeError);
      expect(() => buildWindowsPrivatize({ secrets: [{ kind: 'sshKeys', path: entry }] }), entry).toThrow(RangeError);
    }
    expect(() => buildPosixPrivatize({ secrets: damoclesSecretEntries(), installFolder: '/opt/a\nb' })).toThrow();
  });
});

describe('the read repair\'s outcome', () => {
  const evidence = { folder: '/home/ci/.damocles', exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 2 };

  it('is the deleted entries in order once the stage said privated and exited 0', () => {
    const lines = [
      '{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}',
      '{"kind":"exposed","secret":"signIn","entry":"pi/agent/auth.json","provider":"github-copilot"}',
      '{"kind":"exposed","secret":"apiKey","entry":"pi/agent/auth.json","provider":"anthropic"}',
      '{"kind":"exposed","secret":"mcp","entry":"mcp/oauth/sha256-ab"}',
      '{"kind":"exposed","secret":"browserProfile","entry":"browser-profile"}',
      '{"kind":"privated"}',
    ];
    expect(privatizeOutcome(lines, 0)).toEqual({ ok: true, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
      { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-ab' },
      { secret: 'browserProfile', entry: 'browser-profile' },
    ] });
    expect(privatizeOutcome(['{"kind":"privated"}'], 0)).toEqual({ ok: true, exposed: [] });
  });

  it('is needsFullRepair with the classification\'s evidence, and notMadePrivate with the folder and the OS\'s reason', () => {
    expect(privatizeOutcome([JSON.stringify({ kind: 'fail', code: 'needsFullRepair', params: evidence })], 1)).toEqual({ ok: false, code: 'needsFullRepair', params: evidence });
    expect(privatizeOutcome(['{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"Operation not permitted"}}'], 1))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'Operation not permitted' } });
  });

  it('is notDeleted with what stayed once the folder is private, and keeps what stayed on every other failure', () => {
    const deleted = '{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}';
    const stayed = '{"kind":"kept","secret":"browserProfile","entry":"browser-profile"}';
    const exposed = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }];
    const kept = [{ secret: 'browserProfile', entry: 'browser-profile' }];
    const notDeleted = '{"kind":"fail","code":"notDeleted","params":{}}';
    expect(privatizeOutcome([deleted, stayed, notDeleted], 1)).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed, kept });
    expect(privatizeOutcome([stayed, notDeleted], 1)).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [], kept });
    expect(privatizeOutcome([deleted, stayed], null)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, exposed, kept });
    expect(privatizeOutcome([stayed, '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"x"}}'], 1))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'x' }, kept });
    // a stage that names nothing that stayed, or says privated after it did
    for (const lines of [[deleted, notDeleted], [stayed, '{"kind":"privated"}']]) expect(privatizeOutcome(lines, 0), lines.join(' ')).toMatchObject({ ok: false, code: 'stageFailed', params: { code: 'protocol' } });
  });

  it('names a config file whose typed tokens others could read, which stays', () => {
    expect(privatizeOutcome(['{"kind":"exposed","secret":"configTokens","entry":"mcp.json"}', '{"kind":"exposed","secret":"configTokens","entry":"pi/agent/models.json"}', '{"kind":"privated"}'], 0))
      .toEqual({ ok: true, exposed: [{ secret: 'configTokens', entry: 'mcp.json' }, { secret: 'configTokens', entry: 'pi/agent/models.json' }] });
    expect(privatizeOutcome(['{"kind":"exposed","secret":"configTokens","entry":"settings.json"}', '{"kind":"privated"}'], 0)).toMatchObject({ code: 'stageFailed' });
  });

  it('reads on past a line it refuses, so every deleted entry stays named, and the stage\'s own failure still wins', () => {
    const deleted = '{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}';
    const exposed = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }];
    expect(privatizeOutcome(['not json', deleted, '{"kind":"privated"}'], 0)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'protocol' }, exposed });
    expect(privatizeOutcome(['not json', deleted, '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"x"}}'], 1)).toMatchObject({ code: 'notMadePrivate', exposed });
  });

  it('shows a deleted entry another account named with a format or control character as U+FFFD', () => {
    for (const char of ['\u202e', '\u00ad', '\u200b', '\u200d', '\u007f', '\u{E0041}']) {
      expect(privatizeOutcome([JSON.stringify({ kind: 'exposed', secret: 'mcp', entry: `mcp/oauth/a${char}b` }), '{"kind":"privated"}'], 0), char).toEqual({ ok: true, exposed: [{ secret: 'mcp', entry: 'mcp/oauth/a\uFFFDb' }] });
    }
  });

  it('carries the cause a stage gives in place of the OS\'s reason, and refuses one it does not know', () => {
    const fail = (params: object): string => JSON.stringify({ kind: 'fail', code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', ...params } });
    for (const cause of ['leadsToHome', 'notEntered', 'stillOpen', 'toolMissing', 'script']) {
      expect(privatizeOutcome([fail({ reason: 'find', cause })], 1), cause).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'find', cause } });
    }
    expect(privatizeOutcome([fail({ reason: 'x', cause: 'other' })], 1)).toMatchObject({ code: 'stageFailed' });
  });

  it('is stageFailed for a line outside the protocol, a stage that ended without privated, and a killed one', () => {
    const protocol = { ok: false, code: 'stageFailed', params: { code: 'protocol' } };
    for (const line of [
      'not json',
      '{"kind":"exposed","secret":"signIn","entry":"pi/agent/auth.json"}',
      '{"kind":"exposed","secret":"sshKey","entry":"ssh/id","provider":"anthropic"}',
      '{"kind":"exposed","secret":"apiKey","entry":"pi/agent/auth.json","provider":"Bad Name"}',
      '{"kind":"exposed","secret":"sshKey","entry":"../outside"}',
      '{"kind":"exposed","secret":"password","entry":"ssh/id"}',
      JSON.stringify({ kind: 'fail', code: 'needsFullRepair', params: { ...evidence, access: 'own' } }),
      JSON.stringify({ kind: 'fail', code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'x'.repeat(4097) } }),
      '{"kind":"fail","code":"somethingElse","params":{}}',
      // an entry outside the secrets the stage was sent, or one of another kind
      '{"kind":"exposed","secret":"sshKey","entry":"settings.json"}',
      '{"kind":"exposed","secret":"sshKey","entry":"ssh/a/b"}',
      '{"kind":"exposed","secret":"mcp","entry":"ssh/id_ed25519"}',
      '{"kind":"exposed","secret":"browserProfile","entry":"browser-profile/Default"}',
      '{"kind":"exposed","secret":"signIn","entry":"pi/agent/auth.json.lock","provider":"anthropic"}',
    ]) expect(privatizeOutcome([line, '{"kind":"privated"}'], 0), line).toEqual(protocol);
    expect(privatizeOutcome([], null)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' } });
    expect(privatizeOutcome(['{"kind":"privated"}'], 2)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '2' } });
  });

  it('keeps the entries already deleted on every failure, so the user still learns what to revoke', () => {
    const deleted = '{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}';
    const exposed = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }];
    expect(privatizeOutcome([deleted], 1)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '1' }, exposed });
    expect(privatizeOutcome([deleted], null)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, exposed });
    expect(privatizeOutcome([deleted, 'not json'], 0)).toEqual({ ok: false, code: 'stageFailed', params: { code: 'protocol' }, exposed });
    expect(privatizeOutcome([deleted, '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"Operation not permitted"}}'], 1))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'Operation not permitted' }, exposed });
  });

  it('shows a format character in a path or reason as U+FFFD rather than refusing the line', () => {
    expect(privatizeOutcome(['{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/c\\u202ei/.damocles","reason":"a\\u200bb"}}'], 1))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/c\uFFFDi/.damocles', reason: 'a\uFFFDb' } });
    const params = { ...evidence, entry: '/home/ci/.damocles/x\u2066y', whoName: 'bo\u202eb' };
    expect(privatizeOutcome([JSON.stringify({ kind: 'fail', code: 'needsFullRepair', params })], 1))
      .toEqual({ ok: false, code: 'needsFullRepair', params: { ...evidence, entry: '/home/ci/.damocles/x\uFFFDy', whoName: 'bo\uFFFDb' } });
    expect(privatizeOutcome([JSON.stringify({ kind: 'fail', code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'x'.repeat(4096) } })], 1))
      .toMatchObject({ code: 'notMadePrivate' });
  });
});

describe('the auth.json reader the POSIX stage runs with the installed server\'s Node', () => {
  it('names each provider with an oauth or api_key credential, and nothing else in the file', async () => {
    const js = /^AUTH_PROVIDERS_JS='([^']*)'$/m.exec(PRIVATIZE_POSIX)?.[1];
    expect(js).toBeDefined();
    const file = path.join(scratchDir('auth-'), 'auth.json');
    writeFileSync(file, JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'r', access: 'a' }, anthropic: { type: 'api_key', key: 'sk' }, odd: { type: 'other' }, flat: 'x' }));
    const output = await runProcess({ file: process.execPath, args: ['-e', js!, file], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
    expect(output.stdout.toString('utf8').split('\n').filter(Boolean)).toEqual(['oauth\tgithub-copilot', 'api_key\tanthropic']);
  });
});

describe('the POSIX stage\'s guard on what it deletes, in a real sh', () => {
  it('takes only a sent secret entry or a name directly in a folder of them, and never an empty, . or .. part or a line break or tab', async () => {
    const definitions = buildPosixPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    // each a shell word
    const cases: Array<[string, boolean]> = [
      ["'ssh/id_ed25519'", true], ["'ssh'", true], ["'pi/agent/auth.json'", true], ["'mcp/oauth/sha256-a'", true], ["'browser-profiles/box'", true], ["'browser-profile'", true],
      ["''", false], ["'.'", false], ["'..'", false], ["'ssh/'", false], ["'/ssh'", false], ["'ssh//x'", false], ["'ssh/.'", false], ["'ssh/..'", false], ["'mcp/oauth/../../hooks.json'", false],
      ["'settings.json'", false], ["'ssh/a/b'", false], ["'mcp'", false], ["'browser-profile/Default'", false], ["'pi/agent/models.json'", false], ["'mcp.json'", false],
      ['"$(printf \'mcp/oauth/x\\nb\')"', false], ['"$(printf \'mcp/oauth/x\\tb\')"', false], ['"$(printf \'mcp/oauth/x\\rb\')"', false],
    ];
    const script = [definitions, "ex_tab=$(printf '\\t')", ...cases.map(([word]) => `if secret_entry_ok ${word}; then echo yes; else echo no; fi`)].join('\n');
    const output = await runSh(script);
    expect(output.stdout.toString('utf8').split('\n').filter(Boolean), output.stderr.toString('utf8')).toEqual(cases.map(([, ok]) => (ok ? 'yes' : 'no')));
  });
});

describe('the POSIX stages\' look for a credential in pi\'s sign-in file, in a real sh', () => {
  it('takes only an empty JSON object, alone or beside pi\'s lock, an empty folder, as none', { timeout: 60_000 }, async () => {
    for (const stage of [buildPosixPrivatize({ secrets: damoclesSecretEntries() }), buildPosixRepair({ secrets: damoclesSecretEntries() })]) {
      const cases = authCases.flatMap(([name, text, beside]) => [
        `mkdir "$dir/${name}"`,
        ...(text === undefined ? [] : [`printf '${text.replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\0', '\\000')}' > "$dir/${name}/auth.json"`]),
        ...(beside === undefined ? [] : [beside.endsWith('/') ? `mkdir "$dir/${name}/${beside}"` : `: > "$dir/${name}/${beside}"`]),
        `if no_credentials "$dir/${name}/auth.json"; then echo none; else echo some; fi`,
      ]);
      const output = await runSh([stage.split('# BEGIN MAIN')[0]!, 'dir=$(mktemp -d)', ...cases, 'rm -rf "$dir"'].join('\n'));
      expect(output.stdout.toString('utf8').split('\n').filter(Boolean), output.stderr.toString('utf8')).toEqual(authCases.map(([, , , none]) => (none ? 'none' : 'some')));
    }
  });
});

describe('the read repair in a Linux container', async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const linux = docker !== undefined && (await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 })).stdout.toString('utf8').trim() === 'linux';
  // the installed server's Node, which names the providers of auth.json as the real one reads them
  const fakeNode = "mkdir -p -m 700 .damocles/server/1.0.0-linux-x64/node && : > .damocles/server/1.0.0-linux-x64/server-package.json && printf '#!/bin/sh\\nprintf \"oauth\\\\tgithub-copilot\\\\napi_key\\\\tanthropic\\\\n\"\\n' > .damocles/server/1.0.0-linux-x64/node/node && chmod 700 .damocles/server/1.0.0-linux-x64/node/node";
  // the temporary files and the lists of what stays, every entry that grants anything to a group or other, then every secret-holding
  // entry left, after the stage
  const after = "printf '%s\\n' '-- temp'; ls -d /tmp/tmp.* 2>/dev/null; printf '%s\\n' '-- lists'; ls -A .damocles/server 2>/dev/null | grep kept; printf '%s\\n' '-- log'; cat /tmp/stage.log; printf '%s\\n' '-- open'; find .damocles -perm /077 ! -type l | sort; printf '%s\\n' '-- left'; find .damocles/ssh .damocles/ssh.pub .damocles/pi .damocles/mcp .damocles/mcp.json .damocles/browser-profile .damocles/browser-profiles 2>/dev/null | sort; umask 022; : > .damocles/later; printf '%s\\n' '-- acl'; getfacl -R -P -s -p .damocles elsewhere 2>/dev/null | grep '^# file'";
  // a profile of dev's holding a folder of root's, which dev cannot delete
  const stuckProfile = 'mkdir -p .damocles/browser-profile/cache && : > .damocles/browser-profile/cache/file && mkdir -m 700 .damocles/server && mkdir .damocles/ssh && chown dev:dev .damocles/server .damocles/ssh .damocles/browser-profile';
  const readableKey = ': > .damocles/ssh/id_ed25519 && : > .damocles/ssh/id_ed25519.pub';
  const profile = { secret: 'browserProfile', entry: 'browser-profile' } as const;
  const key = { secret: 'sshKey', entry: 'ssh/id_ed25519' } as const;
  const stuckTokens = Array.from({ length: 61 }, (_, index) => `stuck-${index + 1}`);
  // stuck folders of dev's, each holding one of root's, taken away, then made again as nobody else may read them
  const freed = (names: readonly string[]): string => `mkdir -p aside && for n in ${names.join(' ')}; do mv ".damocles/mcp/oauth/$n" aside/; done && (umask 077 && for n in ${names.join(' ')}; do mkdir ".damocles/mcp/oauth/$n" && : > ".damocles/mcp/oauth/$n/tokens.json"; done)`;
  // root's setup, then dev's body before the stage, both in the case's home, or in another case's after it; run, what starts the stage
  // in place of a plain sh
  const cases: Record<string, { readonly root?: string; readonly dev: string; readonly home?: string; readonly edit?: (stage: string) => string; readonly run?: string }> = {
    // what the home's default ACL gave the folder goes, and what a link in it reaches keeps its own
    inheritedAcl: {
      root: 'setfacl -m d:u:bob:r-x .',
      dev: 'mkdir -m 755 .damocles elsewhere && mkdir -m 700 .damocles/server && : > .damocles/settings.json && ln -s ../elsewhere .damocles/link',
    },
    recursive: {
      dev: [
        'umask 022',
        'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server',
        fakeNode,
        'mkdir -p .damocles/ssh .damocles/pi/agent .damocles/mcp/oauth/sha256-a .damocles/mcp/oauth/sha256-b .damocles/browser-profile/Default .damocles/browser-profiles/ssh-remote+box .damocles/browser-profiles/ssh-remote+kept .damocles/projects/p',
        ': > .damocles/ssh/id_ed25519 && : > .damocles/ssh/id_ed25519.pub && (umask 077 && : > .damocles/ssh/id_ed25519-0123 && : > .damocles/ssh/id_ed25519-0123.pub)',
        'printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json && : > .damocles/pi/agent/models.json',
        ': > .damocles/mcp/oauth/sha256-a/tokens.json && (umask 077 && : > .damocles/mcp/oauth/sha256-b/tokens.json)',
        ': > .damocles/browser-profile/Default/Cookies && : > .damocles/browser-profiles/ssh-remote+box/Cookies',
        '(umask 077 && : > .damocles/browser-profiles/ssh-remote+kept/Cookies) && chmod 700 .damocles/browser-profiles/ssh-remote+kept',
        ': > .damocles/projects/p/notes.json && : > .damocles/settings.json',
      ].join(' && '),
    },
    privateGroup: {
      // sha256-b's file grants the private group read through an ACL entry, which is no other account either
      dev: "mkdir -m 750 .damocles && mkdir -m 700 .damocles/server && mkdir -m 750 .damocles/mcp .damocles/mcp/oauth .damocles/mcp/oauth/sha256-a .damocles/mcp/oauth/sha256-b && (umask 027 && : > .damocles/mcp/oauth/sha256-a/tokens.json) && (umask 077 && : > .damocles/mcp/oauth/sha256-b/tokens.json) && setfacl -m g:dev:r-- .damocles/mcp/oauth/sha256-b/tokens.json",
    },
    // names a stage line could be split at: an entry outside the secrets must never be deleted
    crafted: {
      dev: "mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir -p .damocles/mcp/oauth/sha256-a \".damocles/mcp/oauth/$(printf 'x\\nsshKey\\t')\" \".damocles/mcp/oauth/$(printf 'y\\nmcp\\t..')\" && : > .damocles/mcp/oauth/sha256-a/tokens.json && : > .damocles/settings.json",
    },
    // a sign-in file's sibling counts though the file itself is gone
    authSibling: {
      dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir -p .damocles/pi/agent && : > .damocles/pi/agent/auth.json~ && : > .damocles/pi/agent/models.json',
    },
    // a sign-in file without a credential; one in a folder of root's, which dev cannot delete, then the same as an earlier run listed it
    // while it held some, and once more when dev can
    emptyAuth: { dev: "mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir -p .damocles/pi/agent && printf '{}\\n' > .damocles/pi/agent/auth.json && mkdir .damocles/pi/agent/auth.json.lock" },
    emptyAuthStuck: { root: "mkdir -p .damocles/pi/agent && printf '{}' > .damocles/pi/agent/auth.json && mkdir -m 700 .damocles/server && chown dev:dev .damocles .damocles/pi .damocles/server", dev: ':' },
    emptyAuthListed: { home: 'emptyAuthStuck', dev: "(umask 077 && printf 'piAuth\\tpi/agent/auth.json\\n' > .damocles/server/repair-kept-earlier)" },
    emptyAuthFreed: { home: 'emptyAuthStuck', dev: "mv .damocles/pi aside && (umask 077 && mkdir -p .damocles/pi/agent && printf '{}' > .damocles/pi/agent/auth.json)" },
    // the marker alone makes the class write, whose evidence is then the marker
    markerOnly: {
      dev: 'mkdir -m 700 .damocles .damocles/server && (umask 077 && : > .damocles/server/repair-pending)',
    },
    links: {
      root: 'mkdir -m 755 /srv/outside && : > /srv/outside/Cookies && chmod 644 /srv/outside/Cookies && : > /srv/outside/key && chmod 644 /srv/outside/key',
      dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server .damocles/ssh && ln -s /srv/outside .damocles/browser-profile && ln -s /srv/outside/key .damocles/ssh/id_ed25519',
    },
    // a file with a second name outside, as a package store links it, whose mode that name shares
    secondName: {
      dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir store && echo x > store/file && chmod 644 store/file && ln store/file .damocles/linked',
    },
    write: {
      dev: "mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && (umask 077 && printf '{}' > .damocles/hooks.json) && : > .damocles/token && chmod 644 .damocles/token && setfacl -m u:bob:rw- .damocles/hooks.json",
    },
    // files of root's, which the classification trusts and dev cannot change
    rootOwned: {
      root: 'mkdir -p .damocles/mcp && mkdir -m 700 .damocles/server && for n in $(seq 1 30); do : > .damocles/mcp/root-$n; done && chown dev:dev .damocles .damocles/mcp .damocles/server',
      dev: `mkdir .damocles/ssh && ${readableKey}`,
    },
    // a file a running daemon deletes between find's listing and chmod
    vanishes: {
      dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && : > .damocles/gone',
      edit: (stage) => swap(stage, '-exec chmod go-rwx {} +', `-exec sh -c 'rm -f "$HOME/.damocles/gone"; exec chmod go-rwx "$@"' sh {} +`),
    },
    // the top itself is root's
    notMadePrivate: { root: `mkdir .damocles && ${stuckProfile}`, dev: readableKey },
    // a chmod that says nothing and changes nothing
    stillOpen: { dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server', edit: withPath('/opt/nochmod') },
    noFind: { dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server', edit: withPath('/opt/nofind') },
    stuck: { root: `mkdir .damocles && ${stuckProfile} && chown dev:dev .damocles`, dev: readableKey },
    // a key another run listed is gone since, and the profile still cannot go
    stuckAgain: { home: 'stuck', dev: "(umask 077 && printf 'sshKey\\tssh/id_ed25519\\n' > .damocles/server/repair-kept-other)" },
    // the folder is private by now, and so is the profile
    stuckGone: { home: 'stuck', dev: 'mv .damocles/browser-profile aside && (umask 077 && mkdir .damocles/browser-profile && : > .damocles/browser-profile/Cookies)' },
    // the disk takes the name of the list of what stays and none of its text
    unlisted: { root: `mkdir .damocles && ${stuckProfile} && chown dev:dev .damocles && { head -c 8192 /dev/zero > /mnt/fullList/fill; :; }`, dev: readableKey, edit: (stage) => swap(stage, 'mktemp "$top/server/.kept-XXXXXX"', 'mktemp /mnt/fullList/kept-XXXXXX') },
    unlistedAgain: { home: 'unlisted', dev: ':' },
    configTokens: { dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir -p .damocles/pi/agent && : > .damocles/mcp.json && (umask 077 && : > .damocles/pi/agent/models.json)' },
    many: {
      root: 'mkdir -p .damocles/mcp/oauth && for n in $(seq 1 61); do mkdir -p .damocles/mcp/oauth/stuck-$n/cache && : > .damocles/mcp/oauth/stuck-$n/cache/file && chown dev:dev .damocles/mcp/oauth/stuck-$n; done && chown dev:dev .damocles .damocles/mcp .damocles/mcp/oauth',
      dev: [
        'mkdir -m 700 .damocles/server', fakeNode, "printf '#!/bin/sh\\nfor n in $(seq 1 61); do printf \"api_key\\\\tprovider-%%s\\\\n\" $n; done\\n' > .damocles/server/1.0.0-linux-x64/node/node",
        'mkdir -p .damocles/pi/agent && printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json', 'for n in $(seq 1 62); do : > .damocles/mcp/oauth/loose-$n; done',
      ].join(' && '),
    },
    // Try again after it, once what held all but two of them is gone, those are private by now, beside an authorization nobody else could
    // read; then once more, when nothing holds the two
    manyFewer: { home: 'many', dev: `${freed(stuckTokens.filter((name) => !['stuck-7', 'stuck-8'].includes(name)))} && cp -pR .damocles/mcp/oauth/stuck-1 .damocles/mcp/oauth/unexposed` },
    manyAgain: { home: 'many', dev: freed(['stuck-7', 'stuck-8']) },
    // an earlier run could not delete the link that stood where the user's folder of keys is by now
    linkGone: {
      dev: "umask 077 && mkdir .damocles .damocles/server .damocles/ssh && : > .damocles/ssh/id_ed25519-1 && : > .damocles/ssh/id_ed25519-1.pub && printf 'sshKey\\tssh\\n' > .damocles/server/repair-kept-earlier",
    },
    // a cancel ends the stage while its temporary files are there
    ended: { dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server', edit: (stage) => swap(stage, '\necho "[privatize] closing', '\nkill -TERM $$; echo "[privatize] closing') },
    // nothing reads the stage's output any more, as after a dropped connection: its first line ends it
    ...Object.fromEntries(Object.entries(SHELLS).map(([name, shell]) => [`dropped${name}`, {
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir .damocles/ssh && ${readableKey}`,
      run: `{ ${shell} /tmp/privatize-dropped${name}.sh 2>/tmp/stage.log; echo "$?" > ended; } | :; sh -c "exit $(cat ended)"`,
    }])),
    // stage 1 refuses this server folder, and no chmod of the user's changes it
    rootServer: { root: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && chown dev:dev .damocles', dev: ':' },
    serverStillOpen: { dev: 'mkdir -m 755 .damocles && mkdir -m 750 .damocles/server', edit: withPath('/opt/noserverchmod') },
    // the temporary folder takes a file's name and none of its text
    fullTemp: { root: '{ head -c 8192 /dev/zero > /mnt/full/fill; :; }', dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir .damocles/ssh && ${readableKey}`, edit: (stage) => swap(stage, 'if ! items=$(mktemp) ||', 'if ! items=$(mktemp /mnt/full/XXXXXX) ||') },
    // a profile named with a control character, holding a folder of root's
    controlName: { root: `d=".damocles/mcp/oauth/$(printf 'a\\001b')" && mkdir -p "$d/cache" && : > "$d/cache/file" && mkdir -m 700 .damocles/server && chown dev:dev .damocles .damocles/server .damocles/mcp .damocles/mcp/oauth "$d"`, dev: ':' },
    controlNameAgain: { home: 'controlName', dev: 'mkdir aside && for d in .damocles/mcp/oauth/a*; do mv "$d" aside/ && (umask 077 && mkdir "$d"); done' },
    // the folder of keys is a link, and the name beside it no secret's
    sshLink: { dev: 'mkdir -m 755 .damocles keys && mkdir -m 700 .damocles/server && : > keys/id_ed25519 && ln -s ../keys .damocles/ssh && : > .damocles/ssh.pub' },
    // the classification's awk is killed, as for want of memory
    killedAwk: { dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir .damocles/ssh && ${readableKey}`, edit: withPath('/opt/killedawk') },
  };
  let results: Record<string, { readonly lines: string[]; readonly text: string[] }> = {};

  beforeAll(async () => {
    if (!linux) return;
    const stages = Object.entries(cases).map(([name, { edit }]) => [`cat > /tmp/privatize-${name}.sh <<'PRIVATIZE_STAGE'`, (edit ?? ((text: string) => text))(buildPosixPrivatize({ secrets: damoclesSecretEntries() })), 'PRIVATIZE_STAGE'].join('\n'));
    const devScript = Object.entries(cases).map(([name, { dev, home, run }]) => `printf '== %s\\n' ${name}\n(HOME=/home/dev/${home ?? name}; cd "$HOME" && ${dev} && ${run ?? `sh /tmp/privatize-${name}.sh 2>/tmp/stage.log`}; printf '%s %s\\n' '-- exit' "$?"; ${after})`).join('\n');
    // GNU ls, which marks an ACL by a +, and no getfacl
    const noGetfacl = [
      buildPosixPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      'HOME=/home/dev/noGetfacl; cd "$HOME"; umask 077; : > plain; : > acl; : > group; setfacl -m u:bob:r-- acl; chmod g+r group',
      // then with BusyBox' ls, which marks none
      'for tools in nogetfacl noaclreader; do',
      "PATH=/opt/$tools; ex_tab=$(printf '\\t'); ex_gid=$(private_gid); ex_group=${ex_gid:+dev}",
      'for f in plain acl group; do if readable_by_others "$HOME/$f"; then echo "$f exposed"; else echo "$f private"; fi; done; done',
    ].join('\n');
    const script = [
      'apk add --no-cache acl dash bash >/dev/null 2>&1 || exit 90',
      BASH_AS_SH,
      'adduser -D dev && adduser -D bob',
      toolsWithout('/opt/nofind', 'find'),
      toolsWithout('/opt/nochmod', 'chmod'),
      "printf '#!/bin/sh\\n' > /opt/nochmod/chmod && chmod 755 /opt/nochmod/chmod",
      toolsWithout('/opt/noserverchmod', 'chmod'),
      `printf '%s\\n' '#!/bin/sh' 'for f; do case $f in go-rwx) ;; */server) echo "chmod: $f: Operation not permitted" >&2 ;; *) /bin/chmod go-rwx "$f" ;; esac; done' > /opt/noserverchmod/chmod && chmod 755 /opt/noserverchmod/chmod`,
      KILLED_AWK,
      ...[...Object.entries(cases).filter(([, { home }]) => home === undefined).map(([name, { root }]) => [name, root ?? ':']), ['noGetfacl', ':']].map(([name, root]) => `mkdir /home/dev/${name} && cd /home/dev/${name} && ${root} && chown dev:dev /home/dev/${name}`),
      ...stages,
      "cat > /tmp/dev.sh <<'DEV_SCRIPT'",
      devScript,
      'DEV_SCRIPT',
      'su dev -s /bin/sh -c "sh /tmp/dev.sh"',
      "printf '== outside\\n'; ls -A /srv/outside",
      'apk add --no-cache coreutils >/dev/null 2>&1 || exit 91',
      toolsWithout('/opt/nogetfacl', 'getfacl', 'setfacl'),
      NO_ACL_READER,
      "cat > /tmp/nogetfacl.sh <<'NO_GETFACL'",
      noGetfacl,
      'NO_GETFACL',
      "printf '== noGetfacl\\n'; su dev -s /bin/sh -c 'sh /tmp/nogetfacl.sh'",
    ].join('\n');
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', '--tmpfs', '/mnt/full:size=4k', '--tmpfs', '/mnt/fullList:size=4k', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 300_000 });
    expect(output.exit?.code, output.stderr.toString('utf8')).toBe(0);
    for (const part of output.stdout.toString('utf8').split(/^== /m).slice(1)) {
      const [name, ...rest] = part.split('\n');
      results = { ...results, [name!]: { lines: stageLines(rest.join('\n')), text: rest.filter((line) => line !== '' && !line.startsWith(MARKER)) } };
    }
  }, 320_000);

  const skip = !linux ? 'needs Docker with Linux containers' : false;
  const section = (text: readonly string[], name: string): string[] => {
    const at = text.indexOf(`-- ${name}`);
    const end = text.findIndex((line, index) => index > at && line.startsWith('-- '));
    return text.slice(at + 1, end < 0 ? undefined : end);
  };
  const outcomeOf = ({ lines, text }: { readonly lines: readonly string[]; readonly text: readonly string[] }): ReturnType<typeof privatizeOutcome> => {
    const exit = /^-- exit (\d+)$/m.exec(text.join('\n'))?.[1];
    if (exit === undefined) throw new Error(`the stage did not run: ${text.join('\n')}`);
    return privatizeOutcome(lines, Number(exit));
  };

  it.skipIf(skip)('makes every entry of a 0755 ~/.damocles the user\'s alone, and deletes and names only the secrets other accounts could read (needs Docker with Linux containers)', () => {
    const result = results['recursive']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
      { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
      { secret: 'browserProfile', entry: 'browser-profile' },
      { secret: 'browserProfile', entry: 'browser-profiles/ssh-remote+box' },
      { secret: 'configTokens', entry: 'pi/agent/models.json' },
    ] });
    expect(section(result.text, 'open')).toEqual([]);
    expect(section(result.text, 'left')).toEqual([
      '.damocles/browser-profiles',
      '.damocles/browser-profiles/ssh-remote+kept',
      '.damocles/browser-profiles/ssh-remote+kept/Cookies',
      '.damocles/mcp',
      '.damocles/mcp/oauth',
      '.damocles/mcp/oauth/sha256-b',
      '.damocles/mcp/oauth/sha256-b/tokens.json',
      '.damocles/pi',
      '.damocles/pi/agent',
      '.damocles/pi/agent/models.json',
      '.damocles/ssh',
      '.damocles/ssh/id_ed25519-0123',
      '.damocles/ssh/id_ed25519-0123.pub',
    ]);
  });

  it.skipIf(skip)('removes the ACL entries a home\'s default ACL gave the folder, so a later file inherits none, and follows no link (needs Docker with Linux containers)', () => {
    const result = results['inheritedAcl']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [] });
    expect(section(result.text, 'open')).toEqual([]);
    expect(section(result.text, 'acl')).toEqual(['# file: elsewhere']);
  });

  it.skipIf(skip)('takes a file only the user\'s private group reads, by its mode or an ACL entry, as unexposed (needs Docker with Linux containers)', () => {
    const result = results['privateGroup']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [] });
    expect(section(result.text, 'open')).toEqual([]);
    expect(section(result.text, 'left')).toEqual(expect.arrayContaining(['.damocles/mcp/oauth/sha256-a/tokens.json', '.damocles/mcp/oauth/sha256-b/tokens.json']));
  });

  it.skipIf(skip)('never deletes an entry whose name would split its line, nor anything outside the secrets (needs Docker with Linux containers)', () => {
    const result = results['crafted']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [{ secret: 'mcp', entry: 'mcp/oauth/sha256-a' }] });
    expect(section(result.text, 'open')).toEqual([]);
    expect(section(result.text, 'left')).toEqual(expect.arrayContaining(['.damocles/mcp/oauth', '.damocles/mcp/oauth/x', 'sshKey\t', '.damocles/mcp/oauth/y', 'mcp\t..']));
  });

  it.skipIf(skip)('deletes a sibling of pi\'s sign-in file though the file itself is gone (needs Docker with Linux containers)', () => {
    const result = results['authSibling']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [{ secret: 'piAuth', entry: 'pi/agent/auth.json' }, { secret: 'configTokens', entry: 'pi/agent/models.json' }] });
    expect(section(result.text, 'left')).toEqual(['.damocles/pi', '.damocles/pi/agent', '.damocles/pi/agent/models.json']);
  });

  it.skipIf(skip)('deletes a sign-in file without a credential and names nothing for it, is done though it cannot delete one, and names one an earlier run could not delete while it held some (needs Docker with Linux containers)', () => {
    const file = { secret: 'piAuth', entry: 'pi/agent/auth.json' };
    const outcomes = ['emptyAuth', 'emptyAuthStuck', 'emptyAuthListed', 'emptyAuthFreed'].map((name) => outcomeOf(results[name]!));
    expect(outcomes, results['emptyAuthListed']!.text.join('\n')).toEqual([{ ok: true, exposed: [] }, { ok: true, exposed: [] }, { ok: false, code: 'notDeleted', params: {}, exposed: [], kept: [file] }, { ok: true, exposed: [file] }]);
    expect(section(results['emptyAuth']!.text, 'left')).toEqual(['.damocles/pi', '.damocles/pi/agent']);
    expect(['emptyAuthStuck', 'emptyAuthListed', 'emptyAuthFreed'].map((name) => section(results[name]!.text, 'lists').length)).toEqual([0, 1, 0]);
  });

  it.skipIf(skip)('refuses a folder whose only finding is a repair\'s marker as needsFullRepair, naming the marker (needs Docker with Linux containers)', () => {
    expect(outcomeOf(results['markerOnly']!)).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: '/home/dev/markerOnly/.damocles', exposure: 'write', entry: '/home/dev/markerOnly/.damocles/server/repair-pending', access: 'change', whoKind: 'user', whoName: 'dev', acl: 0, sshKeys: 0 } });
  });

  it.skipIf(skip)('removes a secret entry that is a link as the link, leaving what it reaches (needs Docker with Linux containers)', () => {
    const result = results['links']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'browserProfile', entry: 'browser-profile' }] });
    expect(section(result.text, 'left')).toEqual(['.damocles/ssh']);
    expect(results['outside']!.text).toEqual(['Cookies', 'key']);
  });

  it.skipIf(skip)('changes no file that has a second name, which may lie outside, and closes the folder above it (needs Docker with Linux containers)', () => {
    const result = results['secondName']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [] });
    expect(section(result.text, 'open')).toEqual(['.damocles/linked']);
  });

  it.skipIf(skip)('refuses a folder another account can change as needsFullRepair with its evidence, changing nothing (needs Docker with Linux containers)', () => {
    const result = results['write']!;
    expect(outcomeOf(result)).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: '/home/dev/write/.damocles', exposure: 'write', entry: '/home/dev/write/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 0 } });
    expect(section(result.text, 'open')).toEqual(['.damocles', '.damocles/hooks.json', '.damocles/token']);
  });

  // the secrets go first, so a run that cannot make the folder private still names them, and the next one finds the folder
  // no longer exposing them
  it.skipIf(skip)('deletes and names the exposed secrets, then fails notMadePrivate with the OS\'s reason when the folder itself cannot be closed, whatever stayed in it (needs Docker with Linux containers)', () => {
    const result = results['notMadePrivate']!;
    expect(outcomeOf(result)).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/notMadePrivate/.damocles', reason: 'Operation not permitted' }, exposed: [key], kept: [profile] });
    expect(section(result.text, 'open')).toContain('.damocles');
  });

  it.skipIf(skip)('is done once the folder itself is private, logging at most 20 entries inside it could not change (needs Docker with Linux containers)', () => {
    const result = results['rootOwned']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [key] });
    expect(section(result.text, 'open')).toHaveLength(30);
    expect(section(result.text, 'log').filter((line) => line.includes('Operation not permitted'))).toHaveLength(20);
    expect(outcomeOf(results['vanishes']!), results['vanishes']!.text.join('\n')).toEqual({ ok: true, exposed: [] });
  });

  it.skipIf(skip)('gives a cause in place of a reason the OS did not give: the folder still open, or a program it needs missing (needs Docker with Linux containers)', () => {
    expect(outcomeOf(results['stillOpen']!)).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/stillOpen/.damocles', reason: '', cause: 'stillOpen' } });
    expect(outcomeOf(results['noFind']!)).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/noFind/.damocles', reason: 'find', cause: 'toolMissing' } });
  });

  it.skipIf(skip)('names a secret it could not delete as kept, makes the folder private and fails notDeleted, and the next run deletes it first though the folder is private (needs Docker with Linux containers)', () => {
    const stuck = results['stuck']!;
    expect(outcomeOf(stuck)).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [key], kept: [profile] });
    expect(section(stuck.text, 'open')).toEqual(['.damocles/browser-profile/cache', '.damocles/browser-profile/cache/file']);
    // named once each, the profile although others can still read its file
    expect(results['stuckAgain']!.lines.slice(0, -1).sort()).toEqual([JSON.stringify({ kind: 'exposed', ...key }), JSON.stringify({ kind: 'kept', ...profile })]);
    expect(outcomeOf(results['stuckAgain']!)).toMatchObject({ code: 'notDeleted' });
    for (const name of ['stuck', 'stuckAgain']) expect(section(results[name]!.text, 'lists'), name).toEqual([expect.stringMatching(/^repair-kept-(?!other$)/)]);
    expect(outcomeOf(results['stuckGone']!)).toEqual({ ok: true, exposed: [profile] });
    for (const name of ['stuckGone', 'recursive']) expect(section(results[name]!.text, 'lists'), name).toEqual([]);
    expect(section(results['stuckGone']!.text, 'left')).toEqual(['.damocles/ssh']);
  });

  it.skipIf(skip)('closes nothing when it cannot list what stays, so the next run finds it exposed again (needs Docker with Linux containers)', () => {
    const { text } = results['unlisted']!;
    expect(outcomeOf(results['unlisted']!), text.join('\n')).toMatchObject({ ok: false, code: 'notMadePrivate', exposed: [key], kept: [profile] });
    expect(section(text, 'open')).toEqual(expect.arrayContaining(['.damocles', '.damocles/browser-profile']));
    expect(section(text, 'lists')).toEqual([]);
    expect(outcomeOf(results['unlistedAgain']!)).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [], kept: [profile] });
  });

  it.skipIf(skip)('names a config file with typed tokens others could read, which stays and is made private (needs Docker with Linux containers)', () => {
    const result = results['configTokens']!;
    expect(outcomeOf(result)).toEqual({ ok: true, exposed: [{ secret: 'configTokens', entry: 'mcp.json' }] });
    expect(section(result.text, 'open')).toEqual([]);
    expect(section(result.text, 'left')).toEqual(expect.arrayContaining(['.damocles/mcp.json', '.damocles/pi/agent/models.json']));
  });

  const mcp = (name: string): object => ({ secret: 'mcp', entry: `mcp/oauth${name === '' ? '' : `/${name}`}` });

  it.skipIf(skip)('names at most 60 items of one secret entry it deleted, and as many it could not, each with the entry itself for the rest (needs Docker with Linux containers)', () => {
    const result = results['many']!;
    const outcome = outcomeOf(result);
    expect(outcome, result.text.join('\n')).toMatchObject({ ok: false, code: 'notDeleted' });
    const exposed = outcome.exposed!;
    expect(exposed.filter(({ secret }) => secret === 'apiKey')).toHaveLength(60);
    expect(exposed.filter(({ secret }) => secret === 'piAuth')).toEqual([{ secret: 'piAuth', entry: 'pi/agent/auth.json' }]);
    expect(exposed.filter(({ secret, entry }) => secret === 'mcp' && entry.startsWith('mcp/oauth/loose-'))).toHaveLength(60);
    expect(exposed.at(-1)).toEqual({ secret: 'mcp', entry: 'mcp/oauth' });
    expect(exposed).toHaveLength(122);
    expect(outcome.ok ? [] : outcome.kept).toEqual([...[...stuckTokens].sort().slice(0, 60), ''].map(mcp));
    expect(section(result.text, 'log').filter((line) => /mcp\/oauth\/stuck-\d+ could not be deleted/.test(line))).toHaveLength(61);
    expect(section(result.text, 'left').filter((line) => line.includes('loose-'))).toEqual([]);
  });

  it.skipIf(skip)('deletes each one earlier runs could not, however many and named or not, none beside them that nobody else could read, and is done only once none stays (needs Docker with Linux containers)', () => {
    const [first, fewer, again] = ['many', 'manyFewer', 'manyAgain'].map((name) => outcomeOf(results[name]!)) as [PrivatizeOutcome, PrivatizeOutcome, PrivatizeOutcome];
    const two = ['stuck-7', 'stuck-8'];
    expect(fewer, results['manyFewer']!.text.join('\n')).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [...stuckTokens].sort().filter((name) => !two.includes(name)).map(mcp), kept: two.map(mcp) });
    expect(again, results['manyAgain']!.text.join('\n')).toEqual({ ok: true, exposed: two.map(mcp) });
    expect(section(results['manyAgain']!.text, 'left').filter((line) => line.startsWith('.damocles/mcp/oauth/'))).toEqual(['.damocles/mcp/oauth/unexposed', '.damocles/mcp/oauth/unexposed/tokens.json']);
    const history = carryRepair(carryRepair({}, first), fewer);
    expect(history.kept).toEqual(two.map(mcp));
    expect(carryRepair(history, again)).not.toHaveProperty('kept');
    expect(outcomeOf(results['linkGone']!)).toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh' }] });
    expect(section(results['linkGone']!.text, 'left')).toEqual(['.damocles/ssh', '.damocles/ssh/id_ed25519-1', '.damocles/ssh/id_ed25519-1.pub']);
  });

  it.skipIf(skip)('refuses a server folder of root\'s as needsFullRepair, which stage 1 would refuse again, and says no success while the server folder is open (needs Docker with Linux containers)', () => {
    expect(outcomeOf(results['rootServer']!)).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: '/home/dev/rootServer/.damocles', exposure: 'write', entry: '/home/dev/rootServer/.damocles/server', access: 'change', whoKind: 'user', whoName: 'root', acl: 0, sshKeys: 0 } });
    expect(outcomeOf(results['serverStillOpen']!)).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/serverStillOpen/.damocles', reason: 'Operation not permitted' } });
  });

  it.skipIf(skip)('deletes and changes nothing when it cannot write down what to delete, or its classification did not finish (needs Docker with Linux containers)', () => {
    for (const name of ['fullTemp', 'killedAwk']) {
      const result = results[name]!;
      expect(outcomeOf(result), result.text.join('\n')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: `/home/dev/${name}/.damocles`, reason: '', cause: 'script' } });
      expect(section(result.text, 'open'), name).toEqual(['.damocles', '.damocles/ssh', '.damocles/ssh/id_ed25519', '.damocles/ssh/id_ed25519.pub']);
    }
  });

  it.skipIf(skip)('deletes an entry an earlier run could not whose name holds a control character, shown altered in both (needs Docker with Linux containers)', () => {
    const items = [{ secret: 'mcp', entry: 'mcp/oauth/a\uFFFDb' }];
    expect(outcomeOf(results['controlName']!)).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [], kept: items });
    expect(outcomeOf(results['controlNameAgain']!)).toEqual({ ok: true, exposed: items });
    expect(section(results['controlNameAgain']!.text, 'left')).toEqual(['.damocles/mcp', '.damocles/mcp/oauth']);
  });

  it.skipIf(skip)('deletes a link where the folder of keys belongs, and no file beside it named like its public half (needs Docker with Linux containers)', () => {
    expect(outcomeOf(results['sshLink']!)).toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh' }] });
    expect(section(results['sshLink']!.text, 'left')).toEqual(['.damocles/ssh.pub']);
  });

  it.skipIf(skip)('leaves no temporary file, a stage a cancel or a dropped connection ends included (needs Docker with Linux containers)', () => {
    for (const name of ['ended', ...Object.keys(SHELLS).map((shell) => `dropped${shell}`)]) expect(results[name]!.text, name).toContain('-- exit 143');
    for (const name of Object.keys(cases)) expect(section(results[name]!.text, 'temp'), name).toEqual([]);
  });

  it.skipIf(skip)('without getfacl, takes a file whose mode ends in a + and shows group read as one another account may read, and each that shows group read where ls marks no ACL either (needs Docker with Linux containers)', () => {
    expect(results['noGetfacl']!.text).toEqual(['plain private', 'acl exposed', 'group private', 'plain private', 'acl exposed', 'group exposed']);
  });
});

describe('the read repair in a real PowerShell', { timeout: 120_000 }, async () => {
  const shell = await powerShell();
  const windowsOnly = shell === undefined || process.platform !== 'win32';
  const icacls = (target: string, args: string): string => `[void](& (Join-Path $env:SystemRoot 'System32\\icacls.exe') '${target}' ${args})`;
  const run = async (home: string, setup: string, edit: (stage: string) => string = (text) => text): Promise<{ readonly output: RunOutput; readonly lines: string[] }> => {
    const output = await runPowerShell(shell!, [
      `$env:USERPROFILE = '${home}'`,
      setup,
      "$ErrorActionPreference = 'Stop'",
      ...WINDOWS_STDIO_SETUP,
      edit(buildWindowsPrivatize({ secrets: damoclesSecretEntries() })),
    ].join('\n'));
    return { output, lines: stageLines(output.stdout.toString('utf8')) };
  };
  // the folder's own ACL, each entry's explicit grants beside the inherited ones, and the protection, by SID
  const aclOf = async (target: string): Promise<string> => (await runPowerShell(shell!, [
    `$acl = Get-Acl -LiteralPath '${target}'`,
    "[Console]::Out.Write(\"$($acl.AreAccessRulesProtected)|\" + ((@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | Sort-Object -Unique) -join ','))",
  ].join('\n'))).stdout.toString('utf8');
  const userSid = async (): Promise<string> => (await runPowerShell(shell!, '[Console]::Out.Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)')).stdout.toString('utf8');

  // a home whose ~\.damocles hands every account read through inheritance, with one key and one profile set apart
  function openHome(): { readonly home: string; readonly data: string } {
    const home = scratchDir('privatize-home-');
    const data = path.join(home, '.damocles');
    for (const folder of ['server', 'ssh', 'pi\\agent', 'mcp\\oauth\\sha256-a', 'browser-profile\\Default', 'browser-profiles\\kept']) mkdirSync(path.join(data, folder), { recursive: true });
    for (const file of ['ssh\\id_ed25519', 'ssh\\id_ed25519.pub', 'ssh\\id_ed25519-0123', 'pi\\agent\\models.json', 'mcp\\oauth\\sha256-a\\tokens.json', 'browser-profile\\Default\\Cookies', 'browser-profiles\\kept\\Cookies', 'settings.json', 'notes.json']) writeFileSync(path.join(data, file), '');
    writeFileSync(path.join(data, 'pi', 'agent', 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'r' }, anthropic: { type: 'api_key', key: 'k' } }));
    return { home, data };
  }
  const setApart = (data: string): string => [
    // as Damocles made it, so nothing the scratch folder hands down reaches inside
    icacls(data, "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\" \"*S-1-5-18:(OI)(CI)F\""),
    icacls(path.join(data, 'ssh', 'id_ed25519-0123'), "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):F\""),
    icacls(path.join(data, 'browser-profiles', 'kept'), "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\""),
    // a file of its own ACL that Users may read, which no secret entry holds
    icacls(path.join(data, 'notes.json'), "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):F\" \"*S-1-5-32-545:R\""),
    // Users read, which everything inside inherits, but not the server folder, whose tokens would make it write
    icacls(data, '/grant "*S-1-5-32-545:(OI)(CI)R"'),
    icacls(path.join(data, 'server'), "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\""),
  ].join('\n');

  it.skipIf(windowsOnly)('makes ~\\.damocles and everything in it grant only the user and SYSTEM, and deletes and names only the secrets others could read', async () => {
    const { home, data } = openHome();
    const { output, lines } = await run(home, setApart(data));
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: true, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
      { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
      { secret: 'browserProfile', entry: 'browser-profile' },
      { secret: 'configTokens', entry: 'pi/agent/models.json' },
    ] });
    const user = await userSid();
    expect(await aclOf(data)).toBe(`True|${[user, 'S-1-5-18'].sort().join(',')}`);
    // what granted another account something now has its own protected ACL, set through its handle; what granted only the user
    // keeps its own
    for (const inner of ['settings.json', 'notes.json']) expect(await aclOf(path.join(data, inner)), inner).toBe(`True|${[user, 'S-1-5-18'].sort().join(',')}`);
    for (const inner of ['ssh\\id_ed25519-0123', 'browser-profiles\\kept\\Cookies']) expect((await aclOf(path.join(data, inner))).split('|')[1], inner).toBe(user);
    expect(readdirSync(path.join(data, 'ssh')).sort()).toEqual(['id_ed25519-0123']);
    expect(existsSync(path.join(data, 'pi', 'agent', 'auth.json'))).toBe(false);
    expect(existsSync(path.join(data, 'pi', 'agent', 'models.json'))).toBe(true);
    expect(existsSync(path.join(data, 'browser-profiles', 'kept', 'Cookies'))).toBe(true);
  });

  it.skipIf(windowsOnly)('removes a secret entry that is a junction as the junction, leaving what it reaches', async () => {
    const { home, data } = openHome();
    const outside = scratchDir('privatize-outside-');
    writeFileSync(path.join(outside, 'Cookies'), '');
    const profile = path.join(data, 'browser-profiles', 'linked');
    symlinkSync(outside, profile, 'junction');
    const { output, lines } = await run(home, setApart(data));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.exposed).toContainEqual({ secret: 'browserProfile', entry: 'browser-profiles/linked' });
    expect(existsSync(profile)).toBe(false);
    expect(readdirSync(outside)).toEqual(['Cookies']);
  });

  // Windows' own recursive delete fails on a junction it meets, though it removes it
  it.skipIf(windowsOnly)('deletes a profile that holds a junction, one that leads nowhere included, at once, leaving what it reaches', async () => {
    const { home, data } = openHome();
    const outside = scratchDir('privatize-outside-');
    writeFileSync(path.join(outside, 'Cookies'), '');
    const profile = path.join(data, 'browser-profile', 'Default');
    symlinkSync(outside, path.join(profile, 'linked'), 'junction');
    symlinkSync(path.join(outside, 'gone'), path.join(profile, 'broken'), 'junction');
    const { output, lines } = await run(home, setApart(data));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.exposed).toContainEqual({ secret: 'browserProfile', entry: 'browser-profile' });
    expect(existsSync(path.join(data, 'browser-profile'))).toBe(false);
    expect(readdirSync(outside)).toEqual(['Cookies']);
  });

  // OWNER RIGHTS granting read alone takes the owner's own right to change the file's ACL
  it.skipIf(windowsOnly)('deletes and names the exposed secrets, then fails notMadePrivate when an entry\'s ACL cannot be changed', async () => {
    const { home, data } = openHome();
    const locked = path.join(data, 'locked.json');
    writeFileSync(locked, '');
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(locked, '/inheritance:r /grant:r "*S-1-3-4:R" "*S-1-5-32-545:R"')}`);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: data, reason: '', cause: 'stillOpen' }, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
      { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
      { secret: 'browserProfile', entry: 'browser-profile' },
      { secret: 'configTokens', entry: 'pi/agent/models.json' },
    ] });
    // the system's own text, not only the path it is about
    expect(output.stderr.toString('utf8')).toMatch(/\[privatize\] left as it is: \S+locked\.json: \S+ \S.*locked\.json/);
    expect(output.stderr.toString('utf8')).toContain(`${realpathSync.native(locked)} still grants another account access`);
    expect(readdirSync(path.join(data, 'ssh')).sort()).toEqual(['id_ed25519-0123']);
    expect(existsSync(path.join(data, 'pi', 'agent', 'auth.json'))).toBe(false);
  });

  // a move within a volume keeps an entry's ACL, inherited entries included, which ~\.damocles never handed down
  it.skipIf(windowsOnly)('takes an entry moved in with another folder\'s inherited grant only what ~\\.damocles hands down, and checks the whole tree', async () => {
    const { home, data } = openHome();
    const source = scratchDir('privatize-public-');
    mkdirSync(path.join(source, 'moved'));
    writeFileSync(path.join(source, 'moved', 'notes.json'), '');
    const moved = path.join(data, 'projects', 'moved');
    mkdirSync(path.dirname(moved));
    const setup = [
      setApart(data),
      icacls(source, "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\" \"*S-1-5-32-545:(OI)(CI)R\""),
      `Move-Item -LiteralPath '${path.join(source, 'moved')}' -Destination '${moved}'`,
    ].join('\n');
    const stale = path.join(data, 'projects', 'stale');
    mkdirSync(stale);
    const { output, lines } = await run(home, `${setup}\n${protectedStaleAce(stale)}`);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: true });
    for (const inner of [moved, path.join(moved, 'notes.json'), stale]) expect(await aclOf(inner), inner).not.toContain('S-1-5-32-545');
  });

  it.skipIf(windowsOnly)('deletes a sibling of pi\'s sign-in file though the file itself is gone', async () => {
    const { home, data } = openHome();
    const auth = path.join(data, 'pi', 'agent', 'auth.json');
    rmSync(auth);
    writeFileSync(`${auth}~`, '');
    const { output, lines } = await run(home, setApart(data));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.exposed).toContainEqual({ secret: 'piAuth', entry: 'pi/agent/auth.json' });
    expect(readdirSync(path.join(data, 'pi', 'agent'))).toEqual(['models.json']);
  });

  // what pi leaves once the last provider is signed out, and its lock, an empty folder, beside it
  it.skipIf(windowsOnly)('takes only an empty JSON object, alone or beside that lock, as a sign-in file without a credential', async () => {
    const folder = scratchDir('auth-');
    const files = authCases.map(([name, text, beside]) => {
      const file = path.join(folder, name, 'auth.json');
      mkdirSync(path.dirname(file));
      if (text !== undefined) writeFileSync(file, text);
      if (beside?.endsWith('/')) mkdirSync(path.join(folder, name, beside));
      else if (beside !== undefined) writeFileSync(path.join(folder, name, beside), '');
      return file;
    });
    const script = [WINDOWS_STDIO_SETUP.join('\n'), buildWindowsPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!, ...files.map((file) => `[Console]::Out.Write("$(Test-DamoclesNoCredentials '${file}') ")`)].join('\n');
    const output = await runPowerShell(shell!, script);
    expect(output.stdout.toString('utf8').trim().split(' '), output.stderr.toString('utf8')).toEqual(authCases.map(([, , , none]) => (none ? 'True' : 'False')));
  });

  it.skipIf(windowsOnly)('deletes a sign-in file without a credential and names nothing for it', async () => {
    const { home, data } = openHome();
    const agent = path.join(data, 'pi', 'agent');
    writeFileSync(path.join(agent, 'auth.json'), '{}');
    mkdirSync(path.join(agent, 'auth.json.lock'));
    const { output, lines } = await run(home, setApart(data));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.exposed?.map(({ entry }) => entry)).not.toContain('pi/agent/auth.json');
    expect(readdirSync(agent)).toEqual(['models.json']);
  });

  it.skipIf(windowsOnly)('is done though a program keeps a sign-in file without a credential open, and names one an earlier run could not delete while it held some', async () => {
    const { home, data } = openHome();
    const auth = path.join(data, 'pi', 'agent', 'auth.json');
    writeFileSync(auth, '{}');
    const held = `$auth = [IO.File]::Open('${auth}', 'Open', 'Read', 'ReadWrite')`;
    const first = await run(home, `${setApart(data)}\n${held}`);
    const outcome = privatizeOutcome(first.lines, first.output.exit?.code ?? null);
    expect(outcome, first.output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.exposed?.map(({ entry }) => entry)).not.toContain('pi/agent/auth.json');
    expect(existsSync(auth)).toBe(true);
    expect(await aclOf(auth)).not.toContain('S-1-5-32-545');
    expect(readdirSync(path.join(data, 'server'))).toEqual([]);
    writeFileSync(path.join(data, 'server', 'repair-kept-earlier'), 'piAuth\tpi/agent/auth.json\n');
    const file = { secret: 'piAuth', entry: 'pi/agent/auth.json' };
    const stuck = await run(home, held);
    expect(privatizeOutcome(stuck.lines, stuck.output.exit?.code ?? null), stuck.output.stderr.toString('utf8')).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [], kept: [file] });
    const last = await run(home, '');
    expect(privatizeOutcome(last.lines, last.output.exit?.code ?? null), last.output.stderr.toString('utf8')).toEqual({ ok: true, exposed: [file] });
    expect(existsSync(auth)).toBe(false);
    expect(readdirSync(path.join(data, 'server'))).toEqual([]);
  });

  it.skipIf(windowsOnly)('deletes only entries strictly inside the secrets it was sent, never ~\\.damocles itself', async () => {
    const definitions = buildWindowsPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const data = 'C:\\Users\\ci\\.damocles';
    const cases: Array<[string, boolean]> = [
      [`${data}\\ssh\\id_ed25519`, true], [`${data}\\ssh`, true], [`${data}\\pi\\agent\\auth.json`, true], [`${data}\\pi\\agent\\auth.json.lock`, true],
      [`${data}\\mcp\\oauth\\sha256-a`, true], [`${data}\\browser-profiles\\box`, true], [`${data}\\browser-profile`, true],
      [data, false], [`${data}\\`, false], [`${data}\\settings.json`, false], [`${data}\\ssh\\a\\b`, false], [`${data}\\ssh\\..`, false], [`${data}\\ssh\\.`, false],
      [`${data}\\mcp\\oauth\\..\\..\\hooks.json`, false], [`${data}\\mcp`, false], [`${data}\\browser-profile\\Default`, false], [`${data}\\pi\\agent\\models.json`, false], [`${data}\\mcp.json`, false], ['', false],
    ];
    const script = [definitions, ...cases.map(([target]) => `[Console]::Out.Write("$(Test-DamoclesSecretPath '${data}' '${target}')|")`)].join('\n');
    const output = await runPowerShell(shell!, script);
    expect(output.stdout.toString('utf8').split('|').filter(Boolean), output.stderr.toString('utf8')).toEqual(cases.map(([, ok]) => (ok ? 'True' : 'False')));
  });

  it.skipIf(windowsOnly)('refuses a folder with an entry another account can change as needsFullRepair, changing nothing', async () => {
    const { home, data } = openHome();
    writeFileSync(path.join(data, 'hooks.json'), '{}');
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(path.join(data, 'hooks.json'), '/grant "*S-1-5-11:M"')}`);
    expect(privatizeOutcome(lines, output.exit?.code ?? null)).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: path.join(data, 'hooks.json'), access: 'change', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 2 } });
    expect(existsSync(path.join(data, 'ssh', 'id_ed25519'))).toBe(true);
    expect(await aclOf(data)).toContain('S-1-5-32-545');
  });

  // another account's folder: its own ACL refuses this user
  it.skipIf(windowsOnly)('refuses a folder whose server folder shows this user no permissions as needsFullRepair, changing nothing', async () => {
    const { home, data } = openHome();
    const server = path.join(data, 'server');
    const { output, lines } = await run(home, `${setApart(data)}\n${permissionsDenied(server)}`);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: server, access: 'change', whoKind: 'user', whoName: '?', acl: 0, sshKeys: 2 } });
    expect(existsSync(path.join(data, 'ssh', 'id_ed25519'))).toBe(true);
    expect(await aclOf(data)).toContain('S-1-5-32-545');
  });

  it.skipIf(windowsOnly)('refuses a folder with an entry past 260 characters another account can change as needsFullRepair, naming its plain path', async () => {
    const { home, data } = openHome();
    const deep = path.join(data, ...Array.from({ length: 5 }, () => 'd'.repeat(60)), 'notes');
    mkdirSync(path.dirname(deep), { recursive: true });
    writeFileSync(deep, '');
    const { output, lines } = await run(home, [SHORT_PATHS, setApart(data), icacls(`\\\\?\\${deep}`, '/grant "*S-1-5-11:M"')].join('\n'));
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: deep, access: 'change', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 2 } });
    expect(existsSync(path.join(data, 'ssh', 'id_ed25519'))).toBe(true);
  });

  it.skipIf(windowsOnly)('fails with Windows\' reason, naming a plain path, when it found nothing but could not list a folder in it', async () => {
    const { home, data } = openHome();
    const unlisted = path.join(data, 'unlisted');
    mkdirSync(unlisted);
    const own = icacls(data, "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\"");
    const { output, lines } = await run(home, `${own}\n${icacls(unlisted, '/deny "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(RD)"')}`);
    // so the test's folder can be removed
    await runPowerShell(shell!, icacls(unlisted, '/reset'));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: data, reason: expect.stringContaining('\\unlisted') } });
    expect(JSON.stringify(outcome)).not.toContain('?');
  });

  it.skipIf(windowsOnly)('refuses a folder in it this user cannot list, which the closing pass would open, as needsFullRepair before it deletes anything', async () => {
    const { home, data } = openHome();
    const unlisted = path.join(data, 'unlisted');
    mkdirSync(unlisted);
    writeFileSync(path.join(unlisted, 'hooks.json'), '{}');
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(path.join(unlisted, 'hooks.json'), '/grant "*S-1-5-32-545:M"')}\n${icacls(unlisted, '/deny "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(RD)"')}`, blind);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: unlisted, access: 'change', whoKind: 'group', whoName: expect.stringMatching(/\\Users$/), acl: 0, sshKeys: 2 } });
    expect(existsSync(path.join(data, 'ssh', 'id_ed25519'))).toBe(true);
    await runPowerShell(shell!, icacls(unlisted, '/reset'));
  });

  // the pass has closed such an entry by then, so only the repair's marker tells the next look
  it.skipIf(windowsOnly)('says needsFullRepair for an entry another account could change that only the closing pass met, and leaves the marker for every later look', async () => {
    const { home, data } = openHome();
    const hooks = path.join(data, 'hooks.json');
    writeFileSync(hooks, '{}');
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(hooks, '/grant "*S-1-5-32-545:M"')}`, unseen);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: hooks, access: 'change', whoKind: 'user', whoName: '?' }, exposed: expect.arrayContaining([{ secret: 'sshKey', entry: 'ssh/id_ed25519' }]) });
    expect(await aclOf(data)).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
    const marker = path.join(data, 'server', 'repair-pending');
    expect(existsSync(marker)).toBe(true);
    const again = await run(home, '');
    expect(privatizeOutcome(again.lines, again.output.exit?.code ?? null), again.output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'needsFullRepair', params: { entry: marker } });
  });

  // the marker is all that tells a later look of such an entry
  it.skipIf(windowsOnly)('writes that marker though a virus scanner holds the new file for a moment', async () => {
    const { home, data } = openHome();
    const definitions = buildWindowsPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const made = '          $file.Dispose()\n        }\n';
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      swap(definitions, made, `${made}        $held = [IO.File]::Open($new, 'Open', 'Read', 'ReadWrite'); $timer = [PowerShell]::Create().AddScript({ param($held) Start-Sleep -Milliseconds 1500; $held.Dispose() }).AddArgument($held); [void]$timer.BeginInvoke()\n`),
      'Add-DamoclesType $ENTRIES_SOURCE',
      // which leaves a marker that is there as it is
      `$set = @(1, 2 | ForEach-Object { Set-DamoclesPending '${realpathSync.native(home)}\\.damocles' (Get-DamoclesUserSid) }); [Console]::Out.Write($set -join ' ')`,
    ].join('\n'));
    expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe('True True');
    expect(readdirSync(path.join(data, 'server'))).toEqual(['repair-pending']);
  });

  it.skipIf(windowsOnly)('leaves an entry another account could change open when it cannot write the marker, so every later look finds it', async () => {
    const { home, data } = openHome();
    const hooks = path.join(data, 'hooks.json');
    writeFileSync(hooks, '{}');
    const unmarked = (stage: string): string => swap(unseen(stage), "      if ($held.Link -or -not $held.Folder) { throw", "      if ($name -eq 'repair-pending' -or $held.Link -or -not $held.Folder) { throw");
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(hooks, '/grant "*S-1-5-32-545:M"')}`, unmarked);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'needsFullRepair', params: { entry: hooks } });
    expect(await aclOf(hooks)).toContain('S-1-5-32-545');
    const again = await run(home, '');
    expect(privatizeOutcome(again.lines, again.output.exit?.code ?? null), again.output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'needsFullRepair', params: { entry: hooks } });
  });

  it.skipIf(windowsOnly)('looks for an entry another account can change as the closing pass does before it deletes anything, and leaves out the quarantines in the folder', async () => {
    const { home, data } = openHome();
    const hooks = path.join(data, 'hooks.json');
    writeFileSync(hooks, '{}');
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(hooks, '/grant "*S-1-5-32-545:M"')}`, blind);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: hooks, access: 'change', whoKind: 'group', whoName: expect.stringMatching(/\\Users$/), acl: 0, sshKeys: 2 } });
    expect(existsSync(path.join(data, 'ssh', 'id_ed25519'))).toBe(true);
    rmSync(hooks);
    const quarantine = path.join(data, '.damocles-quarantine-20260714-143207-hooks.json');
    writeFileSync(quarantine, '{}');
    const closed = await run(home, icacls(quarantine, '/grant "*S-1-5-32-545:M"'));
    expect(privatizeOutcome(closed.lines, closed.output.exit?.code ?? null), closed.output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(await aclOf(quarantine)).not.toContain('S-1-5-32-545');
  });

  // opens each file as a running program does that lets no other delete it, until the stage's process ends
  const holdOpen = (...files: readonly string[]): string => `$held = @(${files.map((file) => `[IO.File]::Open('${file}', 'Open', 'Read', 'None')`).join(', ')})`;

  it.skipIf(windowsOnly)('names a secret a program keeps open as kept, makes the folder private and fails notDeleted, and the next run deletes it first though the folder is private', async () => {
    const { home, data } = openHome();
    const profile = { secret: 'browserProfile', entry: 'browser-profile' } as const;
    const gone = { secret: 'mcp', entry: 'mcp/oauth/gone' } as const;
    const held = holdOpen(path.join(data, 'browser-profile', 'Default', 'Cookies'));
    const stuck = await run(home, `${setApart(data)}\n${held}`);
    const outcome = privatizeOutcome(stuck.lines, stuck.output.exit?.code ?? null);
    expect(outcome, stuck.output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notDeleted', params: {}, kept: [profile] });
    expect(outcome.exposed).not.toContainEqual(profile);
    expect(await aclOf(data)).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
    // another run listed one that is gone since, which counts as deleted
    writeFileSync(path.join(data, 'server', 'repair-kept-other'), 'mcp\tmcp/oauth/gone\n');
    const again = await run(home, held);
    expect(again.lines.slice(0, -1).sort(), again.output.stderr.toString('utf8')).toEqual([JSON.stringify({ kind: 'exposed', ...gone }), JSON.stringify({ kind: 'kept', ...profile })]);
    expect(privatizeOutcome(again.lines, again.output.exit?.code ?? null)).toMatchObject({ code: 'notDeleted' });
    expect(readdirSync(path.join(data, 'server'))).toEqual([expect.stringMatching(/^repair-kept-(?!other$)/)]);
    const last = await run(home, '');
    expect(privatizeOutcome(last.lines, last.output.exit?.code ?? null), last.output.stderr.toString('utf8')).toEqual({ ok: true, exposed: [profile] });
    expect(existsSync(path.join(data, 'browser-profile'))).toBe(false);
    expect(readdirSync(path.join(data, 'server'))).toEqual([]);
  });

  it.skipIf(windowsOnly)('closes nothing when it cannot list what stays, so the next run finds it exposed again', async () => {
    const { home, data } = openHome();
    const held = holdOpen(path.join(data, 'browser-profile', 'Default', 'Cookies'));
    const unlisted = (stage: string): string => swap(stage, "      if ($held.Link -or -not $held.Folder) { throw", "      if ($name -like 'repair-kept-*' -or $held.Link -or -not $held.Folder) { throw");
    const { output, lines } = await run(home, `${setApart(data)}\n${held}`, unlisted);
    const profile = { secret: 'browserProfile', entry: 'browser-profile' };
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notMadePrivate', kept: [profile] });
    expect(await aclOf(data)).toContain('S-1-5-32-545');
    const again = await run(home, held);
    expect(privatizeOutcome(again.lines, again.output.exit?.code ?? null), again.output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notDeleted', kept: [profile] });
  });

  it.skipIf(windowsOnly)('names at most 60 items of one secret entry it deleted, and as many that stayed, each with the entry itself for the rest; the next run deletes them all and none beside them', async () => {
    const { home, data } = openHome();
    const numbered = (name: string): string[] => Array.from({ length: 61 }, (_, index) => `${name}-${String(index).padStart(2, '0')}`);
    for (const name of [...numbered('loose'), ...numbered('stuck')]) writeFileSync(path.join(data, 'mcp', 'oauth', name), '');
    writeFileSync(path.join(data, 'pi', 'agent', 'auth.json'), JSON.stringify(Object.fromEntries(numbered('provider').map((name) => [name, { type: 'api_key', key: 'k' }]))));
    const { output, lines } = await run(home, `${setApart(data)}\n${holdOpen(...numbered('stuck').map((name) => path.join(data, 'mcp', 'oauth', name)))}`);
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notDeleted' });
    const exposed = outcome.exposed!;
    expect(exposed.filter(({ secret }) => secret === 'apiKey')).toHaveLength(60);
    expect(exposed.filter(({ secret }) => secret === 'piAuth')).toEqual([{ secret: 'piAuth', entry: 'pi/agent/auth.json' }]);
    expect(exposed.filter(({ secret, entry }) => secret === 'mcp' && entry.startsWith('mcp/oauth/loose-'))).toHaveLength(60);
    expect(exposed.filter(({ entry }) => entry === 'mcp/oauth')).toEqual([{ secret: 'mcp', entry: 'mcp/oauth' }]);
    const kept = outcome.ok ? [] : outcome.kept!;
    expect(kept).toEqual([...numbered('stuck').slice(0, 60).map((name) => ({ secret: 'mcp', entry: `mcp/oauth/${name}` })), { secret: 'mcp', entry: 'mcp/oauth' }]);
    expect(output.stderr.toString('utf8').split(/\r?\n/).filter((line) => /deleting \S+stuck-\d+ failed/.test(line))).toHaveLength(61);
    expect(readdirSync(path.join(data, 'mcp', 'oauth')).sort()).toEqual(numbered('stuck'));
    // one nobody else could read
    writeFileSync(path.join(data, 'mcp', 'oauth', 'unexposed'), '');
    const again = await run(home, '');
    const last = privatizeOutcome(again.lines, again.output.exit?.code ?? null);
    expect(last, again.output.stderr.toString('utf8')).toEqual({ ok: true, exposed: kept });
    expect(readdirSync(path.join(data, 'mcp', 'oauth'))).toEqual(['unexposed']);
    expect(carryRepair(carryRepair({}, outcome), last)).not.toHaveProperty('kept');
  });

  it.skipIf(windowsOnly)('deletes nothing in a folder of secrets that stands by now where an earlier run could not delete a link', async () => {
    const { home, data } = openHome();
    writeFileSync(path.join(data, 'server', 'repair-kept-earlier'), 'mcp\tmcp/oauth\n');
    const own = icacls(data, "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\"");
    const { output, lines } = await run(home, own);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toEqual({ ok: true, exposed: [{ secret: 'mcp', entry: 'mcp/oauth' }] });
    expect(readdirSync(path.join(data, 'mcp', 'oauth'))).toEqual(['sha256-a']);
  });

  // Chrome grants its network sandbox's capability its profile's data; no other account's program gets in by that alone
  it.skipIf(windowsOnly)('takes a grant to an app container\'s capability as no other account\'s', async () => {
    const { home, data } = openHome();
    const network = path.join(data, 'browser-profile', 'Default', 'Network');
    mkdirSync(network);
    const capability = '*S-1-15-3-1024-3424233489-972189580-2057154623-747635277-1604371224-316187997-3786583170-1043257646';
    const { output, lines } = await run(home, `${setApart(data)}\n${icacls(network, `/grant "${capability}:(OI)(CI)M"`)}`);
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: true });
  });

  // the entries still go, so an account made later could not get in by one
  it.skipIf(windowsOnly)('takes a deleted account\'s entries off without counting them as another account\'s: no full repair, no marker and no secret deleted for one', async () => {
    const { home, data } = openHome();
    const { deleted } = await windowsAccounts(shell!);
    const own = path.join(data, 'ssh', 'id_ed25519-0123');
    const hooks = path.join(data, 'hooks.json');
    writeFileSync(hooks, '{}');
    const { output, lines } = await run(home, [setApart(data), grantSid(own, deleted, 'Read'), grantSid(hooks, deleted, 'Modify'), grantSid(data, deleted, 'Modify', true)].join('\n'));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.exposed?.map(({ entry }) => entry)).not.toContain('ssh/id_ed25519-0123');
    expect(existsSync(own)).toBe(true);
    for (const entry of [data, own, hooks]) expect(await aclOf(entry), entry).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
    expect(readdirSync(path.join(data, 'server'))).toEqual([]);
  });

  it.skipIf(windowsOnly)('takes the entries of an account Codex lists as made up off without counting them, on a computer joined to a domain', async () => {
    const { home: made } = openHome();
    const home = realpathSync.native(made);
    const data = path.join(home, '.damocles');
    const own = path.join(data, 'ssh', 'id_ed25519-0123');
    const hooks = path.join(data, 'hooks.json');
    writeFileSync(hooks, '{}');
    const setup = [
      icacls(home, "/inheritance:r /grant:r \"*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F\""),
      codexRanIn(home),
      setApart(data),
      grantSid(own, MADE_UP, 'Read'),
      grantSid(hooks, MADE_UP, 'Modify'),
      grantSid(data, MADE_UP, 'Modify', true),
    ].join('\n');
    const { output, lines } = await run(home, setup, joined(home));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(outcome.exposed?.map(({ entry }) => entry)).not.toContain('ssh/id_ed25519-0123');
    expect(existsSync(own)).toBe(true);
    for (const entry of [data, own, hooks]) expect(await aclOf(entry), entry).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
    expect(readdirSync(path.join(data, 'server'))).toEqual([]);
    // the same account as an owner still counts, in the same pass
    const owned = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      `$env:USERPROFILE = '${home}'`,
      joined(home)(buildWindowsPrivatize({ secrets: damoclesSecretEntries() })).split('# BEGIN MAIN')[0]!,
      'Add-DamoclesType $ENTRIES_SOURCE',
      '[Damocles.Entries]::Nobody = { param($sid, $path) Test-DamoclesNobody $sid $path }',
      '$user = Get-DamoclesUserSid',
      `foreach ($sddl in @("O:\${user}D:(A;;FA;;;$user)(A;;FA;;;${MADE_UP})", "O:${MADE_UP}D:(A;;FA;;;$user)")) { [Console]::Out.Write("$([Damocles.Entries]::Grants((New-Object Security.AccessControl.RawSecurityDescriptor $sddl), (Get-DamoclesTrustedSids), -1, $true, 'C:\\x')) ") }`,
    ].join('\n'));
    expect(owned.stdout.toString('utf8'), owned.stderr.toString('utf8')).toBe('False True ');
  });

  // the handle pass looks at an owner alone, whichever account it is, as the classification does
  it.skipIf(windowsOnly)('takes an entry a deleted account owns as another account\'s in the handle pass', async () => {
    const { deleted } = await windowsAccounts(shell!);
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsPrivatize({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      'Add-DamoclesType $ENTRIES_SOURCE',
      '[Damocles.Entries]::Nobody = { param($sid, $path) Test-DamoclesNobody $sid $path }',
      '$user = Get-DamoclesUserSid',
      `foreach ($sddl in @("O:\${user}D:(A;;FA;;;$user)(A;;FA;;;${deleted})", "O:${deleted}D:(A;;FA;;;$user)")) { [Console]::Out.Write("$([Damocles.Entries]::Grants((New-Object Security.AccessControl.RawSecurityDescriptor $sddl), (Get-DamoclesTrustedSids), -1, $true, 'C:\\x')) ") }`,
    ].join('\n'));
    expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe('False True ');
  });

  // `Files only` in Explorer: nothing of the folder itself, but every file made in it
  it.skipIf(windowsOnly)('closes a folder inside whose grant only what is made in it inherits', async () => {
    const { home, data } = openHome();
    const inner = path.join(data, 'projects');
    mkdirSync(inner);
    const { output, lines } = await run(home, [setApart(data), icacls(inner, `/inheritance:r /grant:r "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F" "*S-1-5-32-545:(OI)(IO)R"`)].join('\n'));
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(await aclOf(inner)).not.toContain('S-1-5-32-545');
  });

  it.skipIf(windowsOnly)('closes entries whose path is longer than 260 characters', async () => {
    const { home, data } = openHome();
    const deep = path.join(data, ...Array.from({ length: 5 }, () => 'd'.repeat(60)));
    mkdirSync(deep, { recursive: true });
    writeFileSync(path.join(deep, 'notes'), '');
    const { output, lines } = await run(home, setApart(data));
    expect(privatizeOutcome(lines, output.exit?.code ?? null), output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(output.stderr.toString('utf8')).not.toContain('left as it is');
  });

  // the path of the secret itself, or of a file in it, passes what Windows PowerShell reads without long path support
  it.skipIf(windowsOnly)('names and deletes a secret past 260 characters as a short one, and in the next run one a program kept open', async () => {
    const { home, data } = openHome();
    const long = 'n'.repeat(200);
    const deep = path.join(data, 'mcp', 'oauth', 'deep', 'd'.repeat(120), 'e'.repeat(120), 'tokens.json');
    mkdirSync(path.dirname(deep), { recursive: true });
    mkdirSync(path.join(data, 'browser-profiles', long, 'Default'), { recursive: true });
    const cookies = path.join(data, 'browser-profiles', long, 'Default', 'Cookies');
    for (const file of [deep, path.join(data, 'mcp', 'oauth', long), path.join(data, 'ssh', `id_ed25519-${long}`), path.join(data, 'ssh', `id_ed25519-${long}.pub`), cookies, path.join(data, 'pi', 'agent', `auth.json.${long}`)]) writeFileSync(file, '');
    // others may read the sign-in file's sibling alone
    const auth = icacls(path.join(data, 'pi', 'agent', 'auth.json'), '/inheritance:r /grant:r "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):F"');
    const held = `$held = New-Object IO.FileStream('\\\\?\\${cookies}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)`;
    const { output, lines } = await run(home, [setApart(data), auth, held, SHORT_PATHS].join('\n'));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    const profile = { secret: 'browserProfile', entry: `browser-profiles/${long}` } as const;
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notDeleted', kept: [profile] });
    for (const item of [{ secret: 'mcp', entry: 'mcp/oauth/deep' }, { secret: 'mcp', entry: `mcp/oauth/${long}` }, { secret: 'sshKey', entry: `ssh/id_ed25519-${long}` }, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }]) expect(outcome.exposed, output.stderr.toString('utf8')).toContainEqual(item);
    expect(readdirSync(path.join(data, 'mcp', 'oauth'))).toEqual([]);
    expect(readdirSync(path.join(data, 'ssh'))).toEqual(['id_ed25519-0123']);
    expect(readdirSync(path.join(data, 'pi', 'agent'))).toEqual(['models.json']);
    const again = await run(home, SHORT_PATHS);
    expect(privatizeOutcome(again.lines, again.output.exit?.code ?? null), again.output.stderr.toString('utf8')).toEqual({ ok: true, exposed: [profile] });
    expect(readdirSync(path.join(data, 'browser-profiles'))).toEqual(['kept']);
  });

  it.skipIf(windowsOnly)('goes on when a file is deleted between the listing and the look at it', async () => {
    const { home, data } = openHome();
    for (const walk of [1, 2]) writeFileSync(path.join(data, `vanishes-${walk}.json`), '');
    // the look before anything is deleted and the check at the end, whose walks list one and find it gone, and each secret's walk,
    // which names one that is gone already
    const edit = (stage: string): string => [
      ['Stack<string> folders = new Stack<string>();', 'Stack<string> folders = new Stack<string>(); if (failed == null) walks++;'],
      ['static bool Gone(Exception error) {', 'static int walks = 0;\n    static bool Gone(Exception error) {'],
      ['foreach (string path in names) {', 'foreach (string path in names) { if (failed == null && path.EndsWith("vanishes-" + walks + ".json")) File.Delete(path);'],
      ['# BEGIN MAIN', "$ownTree = ${function:Get-DamoclesTree}\nfunction Get-DamoclesTree([string]$path) { & $ownTree $path; Join-Path $path 'vanished' }\n# BEGIN MAIN"],
    ].reduce((text, [from, to]) => swap(text, from!, to!), stage);
    const { output, lines } = await run(home, setApart(data), edit);
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(readdirSync(data).filter((name) => name.startsWith('vanishes'))).toEqual([]);
    // the profile set apart, which no other account reads, stays
    expect(outcome.exposed).not.toContainEqual({ secret: 'browserProfile', entry: 'browser-profiles/kept' });
  });

  it.skipIf(windowsOnly)('names a plain file or a folder it cannot list where a folder of secrets belongs as that entry', async () => {
    const { home, data } = openHome();
    rmSync(path.join(data, 'ssh'), { recursive: true });
    writeFileSync(path.join(data, 'ssh'), '');
    const oauth = path.join(data, 'mcp', 'oauth');
    // which no other account has a grant on
    const shut = icacls(oauth, '/inheritance:r /grant:r "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(OI)(CI)F" /deny "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(RD)"');
    const { output, lines } = await run(home, `${setApart(data).split('\n').filter((line) => !line.includes('id_ed25519')).join('\n')}\n${shut}`);
    await runPowerShell(shell!, icacls(oauth, '/reset'));
    const outcome = privatizeOutcome(lines, output.exit?.code ?? null);
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'notMadePrivate', params: { reason: expect.stringContaining('\\oauth') }, kept: [{ secret: 'mcp', entry: 'mcp/oauth' }] });
    expect(outcome.exposed).toContainEqual({ secret: 'sshKey', entry: 'ssh' });
    expect(existsSync(path.join(data, 'ssh'))).toBe(false);
  });
});

const OWN_ID = '0123456789abcdef0123456789abcdef';
const QUARANTINE = /^\/home\/dev\/[a-zA-Z]+\/\.damocles-quarantine-\d{8}-\d{6}$/;
const step = (name: string): string => JSON.stringify({ kind: 'step', step: name });

describe('the write repair\'s stage text', () => {
  it('replaces only the POSIX parameter block, with the secret entries and both install folders as quoted literals', () => {
    const text = buildPosixRepair({ secrets: damoclesSecretEntries(), installFolder: "/opt/my 'x'", previousInstallFolder: '~/old' });
    expect(text).toBe(REPAIR_POSIX.replace(PARAMETERS, `# BEGIN PARAMETERS\nD_SECRETS='${SECRETS}'\nD_INSTALL_FOLDER='/opt/my '\\''x'\\'''\nD_PREVIOUS_FOLDER='~/old'\nD_UNSHARED_FOLDER=''\n# END PARAMETERS`));
    expect(buildPosixRepair({ secrets: damoclesSecretEntries() })).toContain("\nD_INSTALL_FOLDER=''\nD_PREVIOUS_FOLDER=''\nD_UNSHARED_FOLDER=''\n");
    expect(buildPosixRepair({ secrets: damoclesSecretEntries(), unsharedFolder: '/var/lib/damocles-data' })).toContain("\nD_UNSHARED_FOLDER='/var/lib/damocles-data'\n");
    expect(() => buildPosixRepair({ secrets: damoclesSecretEntries(), unsharedFolder: 'relative' })).toThrow(RangeError);
  });

  it('replaces only the Windows parameter block, with each value as a PowerShell literal', () => {
    const text = buildWindowsRepair({ secrets: damoclesSecretEntries(), installFolder: "C:\\it's", previousInstallFolder: 'D:\\old' });
    expect(text).toBe(REPAIR_WINDOWS.replace(PARAMETERS, `# BEGIN PARAMETERS\n$D_SECRETS = '${SECRETS}'\n$D_INSTALL_FOLDER = 'C:\\it''s'\n$D_PREVIOUS_FOLDER = 'D:\\old'\n# END PARAMETERS`));
  });

  it('refuses an install folder validateInstallFolder refuses, and a secret entry outside the home', () => {
    for (const folder of ['relative', '', '/a\nb', '/a\u202eb']) {
      expect(() => buildPosixRepair({ secrets: damoclesSecretEntries(), installFolder: folder }), folder).toThrow(RangeError);
      expect(() => buildWindowsRepair({ secrets: damoclesSecretEntries(), previousInstallFolder: folder }), folder).toThrow(RangeError);
    }
    expect(() => buildPosixRepair({ secrets: [{ kind: 'sshKeys', path: '../x' }] })).toThrow(RangeError);
  });
});

describe('the write repair\'s outcome', () => {
  const evidence = { entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 };
  const quarantine = '/home/ci/.damocles-quarantine-20260714-143207';
  const planned = JSON.stringify({ kind: 'quarantine', path: quarantine });
  const moved = [
    step('stop'), '{"kind":"stopping","pids":"4121 4188"}', '{"kind":"killed","pids":"4188"}', step('private'), step('quarantine'), planned,
    JSON.stringify({ kind: 'evidence', evidence }), '{"kind":"left","secret":"sshKey","entry":"ssh/id_ed25519"}', '{"kind":"left","secret":"piAuth","entry":"pi/agent/auth.json"}',
    '{"kind":"moved"}', '{"kind":"deleted","path":"/opt/dam/ci/.staging-repair-3.7.0-linux-x64"}',
  ];
  const left = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'piAuth', entry: 'pi/agent/auth.json' }];
  const done = JSON.stringify({ kind: 'quarantined', path: quarantine });
  const fail = (code: string, params: object): string => JSON.stringify({ kind: 'fail', code, params });

  it('is the quarantine, the secrets left in it and the evidence once the stage said quarantined and exited 0', () => {
    expect(repairOutcome([...moved, done], 0, 'posix')).toEqual({ ok: true, quarantine, left, evidence });
    expect(repairOutcome([step('stop'), step('private'), step('quarantine'), planned, '{"kind":"moved"}', done], 0, 'posix')).toEqual({ ok: true, quarantine, left: [] });
    expect(repairOutcome([step('stop'), '{"kind":"absent"}'], 0, 'posix')).toEqual({ ok: true, left: [] });
    // with no ~/.damocles, the configured versions still go
    expect(repairOutcome([step('stop'), '{"kind":"deleted","path":"/opt/dam/ci/.staging-repair-3.7.0-linux-x64"}', '{"kind":"absent"}'], 0, 'posix')).toEqual({ ok: true, left: [] });
  });

  it('keeps the quarantine of a stage killed right after the move, before any version folder went', () => {
    const killed = [step('stop'), step('private'), step('quarantine'), planned, JSON.stringify({ kind: 'evidence', evidence }), '{"kind":"moved"}'];
    expect(repairOutcome(killed, null, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, quarantine, left: [], evidence });
    expect(repairOutcome(killed.slice(0, -1), null, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' } });
  });

  it('maps each of the stage\'s failures, naming the OS for stillRunning and the quarantine once the folder moved', () => {
    const before = [step('stop'), step('private'), step('quarantine'), planned];
    expect(repairOutcome([step('stop'), fail('stillRunning', { pids: '4121 4188' })], 1, 'posix')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } });
    expect(repairOutcome([step('stop'), fail('stillRunning', { pids: '4121' })], 1, 'win32')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '4121', os: 'win32' } });
    expect(repairOutcome([step('stop'), step('private'), fail('notMadePrivate', { folder: '/home/ci/.damocles', reason: 'Operation not permitted' })], 1, 'posix'))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'Operation not permitted' } });
    expect(repairOutcome([...before, fail('otherMachines', { hosts: 'build-02 build-03' })], 1, 'posix')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: 'build-02 build-03' } });
    expect(repairOutcome([...before, fail('daemonRunning', {})], 1, 'posix')).toEqual({ ok: false, code: 'daemonRunning', params: {} });
    expect(repairOutcome([...before, fail('installInProgress', {})], 1, 'posix')).toEqual({ ok: false, code: 'installInProgress', params: {} });
    expect(repairOutcome([...before, fail('quarantineFailed', { folder: '/home/ci/.damocles', quarantine, reason: 'Permission denied' })], 1, 'posix'))
      .toEqual({ ok: false, code: 'quarantineFailed', params: { folder: '/home/ci/.damocles', quarantine, reason: 'Permission denied' } });
    expect(repairOutcome([...moved, fail('deleteFailed', { quarantine, installFolder: '/opt/dam/ci' })], 1, 'posix'))
      .toEqual({ ok: false, code: 'deleteFailed', params: { quarantine, installFolder: '/opt/dam/ci' }, quarantine, left, evidence });
    for (const code of ['runKey', 'userName']) expect(repairOutcome([fail('stageFailed', { code })], 1, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code } });
  });

  it('is stageFailed for a stage that ended or was killed, keeping the quarantine once a version folder went after the move', () => {
    expect(repairOutcome([step('stop')], 1, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '1' } });
    expect(repairOutcome([step('stop'), step('private')], null, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' } });
    expect(repairOutcome(moved, null, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, quarantine, left, evidence });
    expect(repairOutcome([...moved, done], 1, 'posix')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '1' }, quarantine, left, evidence });
  });

  it('is stageFailed protocol for a line outside the protocol or out of order', () => {
    const protocol = { ok: false, code: 'stageFailed', params: { code: 'protocol' } };
    const through = [step('stop'), step('private'), step('quarantine')];
    for (const lines of [
      ['not json'],
      [step('private')],
      [step('stop'), step('quarantine')],
      [step('stop'), '{"kind":"stopping","pids":"4121,4188"}'],
      [step('stop'), '{"kind":"stopping","pids":"0"}'],
      [step('stop'), fail('stillRunning', { pids: 'x' })],
      [...through, fail('otherMachines', { hosts: 'a b;c' })],
      [...through, fail('otherMachines', { hosts: '' })],
      [step('stop'), step('private'), planned, step('quarantine')],
      [...through, planned, JSON.stringify({ kind: 'quarantined', path: '/elsewhere' })],
      [...through, planned],
      [...through, planned, '{"kind":"deleted","path":"/opt/dam/ci/.staging-repair-3.7.0-linux-x64"}'],
      [...through, planned, '{"kind":"left","secret":"sshKey","entry":"settings.json"}'],
      [...through, planned, JSON.stringify({ kind: 'evidence', evidence: { ...evidence, access: 'own' } })],
      [step('stop'), fail('stageFailed', { code: 'keyFile' })],
      [step('stop'), fail('somethingElse', {})],
    ]) expect(repairOutcome([...lines, done], 0, 'posix'), lines.join(' ')).toEqual(protocol);
    // after the move, a line outside the protocol still names the quarantine
    expect(repairOutcome([...through, planned, '{"kind":"moved"}', '{"kind":"moved"}', done], 0, 'posix')).toEqual({ ...protocol, quarantine, left: [] });
  });

  // another account names entries of the folder; no name of its keeps the user from learning that the folder moved, and where
  it('keeps the move and every readable line after one it refuses', () => {
    const through = [step('stop'), step('private'), step('quarantine'), planned];
    const key = '{"kind":"left","secret":"sshKey","entry":"ssh/id_ed25519"}';
    for (const bad of ['not json', '{"kind":"left","secret":"sshKey","entry":"settings.json"}', '{"kind":"evidence","evidence":{"entry":"/home/ci', '{"kind":"odd"}', step('stop')]) {
      expect(repairOutcome([...through, bad, key, '{"kind":"moved"}', done], 0, 'posix'), bad)
        .toEqual({ ok: false, code: 'stageFailed', params: { code: 'protocol' }, quarantine, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] });
    }
    expect(repairOutcome([...through, 'not json', '{"kind":"moved"}', fail('deleteFailed', { quarantine, installFolder: '/opt/dam/ci' })], 1, 'posix')).toMatchObject({ code: 'deleteFailed', quarantine });
  });

  it('shows a left entry another account named with a format or control character as U+FFFD', () => {
    const named = JSON.stringify({ kind: 'left', secret: 'mcp', entry: 'mcp/oauth/a\u202eb' });
    expect(repairOutcome([step('stop'), step('private'), step('quarantine'), planned, named, '{"kind":"moved"}', done], 0, 'posix')).toEqual({ ok: true, quarantine, left: [{ secret: 'mcp', entry: 'mcp/oauth/a\uFFFDb' }] });
  });

  it('carries the cause a stage gives in place of the OS\'s reason', () => {
    expect(repairOutcome([step('stop'), step('private'), fail('notMadePrivate', { folder: '/home/ci/.damocles', reason: '/home/ci', cause: 'leadsToHome' })], 1, 'posix'))
      .toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: '/home/ci', cause: 'leadsToHome' } });
    expect(repairOutcome([step('stop'), step('private'), step('quarantine'), planned, fail('quarantineFailed', { folder: '/home/ci/.damocles', quarantine, reason: '', cause: 'script' })], 1, 'posix'))
      .toEqual({ ok: false, code: 'quarantineFailed', params: { folder: '/home/ci/.damocles', quarantine, reason: '', cause: 'script' } });
  });

  // another repair moved the folder and made a fresh one first: what this one named of the old folder is that one's to report
  it('is a success without a move when another repair finished first, at any step before the move', () => {
    expect(repairOutcome([step('stop'), step('private'), '{"kind":"already"}'], 0, 'posix')).toEqual({ ok: true, already: true, left: [] });
    expect(repairOutcome([step('stop'), step('private'), step('quarantine'), planned, '{"kind":"left","secret":"sshKey","entry":"ssh/id_ed25519"}', '{"kind":"already"}'], 0, 'posix')).toEqual({ ok: true, already: true, left: [] });
    // a folder that needs no repair ends the stage before it stopped anything
    expect(repairOutcome([step('stop'), '{"kind":"already"}'], 0, 'posix')).toEqual({ ok: true, already: true, left: [] });
    expect(repairOutcome(['{"kind":"already"}'], 0, 'posix')).toMatchObject({ code: 'stageFailed', params: { code: 'protocol' } });
    expect(repairOutcome([step('stop'), step('private'), step('quarantine'), planned, '{"kind":"moved"}', '{"kind":"already"}'], 0, 'posix')).toMatchObject({ code: 'stageFailed', params: { code: 'protocol' } });
  });

  // a handle another account opened with WRITE_DAC outlives every DACL the Windows stage sets; the move leaves it on the quarantine
  it('carries heldOpen on every outcome after the stage said so, and reads it only once as the private step starts', () => {
    const held = '{"kind":"heldOpen"}';
    const before = [step('stop'), step('private'), held, step('quarantine'), planned];
    expect(repairOutcome([...before, fail('otherMachines', { hosts: 'build-02' })], 1, 'win32')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: 'build-02' }, heldOpen: true });
    expect(repairOutcome([...before, fail('quarantineFailed', { folder: 'C:\\Users\\ci\\.damocles', quarantine, reason: 'in use' })], 1, 'win32'))
      .toMatchObject({ code: 'quarantineFailed', heldOpen: true });
    expect(repairOutcome([step('stop'), step('private'), held, fail('notMadePrivate', { folder: 'C:\\Users\\ci\\.damocles', reason: 'denied' })], 1, 'win32')).toMatchObject({ code: 'notMadePrivate', heldOpen: true });
    expect(repairOutcome([step('stop'), step('private'), held], null, 'win32')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, heldOpen: true });
    const after = [...before, '{"kind":"moved"}'];
    expect(repairOutcome([...after, done], 0, 'win32')).toEqual({ ok: true, heldOpen: true, quarantine, left: [] });
    expect(repairOutcome([...after, done], 1, 'win32')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '1' }, heldOpen: true, quarantine, left: [] });
    expect(repairOutcome(after, null, 'win32')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, heldOpen: true, quarantine, left: [] });
    expect(repairOutcome([...after, 'not json'], 0, 'win32')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'protocol' }, heldOpen: true, quarantine, left: [] });
    expect(repairOutcome([...after, fail('deleteFailed', { quarantine, installFolder: 'D:\\dam\\ci' })], 1, 'win32')).toMatchObject({ code: 'deleteFailed', params: { quarantine, installFolder: 'D:\\dam\\ci' }, heldOpen: true, quarantine });
    // the folder this stage found held open is the other repair's to report
    expect(repairOutcome([...before, '{"kind":"already"}'], 0, 'win32')).toEqual({ ok: true, already: true, left: [] });
    for (const lines of [[step('stop'), held], [step('stop'), step('private'), held, held], [...before, held], [step('stop'), step('private'), '{"kind":"heldOpen","path":"x"}']]) {
      expect(repairOutcome([...lines, done], 0, 'win32'), lines.join(' ')).toEqual({ ok: false, code: 'stageFailed', params: { code: 'protocol' }, ...(lines.includes(held) && lines.indexOf(held) === 2 ? { heldOpen: true } : {}) });
    }
  });

  describe('the git worktrees that moved with the folder', () => {
    const through = [step('stop'), step('private'), step('quarantine'), planned];
    const at = (name: string): { readonly from: string; readonly to: string } => ({ from: `/home/ci/.damocles/worktrees/app-0a1b2c/${name}`, to: `${quarantine}/worktrees/app-0a1b2c/${name}` });
    const worktree = (name: string, cause: string, more: object = {}): string => JSON.stringify({ kind: 'worktree', ...at(name), project: '/srv/app', record: `/srv/app/.git/worktrees/${name}`, branch: `damocles/${name}`, cause, ...more });
    const reconnected = (name: string): string => JSON.stringify({ kind: 'reconnected', path: at(name).to });
    const of = (name: string): object => ({ ...at(name), project: '/srv/app', record: `/srv/app/.git/worktrees/${name}`, branch: `damocles/${name}` });
    const review = (name: string, cause: string): object => ({ ...of(name), state: 'review', cause });

    it('are reconnected once the stage says so after the move, listed first, and otherwise for review with their cause', () => {
      const lines = [...through, worktree('x1', 'changed'), worktree('gone', 'gone', { project: '', record: '', branch: '' }), worktree('y1', 'failed'), worktree('z1', 'failed'), '{"kind":"moreWorktrees","count":3}', '{"kind":"moved"}', reconnected('z1'), done];
      expect(repairOutcome(lines, 0, 'posix')).toEqual({
        ok: true, quarantine, left: [],
        worktrees: [{ ...of('z1'), state: 'reconnected' }, review('x1', 'changed'), { ...at('gone'), state: 'review', cause: 'gone' }, review('y1', 'failed')],
        moreWorktrees: 3,
      });
    });

    it('stay named on every failure after the move, each for review until it was reconnected, and on none before it', () => {
      const listed = [...through, worktree('x1', 'failed'), worktree('y1', 'foreign')];
      const both = [review('x1', 'failed'), review('y1', 'foreign')];
      const killed = { ok: false, code: 'stageFailed', params: { code: 'killed' } };
      expect(repairOutcome([...listed, '{"kind":"moved"}'], null, 'posix')).toEqual({ ...killed, quarantine, left: [], worktrees: both });
      expect(repairOutcome([...listed, '{"kind":"moved"}', reconnected('x1')], null, 'posix')).toEqual({ ...killed, quarantine, left: [], worktrees: [{ ...of('x1'), state: 'reconnected' }, both[1]] });
      expect(repairOutcome([...listed, '{"kind":"moved"}', fail('deleteFailed', { quarantine, installFolder: '/opt/dam/ci' })], 1, 'posix')).toMatchObject({ code: 'deleteFailed', worktrees: both });
      expect(repairOutcome([...listed, '{"kind":"moved"}', 'not json'], 1, 'posix')).toMatchObject({ code: 'stageFailed', params: { code: 'protocol' }, worktrees: both });
      expect(repairOutcome(listed, null, 'posix')).toEqual(killed);
      expect(repairOutcome([...listed, fail('quarantineFailed', { folder: '/home/ci/.damocles', quarantine, reason: 'x' })], 1, 'posix')).not.toHaveProperty('worktrees');
    });

    it('lie in the quarantine: below it, or, for a mount point, where its names start, and on Windows below its backslashes', () => {
      const mount = '/data/.damocles-quarantine-20260714-143207-*';
      const plannedMount = JSON.stringify({ kind: 'quarantine', path: mount });
      const to = '/data/.damocles-quarantine-20260714-143207-worktrees/app/x1';
      const line = (where: string): string => JSON.stringify({ kind: 'worktree', from: '/data/worktrees/app/x1', to: where, project: '/srv/app', record: '/srv/app/.git/worktrees/x1', branch: 'b', cause: 'changed' });
      const run = (first: string, second: string, end: string): unknown => repairOutcome([...through.slice(0, 3), first, second, '{"kind":"moved"}', end], 0, 'posix');
      expect(run(plannedMount, line(to), JSON.stringify({ kind: 'quarantined', path: mount }))).toMatchObject({ ok: true, worktrees: [{ to, cause: 'changed' }] });
      expect(run(plannedMount, line('/data/worktrees/app/x1'), JSON.stringify({ kind: 'quarantined', path: mount }))).toMatchObject({ code: 'stageFailed' });
      const windows = 'C:\\Users\\ci\\.damocles-quarantine-20260714-143207';
      expect(run(JSON.stringify({ kind: 'quarantine', path: windows }), line(`${windows}\\worktrees\\app\\x1`), JSON.stringify({ kind: 'quarantined', path: windows }))).toMatchObject({ ok: true, worktrees: [{ to: `${windows}\\worktrees\\app\\x1` }] });
    });

    it('are told apart by their paths as printed when the shown ones read the same', () => {
      const line = (name: string): string => JSON.stringify({ kind: 'worktree', ...at(name), project: '', record: '', branch: '', cause: 'failed' });
      const lines = [...through, line('a\u200b'), line('a\u200c'), '{"kind":"moved"}', JSON.stringify({ kind: 'reconnected', path: at('a\u200c').to }), done];
      expect(repairOutcome(lines, 0, 'posix')).toEqual({ ok: true, quarantine, left: [], worktrees: [{ ...at('a\uFFFD'), state: 'reconnected' }, { ...at('a\uFFFD'), state: 'review', cause: 'failed' }] });
    });

    it('are outside the protocol out of order, elsewhere, named twice, past 32, or of an unknown cause', () => {
      const named = Array.from({ length: 33 }, (_, index) => worktree(`w${index}`, 'failed'));
      expect(repairOutcome([...through, ...named.slice(0, 32), '{"kind":"moved"}', done], 0, 'posix')).toMatchObject({ ok: true, worktrees: { length: 32 } });
      const moves = '{"kind":"moved"}';
      for (const lines of [
        [step('stop'), worktree('x1', 'failed')],
        [...through, moves, worktree('x1', 'failed')],
        [...through, ...named, moves],
        [...through, worktree('x1', 'failed'), worktree('x1', 'failed'), moves],
        [...through, worktree('x1', 'odd'), moves],
        [...through, worktree('x1', 'noGit'), moves],
        [...through, worktree('x1', 'shared'), moves],
        [...through, worktree('x1', 'failed', { record: '' }), moves],
        [...through, worktree('x1', 'gone', { project: '' }), moves],
        [...through, worktree('x1', 'failed', { to: '/elsewhere/x1' }), moves],
        [...through, worktree('x1', 'failed', { to: quarantine }), moves],
        [...through, worktree('x1', 'failed', { extra: 1 }), moves],
        [...through, worktree('x1', 'failed', { from: '' }), moves],
        [...through, worktree('x1', 'failed', { branch: 3 }), moves],
        [...through, worktree('x1', 'failed'), reconnected('x1'), moves],
        [...through, worktree('x1', 'failed'), moves, reconnected('y1')],
        [...through, worktree('x1', 'failed'), moves, reconnected('x1'), reconnected('x1')],
        [...through, worktree('x1', 'changed'), moves, reconnected('x1')],
        [...through, moves, '{"kind":"moreWorktrees","count":3}'],
        [...through, '{"kind":"moreWorktrees","count":0}', moves],
        [...through, '{"kind":"moreWorktrees","count":1}', '{"kind":"moreWorktrees","count":1}', moves],
      ]) expect(repairOutcome([...lines, done], 0, 'posix'), lines.slice(3).join(' ')).toMatchObject({ ok: false, code: 'stageFailed', params: { code: 'protocol' } });
    });
  });

  it('reads each line on its own for the live progress, and nothing outside the protocol', () => {
    expect(repairLine(step('quarantine'))).toEqual({ kind: 'step', step: 'quarantine' });
    expect(repairLine(planned)).toEqual({ kind: 'quarantine', path: quarantine });
    expect(repairLine('{"kind":"stopping","pids":"4121 4188"}')).toEqual({ kind: 'stopping', pids: '4121 4188' });
    expect(repairLine(step('connect'))).toBeUndefined();
    expect(repairLine('not json')).toBeUndefined();
  });
});

describe('the POSIX write repair\'s HMAC in a real sh', () => {
  it('keys a run folder as machine-id.ts runKeyOf does, for short, block-long and longer keys', async () => {
    const definitions = buildPosixRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const keys = [OWN_ID, 'hostname:build-01', 'x'.repeat(64), `hostname:${'h'.repeat(120)}`, 'a key with spaces % and \\ backslash'];
    const script = [definitions, ...keys.map((key) => `hmac_sha256 '${key.replaceAll("'", "'\\''")}' "$RUN_FOLDER_LABEL"; echo`)].join('\n');
    const output = await runSh(script);
    expect(output.stdout.toString('utf8').split('\n').filter(Boolean).map((digest) => digest.slice(0, 16)), output.stderr.toString('utf8')).toEqual(keys.map((key) => runKeyOf(key)));
  });
});

describe('the POSIX write repair\'s bounded reads in a real sh', () => {
  it('leave nothing that holds the stage\'s output open once they end, where descriptor 3 is that output', { timeout: 60_000 }, async () => {
    const definitions = buildPosixRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const waitS = 20;
    const script = [definitions, `READ_WAIT_S=${waitS}`, 'dir=$(mktemp -d)', 'printf read > "$dir/file"', '{ read_plain "$dir/file" 10; [ -n "$(bounded_canonical "$dir")" ] && printf " entered"; } 3>&1', 'rm -rf "$dir"'].join('\n');
    const started = Date.now();
    const output = await runSh(script);
    expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe('read entered');
    expect(Date.now() - started).toBeLessThan(waitS * 1000);
  });
});

// One repair in a container: root and dev set up the home /home/dev/<name> (another case's with home) as their users, then the
// stage, its text changed by edit (a pause or a kill at a point), runs as dev, with PATH from path, and after prints what it left
// in `-- <section>` parts; run starts the stage in place of a plain sh.
interface RepairCase {
  readonly run?: string;
  readonly root?: string;
  readonly dev: string;
  readonly home?: string;
  readonly after?: string;
  readonly params?: { readonly installFolder?: string; readonly previousInstallFolder?: string; readonly unsharedFolder?: string };
  readonly path?: string;
  readonly edit?: (stage: string) => string;
}

// the stage ends there as a lost connection or a cancel ends it
const KILL = 'kill -KILL $$';
// where a repair of a ~/.damocles holds every install lock it takes
const HOLDS_LOCKS = 'take_install_lock "$top/server" || fail_released installInProgress';
// a stage that waits for ever ends here, so its case fails alone
const STAGE_LIMIT_S = 90;
type RepairCaseResults = Readonly<Record<string, { readonly lines: string[]; readonly text: string[]; readonly errors: string }>>;

/** The docker program when it runs Linux containers. */
async function linuxDocker(): Promise<string | undefined> {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  if (docker === undefined) return undefined;
  const info = await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
  return info.stdout.toString('utf8').trim() === 'linux' ? docker : undefined;
}

/** Every case's repair in one container, by case; setup and ending run as root before the homes are made and after the last case. */
async function runRepairCases(docker: string, cases: Readonly<Record<string, RepairCase>>, options: { readonly packages: string; readonly tmpfs: readonly string[]; readonly setup?: string; readonly ending?: string }): Promise<RepairCaseResults> {
  const stages = Object.entries(cases).map(([name, { params, edit }]) => [`cat > /tmp/repair-${name}.sh <<'REPAIR_STAGE'`, (edit ?? ((text: string) => text))(buildPosixRepair({ secrets: damoclesSecretEntries(), ...params })), 'REPAIR_STAGE'].join('\n'));
  const devScript = Object.entries(cases).map(([name, { dev, home, after, path: searched, run }]) => `printf '== %s\\n' ${name}\necho '== ${name}' >&2\n(HOME=/home/dev/${home ?? name}; cd "$HOME" && ${dev} && ${run ?? `${searched !== undefined ? `PATH=${searched} ` : ''}/usr/bin/timeout -s KILL ${STAGE_LIMIT_S} /bin/sh /tmp/repair-${name}.sh`}; printf '%s %s\\n' '-- exit' "$?"; ${after ?? ':'})`).join('\n');
  const script = [
    `apk add --no-cache ${options.packages} >/dev/null 2>&1 || exit 90`,
    'adduser -D dev && adduser -D bob',
    `printf '%s\\n' ${OWN_ID} > /etc/machine-id`,
    ...(options.setup !== undefined ? [options.setup] : []),
    ...Object.entries(cases).filter(([, { home }]) => home === undefined).map(([name, { root }]) => `mkdir /home/dev/${name} && cd /home/dev/${name} && ${root ?? ':'} && chown dev:dev /home/dev/${name}`),
    ...stages,
    "cat > /tmp/dev.sh <<'DEV_SCRIPT'",
    devScript,
    'DEV_SCRIPT',
    'su dev -s /bin/sh -c "sh /tmp/dev.sh"',
    options.ending ?? ':',
  ].join('\n');
  const output = await runProcess({ file: docker, args: ['run', '--rm', '-i', ...options.tmpfs.flatMap((folder) => ['--tmpfs', folder]), ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 400_000 });
  const stderr = output.stderr.toString('utf8');
  expect(output.exit?.code, stderr).toBe(0);
  const errors = Object.fromEntries(stderr.split(/^== /m).slice(1).map((part) => [part.slice(0, part.indexOf('\n')), part.slice(part.indexOf('\n') + 1)]));
  return Object.fromEntries(output.stdout.toString('utf8').split(/^== /m).slice(1).map((part) => {
    const [name, ...rest] = part.split('\n');
    return [name!, { lines: stageLines(rest.join('\n')), text: rest.filter((line) => line !== '' && !line.startsWith(MARKER)), errors: errors[name!] ?? '' }];
  }));
}

/** What a case's after printed under `-- <name>`. */
const section = (text: readonly string[], name: string): string[] => {
  const at = text.indexOf(`-- ${name}`);
  const end = text.findIndex((line, index) => index > at && line.startsWith('-- '));
  return at < 0 ? [] : text.slice(at + 1, end < 0 ? undefined : end);
};
/** What a case's stage printed and logged, for a failed assertion. */
const saidIn = (results: RepairCaseResults, name: string): string => `${results[name]!.text.join('\n')}\n${results[name]!.errors}`;
/** The outcome of a case's stage by its lines and the exit code it ended with. */
function outcomeIn(results: RepairCaseResults, name: string): RepairOutcome {
  const exit = /^-- exit (\d+)$/m.exec(results[name]!.text.join('\n'))?.[1];
  if (exit === undefined) throw new Error(`the stage of ${name} did not run: ${saidIn(results, name)}`);
  return repairOutcome(results[name]!.lines, Number(exit), 'posix');
}
const plannedOf = (lines: readonly string[]): string => (JSON.parse(lines.find((line) => line.includes('"kind":"quarantine"'))!) as { path: string }).path;

// a file of the folder bob may change, which makes a repair of it a write repair
const writeClass = ': > .damocles/hooks.json && setfacl -m u:bob:rw- .damocles/hooks.json';

describe('the write repair in a Linux container', async () => {
  const docker = await linuxDocker();
  const ownKey = runKeyOf(OWN_ID);
  // a server version folder whose Node is BusyBox: a link named like an applet runs it with /proc/<pid>/exe at node/node
  const version = (folder: string): string => `mkdir -p ${folder}/node && cp /bin/busybox ${folder}/node/node && : > ${folder}/server-package.json`;
  const record = (file: string, host: string): string => `printf '{"version":"3.7.0","pid":4242,"hostname":"%s","endpoint":"/tmp/x","socketFolder":null,"updatedAt":0}' ${host} > ${file}`;
  // each entry of a folder with its mode and owner, relative to the home
  const listing = (folder: string): string => `find ${folder} -mindepth 1 -maxdepth 1 -exec stat -c '%n %a %U' {} + 2>/dev/null | sed "s|^$HOME/||" | sort`;
  // whether each pid still runs: a zombie, which nothing reaped, has ended
  const states = "for p in $(cat pids); do if [ -e /proc/$p ] && [ \"$(sed 's/.*) //' /proc/$p/stat | cut -c 1)\" != Z ]; then echo \"alive $p\"; else echo \"gone $p\"; fi; done";
  const cases: Record<string, RepairCase> = {
    stop: {
      dev: [
        'umask 022', 'mkdir -m 755 .damocles .damocles/server', writeClass, version('.damocles/server/3.7.0-linux-x64'), version('x'), 'rm x/server-package.json', 'mkdir bin other',
        'ln -s "$HOME/.damocles/server/3.7.0-linux-x64/node/node" bin/sleep && ln -s "$HOME/.damocles/server/3.7.0-linux-x64/node/node" bin/sh && ln -s "$HOME/x/node/node" other/sleep',
        '{ bin/sleep 600 & echo $! > proved; }', // /bin/sleep by its path, which BusyBox execs rather than forking itself, so the waits never run node/node
        "{ bin/sh -c 'trap \"\" TERM; while :; do /bin/sleep 1; done' & echo $! >> proved; }",
        '{ sleep 600 & echo $! > unproved; }', '{ other/sleep 600 & echo $! >> unproved; }', 'cat proved unproved > pids', 'sleep 1',
      ].join(' && '),
      after: `printf '%s\\n' '-- proved'; cat proved; printf '%s\\n' '-- states'; ${states}; kill $(cat unproved)`,
    },
    interrupted: {
      // the stage ends right before it first changes a mode, as a lost connection would
      dev: `mkdir -m 755 .damocles .damocles/server && ${writeClass}`,
      edit: (stage) => insertAfter(stage, 'write_marker "$others" || echo "[repair] writing repair-pending into $top/server failed; it is settled below" >&2', KILL),
      after: `printf '%s\\n' '-- marker'; stat -c '%a %s' .damocles/server/repair-pending; printf '%s\\n' '-- home'; ${listing('$HOME')}`,
    },
    // the same home again, without the interruption: the repair runs over its own marker
    again: { home: 'interrupted', dev: ':', after: `printf '%s\\n' '-- home'; ${listing('$HOME')}` },
    otherHosts: {
      dev: [
        `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass}`,
        `mkdir -p .damocles/server/run-aaaaaaaaaaaaaaaa/terminal-hosts .damocles/server/run-bbbbbbbbbbbbbbbb .damocles/server/run-cccccccccccccccc .damocles/server/run-dddddddddddddddd .damocles/server/run-${ownKey}`,
        record('.damocles/server/run-aaaaaaaaaaaaaaaa/daemon.pid', 'build-02'), record('.damocles/server/run-aaaaaaaaaaaaaaaa/terminal-hosts/77.json', 'build-03'),
        record('.damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid', 'build-04'), "touch -d '2099-01-01 00:00:00' .damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid",
        record('.damocles/server/run-cccccccccccccccc/daemon.pid', 'build-05'), "touch -d '2000-01-01 00:00:00' .damocles/server/run-cccccccccccccccc/daemon.pid",
        record('.damocles/server/run-dddddddddddddddd/daemon.pid', '"$(uname -n)"'),
        record(`.damocles/server/run-${ownKey}/daemon.pid`, 'build-06'),
        // a live record that names no host still counts
        `mkdir .damocles/server/run-eeeeeeeeeeeeeeee && printf '{"version":"3.7.0","pid":4242}' > .damocles/server/run-eeeeeeeeeeeeeeee/daemon.pid`,
      ].join(' && '),
      after: `printf '%s\\n' '-- marker'; cat .damocles/server/repair-pending; printf '%s\\n' '-- home'; ${listing('$HOME')}`,
    },
    // a devcontainer's data volume after a rebuild: the old container's record names a machine that is gone
    unshared: {
      params: { unsharedFolder: '/home/dev/unshared/volume' },
      dev: `mkdir -m 755 volume && ln -s "$HOME/volume" .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir .damocles/server/run-aaaaaaaaaaaaaaaa && ${record('.damocles/server/run-aaaaaaaaaaaaaaaa/daemon.pid', '0123456789ab')}`,
    },
    // the same records in a ~/.damocles elsewhere count
    unsharedElsewhere: {
      root: 'mkdir -p /srv/volume',
      params: { unsharedFolder: '/srv/volume' },
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir .damocles/server/run-aaaaaaaaaaaaaaaa && ${record('.damocles/server/run-aaaaaaaaaaaaaaaa/daemon.pid', '0123456789ab')}`,
    },
    inheritedAcl: {
      root: 'setfacl -m d:u:bob:rwx .',
      dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && : > .damocles/hooks.json',
      after: `: > .damocles/later; printf '%s\\n' '-- acl'; getfacl -R -P -s -p "$HOME"/.damocles "$HOME"/.damocles-quarantine-* | grep '^# file'; printf '%s\\n' '-- home'; ${listing('$HOME')}`,
    },
    // a record dated in the future counts as forged
    futureOnly: {
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir .damocles/server/run-bbbbbbbbbbbbbbbb && ${record('.damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid', 'build-04')} && touch -d '2099-01-01 00:00:00' .damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid`,
    },
    // a running machine whose clock is a little ahead of this one's
    clockAhead: {
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir .damocles/server/run-bbbbbbbbbbbbbbbb && ${record('.damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid', 'build-04')} && touch -d "@$(($(date +%s) + 240))" .damocles/server/run-bbbbbbbbbbbbbbbb/daemon.pid`,
    },
    // a folder another device's repair made fresh since the refusal on screen, with its server running
    healthy: {
      root: 'mkdir -m 1777 /opt/healthy',
      params: { installFolder: '/opt/healthy' },
      dev: [
        `mkdir -m 700 .damocles .damocles/server .damocles/server/run-${ownKey} /opt/healthy/dev && : > .damocles/settings.json`, version('.damocles/server/3.7.0-linux-x64'), version('/opt/healthy/dev/3.7.0-linux-x64'), 'mkdir bin',
        'ln -s "$HOME/.damocles/server/3.7.0-linux-x64/node/node" bin/sleep', '{ bin/sleep 600 & echo $! > pids; }', 'sleep 1', 'find .damocles /opt/healthy | sort > before',
      ].join(' && '),
      after: `printf '%s\\n' '-- states'; ${states}; kill $(cat pids); printf '%s\\n' '-- changed'; find .damocles /opt/healthy | sort | diff before -; printf '%s\\n' '-- home'; ${listing('$HOME')}`,
    },
    // the previous install folder's path ends the configured one's
    installSuffix: {
      root: 'mkdir -p -m 1777 /data/opt/suffix /opt/suffix && chmod 755 /data /data/opt',
      params: { installFolder: '/data/opt/suffix', previousInstallFolder: '/opt/suffix' },
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 /data/opt/suffix/dev /opt/suffix/dev && ${version('/data/opt/suffix/dev/3.7.0-linux-x64')} && ${version('/opt/suffix/dev/3.6.0-linux-x64')}`,
      after: `printf '%s\\n' '-- installs'; ${listing('/data/opt/suffix/dev')}; ${listing('/opt/suffix/dev')}`,
    },
    // mv copies a folder of a lower image layer, so the quarantine is another inode
    imageLayer: {
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass}`,
      edit: (stage) => swap(stage, 'elif move_entry "$top" "$quarantine" 2>"$errors"; then', 'elif cp -a "$top" "$quarantine" 2>"$errors" && rm -rf "$top"; then'),
      after: `printf '%s\\n' '-- home'; ${listing('$HOME')}`,
    },
    manyLeft: {
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -p .damocles/mcp/oauth && for n in $(seq 1 62); do : > .damocles/mcp/oauth/a-$n; done`,
    },
    // a sign-in file without a credential beside pi's lock, and with a copy beside it
    emptyAuth: { dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -p .damocles/pi/agent/auth.json.lock && printf '{}' > .damocles/pi/agent/auth.json` },
    copiedAuth: { dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -p .damocles/pi/agent && printf '{}' > .damocles/pi/agent/auth.json && : > .damocles/pi/agent/auth.json~` },
    // a chmod that says nothing and changes nothing
    stillOpen: { dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass}`, edit: withPath('/opt/nochmod') },
    noFind: { dev: `mkdir -m 755 .damocles && ${writeClass}`, edit: withPath('/opt/nofind') },
    // a cancel ends the stage while its temporary files are there
    ended: {
      dev: `mkdir -m 755 .damocles && ${writeClass} && ls -d /tmp/tmp.* > before 2>/dev/null || :`,
      edit: (stage) => insertAfter(stage, `say '{"kind":"step","step":"private"}'`, 'kill -TERM $$'),
      after: "printf '%s\\n' '-- temp'; ls -d /tmp/tmp.* 2>/dev/null | diff before -",
    },
    // the same while it holds the configured install folder's lock, which stays in place, with a ~/.damocles and without one
    endedLocked: {
      root: 'mkdir -m 1777 /opt/ended',
      params: { installFolder: '/opt/ended' },
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 /opt/ended/dev && ${version('/opt/ended/dev/3.7.0-linux-x64')}`,
      edit: (stage) => insertAfter(stage, HOLDS_LOCKS, 'ls -A /opt/ended/dev >&2; kill -TERM $$'),
      after: "printf '%s\\n' '-- install'; ls -A /opt/ended/dev",
    },
    endedAbsent: {
      root: 'mkdir -m 1777 /opt/absent',
      params: { installFolder: '/opt/absent' },
      dev: `mkdir -m 700 /opt/absent/dev && ${version('/opt/absent/dev/3.7.0-linux-x64')}`,
      // the first of the two places that take it, where there is no ~/.damocles
      edit: (stage) => insertAfter(stage, 'lock_installs || fail_released installInProgress', 'ls -A /opt/absent/dev >&2; kill -TERM $$'),
      after: "printf '%s\\n' '-- install'; ls -A /opt/absent/dev",
    },
    // the reader of its output and its log ends after the planned quarantine, as a dropped connection does
    ...Object.fromEntries(Object.entries(SHELLS).map(([name, shell]): [string, RepairCase] => [`dropped${name}`, {
      root: `mkdir -m 1777 /opt/dropped${name}`,
      params: { installFolder: `/opt/dropped${name}` },
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 /opt/dropped${name}/dev && ${version(`/opt/dropped${name}/dev/3.7.0-linux-x64`)} && ls -d /tmp/tmp.* > before 2>/dev/null || :`,
      edit: (stage) => insertAfter(stage, HOLDS_LOCKS, `sleep 1; ls -A /opt/dropped${name}/dev > "$HOME/held"`),
      run: `{ /usr/bin/timeout -s KILL ${STAGE_LIMIT_S} ${shell} /tmp/repair-dropped${name}.sh 2>&1; echo "$?" > ended; } | sed '/"kind":"quarantine"/q'; sh -c "exit $(cat ended)"`,
      after: `printf '%s\\n' '-- held'; cat held; printf '%s\\n' '-- install'; ls -A /opt/dropped${name}/dev; printf '%s\\n' '-- temp'; ls -d /tmp/tmp.* 2>/dev/null | diff before -`,
    }])),
    noTemp: { dev: `mkdir -m 755 .damocles && ${writeClass}`, edit: withPath('/opt/nomktemp') },
    // stage 1 refuses this server folder though its top is private, and no other entry shows it
    rootServer: { root: 'mkdir -m 700 .damocles .damocles/server && chown dev:dev .damocles', dev: ':', after: `printf '%s\\n' '-- home'; ${listing('$HOME')}` },
    // a private top with an entry bob may change, whose classification does not finish
    killedAwk: { dev: `mkdir -m 700 .damocles .damocles/server && ${writeClass}`, edit: withPath('/opt/killedawk') },
    installLock: {
      root: 'mkdir -m 1777 /opt/locked',
      params: { installFolder: '/opt/locked' },
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 /opt/locked/dev && ${version('/opt/locked/dev/3.7.0-linux-x64')} && mkdir /opt/locked/dev/install.lock && { sleep 600 & echo $! > holder; } && printf '%s %s\\n' "$(uname -n)" "$(cat holder)" > /opt/locked/dev/install.lock/owner`,
      after: `printf '%s\\n' '-- install'; ${listing('/opt/locked/dev')}; printf '%s\\n' '-- home'; ${listing('$HOME')}; kill $(cat holder)`,
    },
    rename: {
      root: 'mkdir -m 755 .damocles .damocles/bob && : > .damocles/bob/notes && chown -R bob:bob .damocles/bob && chown dev:dev .damocles && mkdir -m 1777 /opt/dam /opt/prev',
      params: { installFolder: '/opt/dam', previousInstallFolder: '/opt/prev' },
      dev: [
        'mkdir -m 700 .damocles/server .damocles/ssh && mkdir -p .damocles/pi/agent .damocles/mcp/oauth/sha256-a && : > .damocles/ssh/id_ed25519 && : > .damocles/ssh/id_ed25519.pub',
        'printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json && : > .damocles/mcp/oauth/sha256-a/tokens.json && : > .damocles/settings.json && : > .damocles/mcp.json',
        `mkdir -m 700 /opt/dam/dev /opt/prev/dev && ${version('/opt/dam/dev/3.7.0-linux-x64')} && mkdir /opt/dam/dev/.staging-0a1b && : > /opt/dam/dev/security-floor && ${version('/opt/prev/dev/3.6.0-linux-x64')}`,
        // a lock whose holder is gone is taken over
        "mkdir /opt/dam/dev/install.lock && printf '%s 999999\\n' \"$(uname -n)\" > /opt/dam/dev/install.lock/owner",
      ].join(' && '),
      after: `printf '%s\\n' '-- home'; ${listing('$HOME')}; printf '%s\\n' '-- fresh'; ${listing('$HOME/.damocles/')}; printf '%s\\n' '-- quarantine'; ${listing('$HOME/.damocles-quarantine-*')}; printf '%s\\n' '-- installs'; ${listing('/opt/dam/dev')}; ${listing('/opt/prev/dev')}`,
    },
    // install folders another account could change or rename: one 777 without the sticky bit, one whose <user> folder bob may write
    unsafeInstalls: {
      root: 'mkdir -m 777 /opt/open && mkdir -m 755 /opt/shared && chown dev:dev /opt/shared',
      params: { installFolder: '/opt/open', previousInstallFolder: '/opt/shared' },
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 /opt/open/dev /opt/shared/dev && ${version('/opt/open/dev/3.7.0-linux-x64')} && ${version('/opt/shared/dev/3.6.0-linux-x64')} && setfacl -m u:bob:rwx /opt/shared/dev`,
      after: `printf '%s\\n' '-- installs'; ${listing('/opt/open/dev')}; ${listing('/opt/shared/dev')}`,
    },
    deleteFailed: {
      root: 'mkdir -m 1777 /opt/stuck && mkdir -p -m 700 /opt/stuck/dev/3.7.0-linux-x64/root-owned && : > /opt/stuck/dev/3.7.0-linux-x64/server-package.json && : > /opt/stuck/dev/3.7.0-linux-x64/root-owned/file && chown dev:dev /opt/stuck/dev /opt/stuck/dev/3.7.0-linux-x64 /opt/stuck/dev/3.7.0-linux-x64/server-package.json && chmod 755 /opt/stuck/dev/3.7.0-linux-x64/root-owned',
      params: { installFolder: '/opt/stuck' },
      dev: `mkdir -m 755 .damocles && ${writeClass}`,
      after: `printf '%s\\n' '-- install'; find /opt/stuck/dev -mindepth 1 -maxdepth 1 -exec stat -c '%n %a %U' {} + | sort`,
    },
    // another account's folder where the server folder goes, which the user cannot write the marker into
    foreignServer: {
      root: 'mkdir -m 755 .damocles && mkdir -m 755 .damocles/server && chown bob:bob .damocles/server && chown dev:dev .damocles',
      dev: ':',
      after: `printf '%s\\n' '-- quarantine'; ${listing('$HOME/.damocles-quarantine-*')}`,
    },
    plantedMarker: {
      root: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir .damocles/server/repair-pending && chown dev:dev .damocles .damocles/server && chown bob:bob .damocles/server/repair-pending',
      dev: ':',
    },
    home: {
      dev: `chmod 755 "$HOME" && ln -s "$HOME" .damocles`,
      after: `printf '%s\\n' '-- mode'; stat -c '%a' "$HOME"`,
    },
    linked: {
      dev: `mkdir -m 755 data data/dam && ln -s "$HOME/data/dam" .damocles && ${writeClass}`,
      after: `printf '%s\\n' '-- data'; ${listing('$HOME/data')}; printf '%s\\n' '-- link'; readlink .damocles`,
    },
    // the devcontainer's data volume: a mount point keeps its place, and its entries move aside inside it
    mount: {
      root: 'chown dev:dev /mnt/vol && chmod 755 /mnt/vol && mkdir /mnt/vol/bob && chown bob:bob /mnt/vol/bob',
      dev: 'ln -s /mnt/vol .damocles && mkdir -m 700 .damocles/server && : > .damocles/settings.json && mkdir .damocles/.damocles-quarantine-20200101-000000-old',
      after: `printf '%s\\n' '-- volume'; find /mnt/vol -mindepth 1 -maxdepth 1 -exec stat -c '%n %a %U' {} + | sort; printf '%s\\n' '-- top'; stat -c '%a' /mnt/vol`,
    },
    // an entry that is a mount itself, which no rename moves
    nestedMount: {
      root: 'chown dev:dev /mnt/nest && chmod 755 /mnt/nest',
      dev: `ln -s /mnt/nest .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir .damocles/agents`,
      after: "printf '%s\\n' '-- volume'; ls -A /mnt/nest",
    },
  };
  let results: RepairCaseResults = {};

  beforeAll(async () => {
    if (docker === undefined) return;
    const definitions = buildPosixRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const ending = [
      "cat > /tmp/key.sh <<'KEY_SCRIPT'",
      definitions,
      'printf "%s %s\\n" "$(run_key)" "$(uname -n)"',
      'KEY_SCRIPT',
      "printf '== key\\n-- id\\n'",
      'su dev -s /bin/sh -c "sh /tmp/key.sh"',
      'rm /etc/machine-id',
      "printf -- '-- hostname\\n'",
      'su dev -s /bin/sh -c "sh /tmp/key.sh"',
      "printf -- '-- removed\\n'",
      'find /home /opt /mnt -name removed',
    ].join('\n');
    const setup = [
      toolsWithout('/opt/nofind', 'find'), toolsWithout('/opt/nochmod', 'chmod'), "printf '#!/bin/sh\\n' > /opt/nochmod/chmod && chmod 755 /opt/nochmod/chmod",
      toolsWithout('/opt/nomktemp', 'mktemp'), "printf '#!/bin/sh\\nexit 1\\n' > /opt/nomktemp/mktemp && chmod 755 /opt/nomktemp/mktemp", KILLED_AWK, BASH_AS_SH,
    ].join('\n');
    results = await runRepairCases(docker, cases, { packages: 'acl dash bash', tmpfs: ['/mnt/vol', '/mnt/nest', '/mnt/nest/mounted'], setup, ending });
  }, 420_000);

  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  const said = (name: string): string => saidIn(results, name);
  const outcomeOf = (name: string): RepairOutcome => outcomeIn(results, name);

  it.skipIf(skip)('stops only the processes running an installed version\'s Node, killing one that ignores TERM (needs Docker with Linux containers)', () => {
    const { lines, text } = results['stop']!;
    const proved = section(text, 'proved');
    expect(outcomeOf('stop'), said('stop')).toMatchObject({ ok: true });
    expect((JSON.parse(lines.find((line) => line.includes('"stopping"'))!) as { pids: string }).pids.split(' ').sort()).toEqual([...proved].sort());
    expect(lines).toContain(JSON.stringify({ kind: 'killed', pids: proved[1] }));
    const states = section(text, 'states');
    expect(states.filter((line) => line.startsWith('gone ')).map((line) => line.slice(5)).sort()).toEqual([...proved].sort());
    expect(states.filter((line) => line.startsWith('alive '))).toHaveLength(2);
  });

  it.skipIf(skip)('writes the marker before it changes any mode, so a run ended there leaves the folder refused and unmoved (needs Docker with Linux containers)', () => {
    const { lines, text } = results['interrupted']!;
    expect(lines).toEqual([step('stop'), step('private')]);
    expect(text).toContain('-- exit 137');
    expect(section(text, 'marker')).toEqual(['600 0']);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 755 dev']);
    expect(outcomeOf('again')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
  });

  it.skipIf(skip)('ends with already for a folder that is private, unmarked and open nowhere inside, stopping, writing and deleting nothing (needs Docker with Linux containers)', () => {
    const { lines, text } = results['healthy']!;
    expect(lines, said('healthy')).toEqual([step('stop'), '{"kind":"already"}']);
    expect(outcomeOf('healthy')).toEqual({ ok: true, already: true, left: [] });
    expect(section(text, 'states')).toEqual([expect.stringMatching(/^alive /)]);
    expect(section(text, 'changed')).toEqual([]);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 700 dev']);
  });

  it.skipIf(skip)('gives a cause in place of a reason the OS did not give: the folder still open, or a program it needs missing (needs Docker with Linux containers)', () => {
    expect(outcomeOf('stillOpen'), said('stillOpen')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/stillOpen/.damocles', reason: '', cause: 'stillOpen' } });
    expect(outcomeOf('noFind'), said('noFind')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/noFind/.damocles', reason: 'find', cause: 'toolMissing' } });
  });

  it.skipIf(skip)('leaves no temporary file and no lock of a configured install folder when a cancel or a dropped connection ends it (needs Docker with Linux containers)', () => {
    const dropped = Object.keys(SHELLS).map((shell) => `dropped${shell}`);
    for (const name of ['ended', 'endedLocked', 'endedAbsent', ...dropped]) expect(results[name]!.text, said(name)).toContain('-- exit 143');
    for (const name of ['ended', ...dropped]) expect(section(results[name]!.text, 'temp'), said(name)).toEqual([]);
    // each held the lock when it ended
    for (const name of ['endedLocked', 'endedAbsent']) expect(results[name]!.errors.split('\n'), said(name)).toContain('install.lock');
    for (const name of ['endedLocked', 'endedAbsent']) expect(section(results[name]!.text, 'install'), said(name)).toEqual(['3.7.0-linux-x64']);
    for (const name of dropped) {
      expect(section(results[name]!.text, 'held'), said(name)).toContain('install.lock');
      // it had staged the version by the time it wrote again
      expect(section(results[name]!.text, 'install'), said(name)).toEqual(['.staging-repair-3.7.0-linux-x64']);
    }
  });

  it.skipIf(skip)('says that it could not make its temporary files, before it stops or changes anything (needs Docker with Linux containers)', () => {
    expect(results['noTemp']!.lines, said('noTemp')).toHaveLength(1);
    expect(outcomeOf('noTemp'), said('noTemp')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/noTemp/.damocles', reason: '', cause: 'script' } });
  });

  it.skipIf(skip)('repairs a private folder whose server folder is root\'s, or whose classification did not finish, rather than saying it needs none (needs Docker with Linux containers)', () => {
    expect(outcomeOf('rootServer'), said('rootServer')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE), evidence: { entry: '/home/dev/rootServer/.damocles/server', access: 'change', whoKind: 'user', whoName: 'root', acl: 0 } });
    expect(section(results['rootServer']!.text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 700 dev', expect.stringMatching(/^\.damocles-quarantine-\S+ 700 dev$/)]);
    const unfinished = outcomeOf('killedAwk');
    expect(unfinished, said('killedAwk')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect(unfinished).not.toHaveProperty('evidence');
  });

  it.skipIf(skip)('keeps the folder private and marked, naming the other machines\' live records, never a future-dated, stale or own one (needs Docker with Linux containers)', () => {
    const { text } = results['otherHosts']!;
    expect(outcomeOf('otherHosts')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: '? build-02 build-03' } });
    expect(section(text, 'marker')).toEqual(['build-02', 'build-03']);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 700 dev']);
    expect(outcomeOf('futureOnly')).toMatchObject({ ok: true, quarantine: expect.any(String) });
    // a machine whose clock runs up to five minutes ahead is none that forged its record
    expect(outcomeOf('clockAhead'), said('clockAhead')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: 'build-04' } });
  });

  it.skipIf(skip)('counts no other machine\'s record in the folder main says only this machine mounts, and every one elsewhere (needs Docker with Linux containers)', () => {
    expect(outcomeOf('unshared'), said('unshared')).toMatchObject({ ok: true, quarantine: expect.stringMatching(/^\/home\/dev\/unshared\/\.damocles-quarantine-/) });
    expect(outcomeOf('unsharedElsewhere')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: '0123456789ab' } });
  });

  // the entries inside keep what they had, as evidence: the closed top denies every path to them
  it.skipIf(skip)('leaves no entry of a home\'s default ACL on the quarantine itself or in the fresh folder (needs Docker with Linux containers)', () => {
    const { lines, text } = results['inheritedAcl']!;
    expect(outcomeOf('inheritedAcl')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect(section(text, 'acl')).toEqual([`# file: ${plannedOf(lines)}/hooks.json`]);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual([expect.stringMatching(/^\.damocles 700 dev$/), expect.stringMatching(/^\.damocles-quarantine-\S+ 700 dev$/)]);
  });

  it.skipIf(skip)('moves nothing while a live stage holds an install lock (needs Docker with Linux containers)', () => {
    const { text } = results['installLock']!;
    expect(outcomeOf('installLock')).toEqual({ ok: false, code: 'installInProgress', params: {} });
    expect(section(text, 'install')).toEqual(['/opt/locked/dev/3.7.0-linux-x64 755 dev', '/opt/locked/dev/install.lock 755 dev']);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 700 dev']);
  });

  it.skipIf(skip)('moves the folder aside with an entry another account owns, makes a fresh private one and deletes the configured and previous versions (needs Docker with Linux containers)', () => {
    const { lines, text } = results['rename']!;
    const quarantine = plannedOf(lines);
    expect(quarantine).toMatch(QUARANTINE);
    expect(outcomeOf('rename')).toEqual({
      ok: true,
      quarantine,
      left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'piAuth', entry: 'pi/agent/auth.json' }, { secret: 'mcp', entry: 'mcp/oauth/sha256-a' }, { secret: 'configTokens', entry: 'mcp.json' }],
      evidence: { entry: expect.stringMatching(/^\/home\/dev\/rename\/\.damocles\/bob/), access: 'change', whoKind: 'user', whoName: 'bob', acl: 0 },
    });
    const name = quarantine.slice('/home/dev/rename/'.length);
    expect(section(text, 'home').filter((line) => line.startsWith('.damocles'))).toEqual(['.damocles 700 dev', `${name} 700 dev`]);
    expect(section(text, 'fresh')).toEqual([]);
    // only the top and the server folder are closed; the rest keeps its modes as evidence
    expect(section(text, 'quarantine')).toEqual(expect.arrayContaining([`${name}/bob 755 bob`, `${name}/server 700 dev`, `${name}/settings.json 644 dev`]));
    expect(section(text, 'installs')).toEqual(['/opt/dam/dev/security-floor 644 dev']);
    expect(lines.filter((line) => line.includes('"deleted"')).sort()).toEqual([
      '{"kind":"deleted","path":"/opt/dam/dev/.staging-0a1b"}', '{"kind":"deleted","path":"/opt/dam/dev/.staging-repair-3.7.0-linux-x64"}', '{"kind":"deleted","path":"/opt/prev/dev/.staging-repair-3.6.0-linux-x64"}',
    ]);
  });

  it.skipIf(skip)('names at most 60 entries left of one secret entry, then the entry itself for the rest (needs Docker with Linux containers)', () => {
    const left = outcomeOf('manyLeft').left!;
    expect(left, said('manyLeft')).toHaveLength(61);
    expect(left.at(-1)).toEqual({ secret: 'mcp', entry: 'mcp/oauth' });
  });

  it.skipIf(skip)('names a sign-in file it leaves only when that or a name beside it may hold a credential (needs Docker with Linux containers)', () => {
    expect(outcomeOf('emptyAuth'), said('emptyAuth')).toMatchObject({ ok: true, left: [] });
    expect(outcomeOf('copiedAuth'), said('copiedAuth')).toMatchObject({ ok: true, left: [{ secret: 'piAuth', entry: 'pi/agent/auth.json' }] });
  });

  it.skipIf(skip)('deletes the versions of a previous install folder whose path ends the configured one\'s (needs Docker with Linux containers)', () => {
    expect(outcomeOf('installSuffix'), said('installSuffix')).toMatchObject({ ok: true });
    expect(section(results['installSuffix']!.text, 'installs')).toEqual([]);
  });

  it.skipIf(skip)('takes the quarantine mv copied from an image layer as its own, by the marker in it (needs Docker with Linux containers)', () => {
    expect(outcomeOf('imageLayer'), said('imageLayer')).toMatchObject({ ok: true, quarantine: plannedOf(results['imageLayer']!.lines) });
    expect(section(results['imageLayer']!.text, 'home').filter((line) => line.startsWith('.damocles'))).toHaveLength(2);
  });

  // another account could swap a link into the walk of a folder it may change, so the repair acts on none by path
  it.skipIf(skip)('leaves configured install folders another account could change or rename as they are (needs Docker with Linux containers)', () => {
    const { lines, text } = results['unsafeInstalls']!;
    expect(outcomeOf('unsafeInstalls')).toMatchObject({ ok: true, quarantine: plannedOf(lines) });
    expect(lines.filter((line) => line.includes('"deleted"'))).toEqual([]);
    expect(section(text, 'installs').map((line) => line.split(' ')[0])).toEqual(['/opt/open/dev/3.7.0-linux-x64', '/opt/shared/dev/3.6.0-linux-x64']);
  });

  // a version folder is renamed aside before the folder moves, so no connect after a failed delete runs the old server
  it.skipIf(skip)('leaves no runnable version folder when one cannot be deleted, failing deleteFailed after the move (needs Docker with Linux containers)', () => {
    const { lines, text } = results['deleteFailed']!;
    const quarantine = plannedOf(lines);
    expect(outcomeOf('deleteFailed')).toMatchObject({ ok: false, code: 'deleteFailed', params: { quarantine, installFolder: '/opt/stuck/dev' }, quarantine });
    expect(section(text, 'install').map((line) => line.split(' ')[0])).toEqual(['/opt/stuck/dev/.staging-repair-3.7.0-linux-x64']);
  });

  it.skipIf(skip)('moves a server folder another account owns aside and writes the marker into a fresh one, finishing the repair (needs Docker with Linux containers)', () => {
    const { lines, text } = results['foreignServer']!;
    const quarantine = plannedOf(lines);
    expect(outcomeOf('foreignServer')).toMatchObject({ ok: true, quarantine });
    const name = quarantine.slice('/home/dev/foreignServer/'.length);
    const listed = section(text, 'quarantine');
    expect(listed).toContain(`${name}/server 700 dev`);
    expect(listed.filter((line) => line.startsWith(`${name}/.server-aside-`)).map((line) => line.split(' ').slice(1).join(' '))).toEqual(['755 bob']);
  });

  it.skipIf(skip)('makes the folder private and moves it though another account put a folder where the marker goes (needs Docker with Linux containers)', () => {
    expect(outcomeOf('plantedMarker')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
  });

  it.skipIf(skip)('refuses a ~/.damocles that leads to the home itself, changing nothing (needs Docker with Linux containers)', () => {
    expect(outcomeOf('home')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/dev/home/.damocles', reason: '/home/dev/home', cause: 'leadsToHome' } });
    expect(section(results['home']!.text, 'mode')).toEqual(['755']);
  });

  it.skipIf(skip)('moves a linked folder aside beside what the link reaches and makes it again there, so the link still resolves (needs Docker with Linux containers)', () => {
    const { lines, text } = results['linked']!;
    const quarantine = plannedOf(lines);
    expect(quarantine).toMatch(/^\/home\/dev\/linked\/data\/\.damocles-quarantine-\d{8}-\d{6}$/);
    expect(outcomeOf('linked')).toMatchObject({ ok: true, quarantine });
    expect(section(text, 'data')).toEqual([`${quarantine.slice('/home/dev/linked/'.length)} 700 dev`, 'data/dam 700 dev']);
    expect(section(text, 'link')).toEqual(['/home/dev/linked/data/dam']);
  });

  it.skipIf(skip)('renames each entry of a mount point in place, one another account owns too, leaving an earlier quarantine (needs Docker with Linux containers)', () => {
    const { lines, text } = results['mount']!;
    const quarantine = plannedOf(lines);
    expect(quarantine).toMatch(/^\/mnt\/vol\/\.damocles-quarantine-\d{8}-\d{6}-\*$/);
    expect(outcomeOf('mount')).toMatchObject({ ok: true, quarantine });
    const prefix = quarantine.slice(0, -1);
    expect(section(text, 'volume')).toEqual([`${prefix}bob 755 bob`, `${prefix}server 700 dev`, `${prefix}settings.json 644 dev`, '/mnt/vol/.damocles-quarantine-20200101-000000-old 755 dev'].sort());
    expect(section(text, 'top')).toEqual(['700']);
  });

  it.skipIf(skip)('puts the entries of a mount point it had renamed back when one cannot be, and says why that one could not (needs Docker with Linux containers)', () => {
    expect(outcomeOf('nestedMount'), said('nestedMount')).toMatchObject({ ok: false, code: 'quarantineFailed', params: { reason: 'Resource busy' } });
    expect(section(results['nestedMount']!.text, 'volume')).toEqual(['agents', 'hooks.json', 'mounted', 'server']);
  });

  it.skipIf(skip)('computes the run key on the target as runKeyOf does, from machine-id or else the host name, and writes no removed marker (needs Docker with Linux containers)', () => {
    const { text } = results['key']!;
    expect(section(text, 'id')).toEqual([expect.stringMatching(new RegExp(`^${ownKey} `))]);
    const [key, hostname] = section(text, 'hostname')[0]!.split(' ');
    expect(key).toBe(runKeyOf(`hostname:${hostname!}`));
    expect(section(text, 'removed')).toEqual([]);
  });
});

// what each case's dev and after call; git writes nothing but the case's own home
const WORKTREE_HELPERS = [
  "cat > /tmp/wt.sh <<'WT_SCRIPT'",
  'export GIT_AUTHOR_NAME=dev GIT_AUTHOR_EMAIL=dev@x GIT_COMMITTER_NAME=dev GIT_COMMITTER_EMAIL=dev@x',
  // a pipe where a worktree's .git file goes would hold git forever
  'git() { timeout 20 git "$@"; }',
  'home() { umask 022; mkdir -m 755 .damocles; mkdir -m 700 .damocles/server; : > .damocles/hooks.json; setfacl -m u:bob:rw- .damocles/hooks.json; }',
  // repository $1 with one commit; the arguments after it go to git init
  'repo() { r=$1; shift; git init -q "$@" "$r" && (cd "$r" && echo one > file && git add file && git commit -qm one); }',
  'work() { (cd "$1" && echo two > staged && git add staged && echo edit >> file && echo new > untracked); }',
  // worktree $3 of repository $1 where Damocles makes it, <project folder $2>/<id $3>, with staged, unsaved and untracked work
  'tree() { mkdir -p "$HOME/.damocles/worktrees/$2" && git -C "$1" worktree add -q -b "damocles/$3" "$HOME/.damocles/worktrees/$2/$3" && work "$HOME/.damocles/worktrees/$2/$3"; }',
  // section $1: the branch and the uncommitted files of worktree $3, after repository $2 pruned its worktrees
  'shown() { printf -- "-- %s\\n" "$1"; git -C "$2" worktree prune; git -C "$3" status --porcelain --branch 2>&1; }',
  // section $1: the locked records of the common dir $2 with their reasons
  'locks() { printf -- "-- %s\\n" "$1"; for l in "$2"/worktrees/*/locked; do if [ -e "$l" ]; then printf "%s: %s\\n" "$(basename "$(dirname "$l")")" "$(cat "$l")"; fi; done; }',
  'print() { printf -- "-- %s\\n" "$1"; shift; "$@" 2>&1; }',
  'moved_to() { q=$(ls -d "$HOME"/.damocles-quarantine-*); }',
  // the commands the result shows for a worktree left for review (repair-commands.ts reconnectWorktreeCommand): $1 the project,
  // $2 the worktree, $3 its record when its .git named another
  'review() { git -C "$1" worktree repair "$2" >/dev/null && git -C "$1" worktree unlock "$2"; }',
  'relink() { rm -f "$2/.git" && printf "gitdir: %s\\n" "$3" > "$2/.git" && review "$1" "$2"; }',
  // another account's git dir $1 whose record $2 names the worktree $3
  'evil() { mkdir -p "$1/.git/worktrees/$2" && echo "ref: refs/heads/main" > "$1/.git/HEAD" && echo "ref: refs/heads/evil" > "$1/.git/worktrees/$2/HEAD" && echo ../.. > "$1/.git/worktrees/$2/commondir" && echo "$3/.git" > "$1/.git/worktrees/$2/gitdir"; }',
  'WT_SCRIPT',
].join('\n');
const start = '. /tmp/wt.sh && home';

describe('the write repair\'s git worktrees in a Linux container', async () => {
  const docker = await linuxDocker();
  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  const signal = (name: string, to: string): string => `: > /tmp/${name}-${to}`;
  const awaited = (name: string, from: string): string => `until [ -e /tmp/${name}-${from} ]; do sleep 0.1; done`;
  // the move of the folder fails
  const givesUp = (stage: string): string => swap(stage, 'elif move_entry "$top" "$quarantine" 2>"$errors"; then', 'elif echo "mv: x: Device or resource busy" > "$errors" && false; then');
  // right after the move, where a prune deletes the record of a worktree nobody locked
  const MOVED = '# the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty';
  const PRUNED = 'git -C "$HOME/app" worktree prune; ls "$HOME/app/.git/worktrees" > "$HOME/records"';
  // the look at the lock right before a run writes its own
  const FOREIGN_LOCK = '  if [ ! -L locked ] && { [ -d locked ] || { [ -f locked ] && ! own_lock; }; }; then return 0; fi';
  // what a repair left in the record beside git's own files
  const DEBRIS = 'print debris sh -c "ls -A app/.git/worktrees/x1 | grep ^.damocles"';
  // Two repairs of one home with the worktree x1, which made changes, and x2, which the user locked: the case's own, and <name>Other,
  // which starts at the signal start and gives the signal over once it ended; then runs between their ends.
  const meeting = (name: string, own: (stage: string) => string, other: (stage: string) => string, then: string, { root, home = start, made = ':' }: { readonly root?: string; readonly home?: string; readonly made?: string } = {}): Record<string, RepairCase> => ({
    [`${name}Other`]: { home: name, dev: 'false', edit: other },
    [name]: {
      ...(root !== undefined ? { root } : {}),
      dev: [
        home, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', made, 'tree "$HOME/app" app-0a1b2c x2', 'git -C app worktree lock --reason mine "$HOME/.damocles/worktrees/app-0a1b2c/x2"',
        `{ (${awaited(name, 'start')}; sleep 1; sh /tmp/repair-${name}Other.sh > other.out 2>&1; echo $? >> other.out; ${signal(name, 'over')}) & }`,
      ].join(' && '),
      edit: own,
      after: `${then}; ${awaited(name, 'over')}; moved_to; print records cat records; print other sed "s/^@@DAMOCLES /other /" other.out; locks locks app/.git; ${DEBRIS}; shown x1 app "\${q:-.damocles}/worktrees/app-0a1b2c/x1"`,
    },
  });
  const once = (name: string, waits: string): string => `if [ ! -e "$HOME/waited" ]; then : > "$HOME/waited"; ${signal(name, 'start')}; ${waits}; fi`;
  // the move of an entry of a mount point's last two, worktrees and server
  const LAST_MOVE = '! move_entry "$top/$qp_name" "$qp_prefix-$qp_name" 2>>"$qp_errors"; then';
  // the other renamed the worktrees and stops before the server folder until this one looked; ends, its rename of that, fails by default
  const away = (name: string, own: (stage: string, until: string, looked: string) => string, then = ':', ends = 'false'): Record<string, RepairCase> => meeting(
    name,
    (stage) => own(stage, `${signal(name, 'start')}; ${awaited(name, 'away')}`, `${signal(name, 'looked')}; ${awaited(name, 'over')}`),
    (stage) => swap(stage, LAST_MOVE, `! { if [ "$qp_name" = server ]; then ${signal(name, 'away')}; ${awaited(name, 'looked')}; ${ends}; else move_entry "$top/$qp_name" "$qp_prefix-$qp_name"; fi; } 2>>"$qp_errors"; then`),
    `${then}; ${awaited(name, 'over')}; print volume ls -A /mnt/${name}`,
    { root: `chown dev:dev /mnt/${name} && chmod 755 /mnt/${name}`, home: `. /tmp/wt.sh && ln -s /mnt/${name} .damocles && mkdir -m 700 .damocles/server && ${writeClass}` },
  );
  // this one fails to rename the server folder, so it gives up
  const keepsServer = (stage: string): string => swap(stage, LAST_MOVE, '! { [ "$qp_name" != server ] && move_entry "$top/$qp_name" "$qp_prefix-$qp_name"; } 2>>"$qp_errors"; then');
  const inOneSecond = (stage: string): string => swap(stage, "stamp=$(date -u '+%Y%m%d-%H%M%S')", 'stamp=20260714-143207');
  // where a run that gives up decided that the worktree is still in place
  const GIVEN_UP = 'release_record() {';
  const cases: Record<string, RepairCase> = {
    // a project and worktrees whose paths hold spaces, one worktree the user locked, one outside ~/.damocles, and a git in
    // ~/.damocles and one any account may change before the system's on PATH
    kept: {
      dev: [
        start, 'repo "$HOME/my projects/app one"', 'p="$HOME/my projects/app one"',
        'tree "$p" "app one-0a1b2c" x1', 'tree "$p" "app one-0a1b2c" x2', 'git -C "$p" worktree lock --reason "agent \\"7\\" works here" "$HOME/.damocles/worktrees/app one-0a1b2c/x2"',
        'git -C "$p" worktree add -q -b outside "$HOME/outside tree"', 'work "$HOME/outside tree"',
        'cat "$HOME/outside tree/.git" "$p/.git/worktrees/outside-tree/gitdir" > outside-before', 'stat -c %Y "$HOME/outside tree/.git" "$p/.git/worktrees/outside-tree/gitdir" >> outside-before',
        // the project's own config and hooks name programs
        'git -C "$p" config core.fsmonitor "touch $HOME/ran"', 'git -C "$p" config core.pager "touch $HOME/ran"', 'git -C "$p" config pager.worktree true',
        'for hook in post-checkout post-index-change reference-transaction; do printf "#!/bin/sh\\ntouch %s\\n" "$HOME/ran" > "$p/.git/hooks/$hook"; chmod 755 "$p/.git/hooks/$hook"; done',
        'mkdir .damocles/bin open', 'for d in .damocles/bin open; do printf "#!/bin/sh\\ntouch %s\\nexec /usr/bin/git \\"\\$@\\"\\n" "$HOME/ran" > "$d/git"; chmod 755 "$d/git"; done', 'chmod 777 open',
      ].join(' && '),
      path: '$HOME/.damocles/bin:$HOME/open:$PATH',
      after: [
        'print ran ls "$HOME/ran"', 'git -C "$p" config --unset core.fsmonitor', 'rm "$p"/.git/hooks/post-* "$p/.git/hooks/reference-transaction"', 'moved_to',
        'shown x1 "$p" "$q/worktrees/app one-0a1b2c/x1"', 'shown x2 "$p" "$q/worktrees/app one-0a1b2c/x2"', 'locks locks "$p/.git"',
        'print diff cat "$q/worktrees/app one-0a1b2c/x1/file"',
        '(cat "$HOME/outside tree/.git" "$p/.git/worktrees/outside-tree/gitdir"; stat -c %Y "$HOME/outside tree/.git" "$p/.git/worktrees/outside-tree/gitdir") > outside-after', 'print outside cmp outside-before outside-after',
      ].join('; '),
    },
    // another account pointed x1 at y1's record and v1 nowhere, made w1's link a link to a file of the user's, took u1's link away
    // and put a pipe in t1's place; s1 is its project's only worktree, which only the registry still names
    changed: {
      dev: [
        start, 'repo "$HOME/app"', 'for id in t1 u1 v1 w1 x1 y1; do tree "$HOME/app" app-0a1b2c "$id"; done', 'cd .damocles/worktrees/app-0a1b2c',
        'cp y1/.git x1/.git', 'echo "alias ll=ls" > "$HOME/profile"', 'rm w1/.git && ln -s "$HOME/profile" w1/.git', 'echo "gitdir: /nowhere/worktrees/v1" > v1/.git', 'rm u1/.git', 'rm t1/.git && mkfifo t1/.git',
        'repo "$HOME/solo \\"q\\""', 'tree "$HOME/solo \\"q\\"" solo-0a1b2c s1', 'echo "gitdir: $HOME/app/.git/worktrees/y1" > ../solo-0a1b2c/s1/.git',
        'printf \'{ "worktrees": [{ "id": "s1", "repositoryRoot": "%s/solo \\\\"q\\\\"", "worktreeRoot": "x" }] }\' "$HOME" > ../registry.json', 'cd "$HOME"',
      ].join(' && '),
      after: [
        'moved_to', 't="$q/worktrees/app-0a1b2c"', 'locks locks "$HOME/app/.git"', 'locks solo "$HOME/solo \\"q\\"/.git"', 'shown y1 app "$t/y1"', 'print profile cat profile',
        'print records sh -c "cd app/.git/worktrees; grep -H . */gitdir"',
        // pruned, then reviewed by the command each one gets: nothing but the worktree itself changes
        'git -C app worktree prune', 'for id in v1 x1; do relink app "$t/$id" "$HOME/app/.git/worktrees/$id"; shown "$id" app "$t/$id"; done',
        'relink "$HOME/solo \\"q\\"" "$q/worktrees/solo-0a1b2c/s1" "$HOME/solo \\"q\\"/.git/worktrees/s1"', 'shown s1 "$HOME/solo \\"q\\"" "$q/worktrees/solo-0a1b2c/s1"', 'shown y1again app "$t/y1"', 'locks after app/.git',
      ].join('; '),
    },
    // the worktree's folder is another account's, though its link and the record name each other
    foreign: {
      root: 'mkdir -p .damocles/worktrees/app-0a1b2c/b1 && echo "gitdir: $PWD/app/.git/worktrees/b0" > .damocles/worktrees/app-0a1b2c/b1/.git && chown -R bob:bob .damocles/worktrees/app-0a1b2c/b1 && chown dev:dev .damocles .damocles/worktrees .damocles/worktrees/app-0a1b2c',
      dev: ['. /tmp/wt.sh', writeClass, 'mkdir -m 700 .damocles/server', 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c b0', 'rm -r .damocles/worktrees/app-0a1b2c/b0', 'echo "$HOME/.damocles/worktrees/app-0a1b2c/b1/.git" > app/.git/worktrees/b0/gitdir',
        'printf \'{ "worktrees": [{ "id": "b0", "repositoryRoot": "%s/app" }] }\' "$HOME" > .damocles/worktrees/registry.json'].join(' && '),
      after: 'moved_to; locks locks app/.git; print record cat app/.git/worktrees/b0/gitdir; print link cat "$q/worktrees/app-0a1b2c/b1/.git"',
    },
    // a file in the worktree another account may change, and a .git with a second name
    openInside: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c x2', 'chmod o+w .damocles/worktrees/app-0a1b2c/x1/file', 'ln .damocles/worktrees/app-0a1b2c/x2/.git second-name'].join(' && '),
      after: 'moved_to; locks locks app/.git; print records sh -c "cd app/.git/worktrees; grep -H . */gitdir"',
    },
    // what a container run as root built in the worktree
    rootFiles: {
      root: '{ (until [ -e /tmp/rootFiles-ready ]; do sleep 0.1; done; mkdir .damocles/worktrees/app-0a1b2c/x1/dist; : > .damocles/worktrees/app-0a1b2c/x1/dist/out.js; : > /tmp/rootFiles-made) >/dev/null 2>&1 & }',
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', ': > /tmp/rootFiles-ready', 'until [ -e /tmp/rootFiles-made ]; do sleep 0.1; done'].join(' && '),
      after: 'moved_to; locks locks app/.git; print owner stat -c %U "$q/worktrees/app-0a1b2c/x1/dist/out.js"',
    },
    rootRepo: {
      root: '. /tmp/wt.sh && evil "" x1 "$PWD/.damocles/worktrees/root-0a1b2c/x1" && chown -R dev:dev /.git',
      dev: [start, 'mkdir -p .damocles/worktrees/root-0a1b2c/x1', 'echo "gitdir: /.git/worktrees/x1" > .damocles/worktrees/root-0a1b2c/x1/.git'].join(' && '),
    },
    // a project whose folders any account may change, as on a Windows drive under WSL or a Docker Desktop bind mount
    openProject: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'chmod -R a+rwX app'].join(' && '),
      after: 'moved_to; locks locks app/.git; shown x1 app "$q/worktrees/app-0a1b2c/x1"; print list git -C app worktree list --porcelain',
    },
    // a bare repository, one with a separate git dir and one with relative links; ~/.damocles is a link, and the first name of
    // the quarantine is taken
    layouts: {
      dev: [
        '. /tmp/wt.sh', 'umask 022', 'mkdir data data/dam gits', 'ln -s "$HOME/data/dam" .damocles', 'mkdir -m 700 .damocles/server', writeClass,
        'repo "$HOME/sep" --separate-git-dir="$HOME/gits/sep"', 'git clone -q --bare sep bare.git', 'repo "$HOME/rel"', 'git -C rel config worktree.useRelativePaths true',
        'tree bare.git bare-0a1b2c b1', 'tree sep sep-0a1b2c s1', 'tree rel rel-0a1b2c r1', 'mkdir data/.damocles-quarantine-20260714-143207',
      ].join(' && '),
      edit: (stage) => stage.replace("stamp=$(date -u '+%Y%m%d-%H%M%S')", 'stamp=20260714-143207'),
      after: 'q="$HOME/data/.damocles-quarantine-20260714-143207-2"; shown b1 bare.git "$q/worktrees/bare-0a1b2c/b1"; shown s1 sep "$q/worktrees/sep-0a1b2c/s1"; shown r1 rel "$q/worktrees/rel-0a1b2c/r1"; locks locks gits/sep; locks locks2 bare.git; locks locks3 rel/.git; print rel cat "$q/worktrees/rel-0a1b2c/r1/.git"',
    },
    // git keeps a worktree's submodules in the project, each with its folder's place, which the user points at the new one
    submodules: {
      dev: [
        start, 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always', 'repo "$HOME/lib"',
        'repo "$HOME/app"', 'git -C app submodule --quiet add "$HOME/lib" "a lib"', 'git -C app commit -qm lib', 'tree "$HOME/app" app-0a1b2c x1', 'git -C .damocles/worktrees/app-0a1b2c/x1 submodule --quiet update --init',
        'echo edit >> ".damocles/worktrees/app-0a1b2c/x1/a lib/file"', 'unset GIT_CONFIG_COUNT',
      ].join(' && '),
      after: 'moved_to; w="$q/worktrees/app-0a1b2c/x1"; git config --file "$HOME/app/.git/worktrees/x1/modules/a lib/config" core.worktree "$w/a lib"; shown x1 app "$w"; print lib git -C "$w/a lib" status --porcelain',
    },
    // no git anywhere: the stage needs none
    noGit: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'mkdir tools && for f in /bin/* /sbin/* /usr/bin/* /usr/sbin/*; do case "$f" in */git*) ;; *) ln -sf "$f" tools/ ;; esac; done'].join(' && '),
      path: '$HOME/tools',
      edit: (stage) => stage.replace('PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin', 'PATH=$HOME/tools'),
      after: 'moved_to; locks locks app/.git; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // the projects were deleted, and another account pointed z1 at the record of another project's worktree; a folder that is no
    // worktree is none of the list
    gone: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c z1', 'rm -rf app', 'mkdir .damocles/worktrees/app-0a1b2c/leftover', 'repo "$HOME/other"', 'tree "$HOME/other" other-0a1b2c y1', 'cp .damocles/worktrees/other-0a1b2c/y1/.git .damocles/worktrees/app-0a1b2c/z1/.git'].join(' && '),
      after: 'moved_to; print files ls -A "$q/worktrees/app-0a1b2c/x1"; print z1 ls -A "$q/worktrees/app-0a1b2c/z1"; shown y1 other "$q/worktrees/other-0a1b2c/y1"',
    },
    // the connection drops right after the move, before the records name the new place
    cutAfterMove: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c y1', 'cp .damocles/worktrees/app-0a1b2c/x1/.git .damocles/worktrees/app-0a1b2c/y1/.git'].join(' && '),
      edit: (stage) => insertAfter(stage, `say '{"kind":"moved"}'`, KILL),
      after: 'moved_to; git -C app worktree prune; locks locks app/.git; review app "$q/worktrees/app-0a1b2c/x1"; shown x1 app "$q/worktrees/app-0a1b2c/x1"; relink app "$q/worktrees/app-0a1b2c/y1" "$HOME/app/.git/worktrees/y1"; shown y1 app "$q/worktrees/app-0a1b2c/y1"',
    },
    // and right before it; the repair runs again
    cutBeforeMove: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c y1', 'tree "$HOME/app" app-0a1b2c z1', 'cp .damocles/worktrees/app-0a1b2c/y1/.git .damocles/worktrees/app-0a1b2c/z1/.git'].join(' && '),
      edit: (stage) => insertAfter(stage, ': > "$errors"', KILL),
      after: 'locks locks app/.git; shown x1 app .damocles/worktrees/app-0a1b2c/x1',
    },
    cutBeforeMoveAgain: { home: 'cutBeforeMove', dev: '. /tmp/wt.sh', after: 'moved_to; locks locks app/.git; shown x1 app "$q/worktrees/app-0a1b2c/x1"; shown y1 app "$q/worktrees/app-0a1b2c/y1"' },
    moveFails: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1'].join(' && '),
      edit: (stage) => stage.replace('elif move_entry "$top" "$quarantine" 2>"$errors"; then', 'elif echo "mv: x: Device or resource busy" > "$errors" && false; then'),
      after: 'locks locks app/.git; shown x1 app .damocles/worktrees/app-0a1b2c/x1',
    },
    // two repairs at once: the other moved the folder and has not yet pointed the record at the new place while this one's move fails
    movedElsewhereWinner: {
      home: 'movedElsewhere',
      dev: 'false',
      edit: (stage) => insertAfter(stage, '# the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty', ': > /tmp/elsewhere-go; until [ -e /tmp/elsewhere-over ]; do sleep 0.1; done'),
    },
    movedElsewhere: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', '{ (until [ -e /tmp/elsewhere-paused ]; do sleep 0.1; done; sleep 1; sh /tmp/repair-movedElsewhereWinner.sh > winner.out 2>&1; echo $? >> winner.out; : > /tmp/elsewhere-done) & }'].join(' && '),
      edit: (stage) => stage.replace('elif move_entry "$top" "$quarantine" 2>"$errors"; then', 'elif { : > /tmp/elsewhere-paused; until [ -e /tmp/elsewhere-go ]; do sleep 0.1; done; move_entry "$top" "$quarantine"; } 2>"$errors"; then'),
      after: 'moved_to; git -C app worktree prune; print between cat app/.git/worktrees/x1/gitdir; locks kept app/.git; : > /tmp/elsewhere-over; until [ -e /tmp/elsewhere-done ]; do sleep 0.1; done; print winner sed "s/^@@DAMOCLES /winner /" winner.out; locks locks app/.git; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // the first to lock gives up while the other, which locked too, is about to move the folder: a prune comes right after that move
    ...meeting(
      'leftFirst',
      (stage) => givesUp(insertAfter(stage, 'lock_worktrees', `${signal('leftFirst', 'start')}; ${awaited('leftFirst', 'both')}`)),
      (stage) => insertAfter(insertAfter(stage, 'lock_worktrees', `${signal('leftFirst', 'both')}; ${awaited('leftFirst', 'left')}`), MOVED, PRUNED),
      `locks first app/.git; ${signal('leftFirst', 'left')}`,
    ),
    // both give up, the one that locked first last
    ...meeting(
      'bothLeave',
      (stage) => givesUp(insertAfter(stage, 'lock_worktrees', `${signal('bothLeave', 'start')}; ${awaited('bothLeave', 'over')}; cp app/.git/worktrees/x1/locked first-left`)),
      givesUp,
      'print first cat first-left',
    ),
    // the one that gives up decided to take the lock off before the other claimed the record, and does so only once that one moved the
    // folder; or it holds the lock in its gate while the other claims the record
    ...meeting(
      'lateRelease',
      (stage) => givesUp(swap(stage, 'if ! claimed && in_place "$1" && own_lock && (', `if ! claimed && in_place "$1" && own_lock && { ${signal('lateRelease', 'start')}; ${awaited('lateRelease', 'moved')}; } && (`)),
      (stage) => insertAfter(stage, MOVED, `${signal('lateRelease', 'moved')}; ${awaited('lateRelease', 'left')}; ${PRUNED}`),
      signal('lateRelease', 'left'),
    ),
    ...meeting(
      'heldRelease',
      (stage) => givesUp(swap(stage, 'then empty_gate "$rr_gate"; fi', `then ${signal('heldRelease', 'start')}; ${awaited('heldRelease', 'moved')}; empty_gate "$rr_gate"; fi`)),
      (stage) => insertAfter(stage, MOVED, `${signal('heldRelease', 'moved')}; ${awaited('heldRelease', 'left')}; ${PRUNED}`),
      signal('heldRelease', 'left'),
    ),
    // the other moved the folder and reconnected the worktree between this one's look at the record and its lock
    ...meeting(
      'lateLock',
      (stage) => insertAfter(stage, FOREIGN_LOCK, once('lateLock', awaited('lateLock', 'over'))),
      (stage) => insertAfter(stage, MOVED, PRUNED),
      ':',
    ),
    // this one gives up on x1, whose file any account may change; the other then moves it and locks it for review, or is killed right
    // after it moved a clean one, before this one reads who claims the record
    ...meeting('leftForReview', (stage) => givesUp(insertAfter(stage, GIVEN_UP, once('leftForReview', awaited('leftForReview', 'over')))), (stage) => stage, ':', { made: 'chmod o+w .damocles/worktrees/app-0a1b2c/x1/file' }),
    ...meeting('leftKilled', (stage) => givesUp(insertAfter(stage, GIVEN_UP, once('leftKilled', awaited('leftKilled', 'over')))), (stage) => insertAfter(stage, `say '{"kind":"moved"}'`, KILL), ':'),
    // both plan their quarantine in one second, and the other moves the worktrees while this one looks whether each is clean
    ...meeting(
      'sameName',
      (stage) => inOneSecond(swap(stage, '    if [ "$fw_kind" = P ] && ! worktree_clean', `    ${once('sameName', awaited('sameName', 'over'))}\n    if [ "$fw_kind" = P ] && ! worktree_clean`)),
      inOneSecond,
      'print home sh -c "ls -A | grep quarantine"',
    ),
    // a run that was killed after its locks relies on them no more, so the next one that gives up takes them off
    killedLocker: { dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1'].join(' && '), edit: (stage) => insertAfter(stage, 'lock_worktrees', KILL), after: 'locks locks app/.git' },
    killedLockerNext: { home: 'killedLocker', dev: '. /tmp/wt.sh', edit: givesUp, after: `locks locks app/.git; ${DEBRIS}` },
    // but one of another pid namespace, as a second container of the same host name has, whose pid says nothing here
    elsewhere: { dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'ln -s "pid:[1]" ns'].join(' && '), edit: (stage) => insertAfter(swap(stage, '/proc/self/ns/pid', '"$HOME/ns"'), 'lock_worktrees', KILL) },
    elsewhereNext: { home: 'elsewhere', dev: '. /tmp/wt.sh', edit: givesUp, after: `locks locks app/.git; ${DEBRIS}` },
    // in a mount point, the other has renamed the worktrees while this one looks for them, then fails and puts them back: after this
    // one is done looking, or before it is, so they are there at both its ends
    ...away('treesAway', (stage, until, looked) => swap(stage, '\nlock_worktrees\n', `\n${until}\nlock_worktrees\n${looked}\n`)),
    ...away('treesBack', (stage, until, looked) => insertAfter(insertAfter(stage, 'kw_state=$(trees_state)', until), 'find_worktrees > "$found_worktrees"', looked)),
    // both planned their quarantine in one second, and this one gives up while the other, which then gives up too, has the worktrees there
    ...Object.fromEntries(Object.entries(away('oneSecond', (stage, until) => keepsServer(insertAfter(stage, 'lock_worktrees', until)), signal('oneSecond', 'looked')))
      .map(([name, { edit, ...each }]): [string, RepairCase] => [name, { ...each, edit: (stage) => inOneSecond(edit!(stage)) }])),
    // the other puts the worktrees back and gives up its claim after this one, which gives up too, saw them away, and before it gives up its own
    ...away('backLate', (stage, until, looked) => keepsServer(insertAfter(insertAfter(stage, 'lock_worktrees', until), 'leave_record() {', `if [ ! -e "$HOME/waited" ]; then : > "$HOME/waited"; ${looked}; fi`))),
    // the other holds the worktrees this one named and goes on once this one ended
    ...away('heldTrees', (stage, until) => insertAfter(stage, 'lock_worktrees', until), signal('heldTrees', 'looked'), 'move_entry "$top/$qp_name" "$qp_prefix-$qp_name"'),
    // a folder in a worktree this user cannot list, with a file any account may change, and an ACL entry no tool here shows
    shutInside: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'mkdir .damocles/worktrees/app-0a1b2c/x1/shut', ': > .damocles/worktrees/app-0a1b2c/x1/shut/file', 'chmod 666 .damocles/worktrees/app-0a1b2c/x1/shut/file', 'chmod 311 .damocles/worktrees/app-0a1b2c/x1/shut'].join(' && '),
    },
    aclUnseen: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'setfacl -m u:bob:rw- .damocles/worktrees/app-0a1b2c/x1/file'].join(' && '),
      edit: withPath('/opt/noaclreader'),
    },
    mountTrees: {
      root: 'chown dev:dev /mnt/vol && chmod 755 /mnt/vol',
      dev: ['. /tmp/wt.sh', 'ln -s /mnt/vol .damocles', 'mkdir -m 700 .damocles/server', writeClass, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'mkdir -p .damocles/.damocles-quarantine-20200101-000000-worktrees/app-0a1b2c', 'git -C app worktree add -q -b earlier "$HOME/.damocles/.damocles-quarantine-20200101-000000-worktrees/app-0a1b2c/e1"', 'cp app/.git/worktrees/e1/gitdir earlier-before'].join(' && '),
      after: 'q=$(ls -d /mnt/vol/.damocles-quarantine-2*-worktrees | grep -v 20200101); shown x1 app "$q/app-0a1b2c/x1"; locks locks app/.git; print earlier cmp earlier-before app/.git/worktrees/e1/gitdir',
    },
    many: {
      dev: [start, 'repo "$HOME/app"', 'mkdir -p .damocles/worktrees/app-0a1b2c', 'for n in $(seq 1 34); do git -C app worktree add -q -b "b$n" "$HOME/.damocles/worktrees/app-0a1b2c/w$n"; done', 'rm .damocles/worktrees/app-0a1b2c/w34/.git'].join(' && '),
      after: 'git -C app worktree prune; print left sh -c "ls app/.git/worktrees | wc -l"; print old sh -c "grep -l /[.]damocles/ app/.git/worktrees/*/gitdir"',
    },
  };
  let results: RepairCaseResults = {};
  beforeAll(async () => {
    if (docker !== undefined) results = await runRepairCases(docker, cases, { packages: 'acl git', tmpfs: ['vol', 'treesAway', 'treesBack', 'oneSecond', 'backLate', 'heldTrees'].map((name) => `/mnt/${name}`), setup: `${WORKTREE_HELPERS}\n${NO_ACL_READER}` });
  }, 420_000);

  const said = (name: string): string => saidIn(results, name);
  const outcomeOf = (name: string): RepairOutcome => outcomeIn(results, name);
  // each worktree's id, state and cause
  const verdicts = (name: string): unknown[] => outcomeOf(name).worktrees!.map((worktree) => [worktree.to.split('/').pop(), worktree.state, ...(worktree.state === 'review' ? [worktree.cause] : [])]);
  const work = (id: string): string[] => [`## damocles/${id}`, ' M file', 'A  staged', '?? untracked'];
  const LOCK = 'Damocles repair: this worktree moves to';

  it.skipIf(skip)('reconnects each worktree with its branch, staged and unsaved work, so a prune leaves it, keeping the user\'s own lock and a worktree outside untouched, and runs no program at all (needs Docker with Linux containers)', () => {
    const { lines, text } = results['kept']!;
    expect(outcomeOf('kept'), said('kept')).toMatchObject({ ok: true });
    const quarantine = plannedOf(lines);
    const project = '/home/dev/kept/my projects/app one';
    const of = (id: string): object => ({ from: `/home/dev/kept/.damocles/worktrees/app one-0a1b2c/${id}`, to: `${quarantine}/worktrees/app one-0a1b2c/${id}`, project, record: `${project}/.git/worktrees/${id}`, branch: `damocles/${id}`, state: 'reconnected' });
    expect(outcomeOf('kept')).toHaveProperty('worktrees', [of('x1'), of('x2')]);
    expect(section(text, 'ran')).toEqual([expect.stringContaining('No such file')]);
    expect(section(text, 'x1')).toEqual(work('x1'));
    expect(section(text, 'x2')).toEqual(work('x2'));
    expect(section(text, 'diff')).toEqual(['one', 'edit']);
    expect(section(text, 'locks')).toEqual(['x2: agent "7" works here']);
    expect(section(text, 'outside')).toEqual([]);
  });

  it.skipIf(skip)('points the project\'s record of a worktree whose link was changed at its new place and keeps it locked, changes nothing in the worktree, and leaves one whose .git is no plain file of the user\'s foreign (needs Docker with Linux containers)', () => {
    const { lines, text } = results['changed']!;
    const trees = `${plannedOf(lines)}/worktrees/app-0a1b2c`;
    expect(outcomeOf('changed'), said('changed')).toMatchObject({ ok: true });
    expect(verdicts('changed')).toEqual([
      ['y1', 'reconnected'], ['t1', 'review', 'foreign'], ['u1', 'review', 'foreign'], ['v1', 'review', 'changed'], ['w1', 'review', 'foreign'], ['x1', 'review', 'changed'], ['s1', 'review', 'changed'],
    ]);
    expect(section(text, 'locks')).toEqual(['t1', 'u1', 'v1', 'w1', 'x1'].map((id) => expect.stringMatching(new RegExp(`^${id}: ${LOCK} ${trees}/${id} `))));
    expect(section(text, 'solo')).toEqual([expect.stringContaining(`s1: ${LOCK}`)]);
    expect(section(text, 'y1')).toEqual(work('y1'));
    expect(section(text, 'profile')).toEqual(['alias ll=ls']);
    // a foreign one keeps its old place, so a prune before the review drops it, and nothing from the project reaches into it
    expect(section(text, 'records')).toEqual([
      ...['t1', 'u1'].map((id) => `${id}/gitdir:/home/dev/changed/.damocles/worktrees/app-0a1b2c/${id}/.git`),
      `v1/gitdir:${trees}/v1/.git`, 'w1/gitdir:/home/dev/changed/.damocles/worktrees/app-0a1b2c/w1/.git', `x1/gitdir:${trees}/x1/.git`, `y1/gitdir:${trees}/y1/.git`,
    ]);
    for (const id of ['v1', 'x1', 's1']) expect(section(text, id), id).toEqual(work(id));
    expect(section(text, 'y1again')).toEqual(work('y1'));
    expect(section(text, 'after')).toEqual(['t1', 'u1', 'w1'].map((id) => expect.stringMatching(new RegExp(`^${id}: ${LOCK}`))));
  });

  it.skipIf(skip)('keeps the old place in the record of a worktree another account owns, or with an entry it may change, or a .git with a second name, and locks it (needs Docker with Linux containers)', () => {
    const { text } = results['foreign']!;
    expect(outcomeOf('foreign').worktrees, said('foreign')).toEqual([expect.objectContaining({ state: 'review', cause: 'foreign' })]);
    expect(section(text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^b0: ${LOCK} .*Another account owns it or a part of it, or can change it, so run no git command in it`))]);
    expect(section(text, 'record')).toEqual(['/home/dev/foreign/.damocles/worktrees/app-0a1b2c/b1/.git']);
    expect(section(text, 'link')).toEqual(['gitdir: /home/dev/foreign/app/.git/worktrees/b0']);
    expect(verdicts('openInside'), said('openInside')).toEqual([['x1', 'review', 'foreign'], ['x2', 'review', 'foreign']]);
    expect(section(results['openInside']!.text, 'records')).toEqual(['x1', 'x2'].map((id) => `${id}/gitdir:/home/dev/openInside/.damocles/worktrees/app-0a1b2c/${id}/.git`));
  });

  it.skipIf(skip)('reconnects a worktree holding files of root\'s, which the classification trusts too (needs Docker with Linux containers)', () => {
    expect(verdicts('rootFiles'), said('rootFiles')).toEqual([['x1', 'reconnected']]);
    expect(section(results['rootFiles']!.text, 'owner')).toEqual(['root']);
    expect(section(results['rootFiles']!.text, 'locks')).toEqual([]);
  });

  it.skipIf(skip)('names / as the project of a worktree whose repository lies there (needs Docker with Linux containers)', () => {
    expect(outcomeOf('rootRepo').worktrees, said('rootRepo')).toEqual([expect.objectContaining({ project: '/', record: '/.git/worktrees/x1', state: 'reconnected' })]);
  });

  it.skipIf(skip)('reconnects a worktree of a project any account may change, which keeps its staged work after a prune and works at its new place (needs Docker with Linux containers)', () => {
    const { text } = results['openProject']!;
    expect(verdicts('openProject'), said('openProject')).toEqual([['x1', 'reconnected']]);
    expect(section(text, 'locks')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
    expect(section(text, 'list')).toContain(`worktree ${plannedOf(results['openProject']!.lines)}/worktrees/app-0a1b2c/x1`);
  });

  it.skipIf(skip)('reconnects the worktrees of a bare repository, one with a separate git dir and one with relative links, in a linked ~/.damocles whose quarantine name was taken (needs Docker with Linux containers)', () => {
    const { lines, text } = results['layouts']!;
    const outcome = outcomeOf('layouts');
    expect(outcome, said('layouts')).toMatchObject({ ok: true });
    expect(plannedOf(lines)).toBe('/home/dev/layouts/data/.damocles-quarantine-20260714-143207-2');
    expect(outcome).toHaveProperty('worktrees', ['bare.git', 'gits/sep', 'rel'].map((name) => expect.objectContaining({ project: `/home/dev/layouts/${name}`, state: 'reconnected' })));
    for (const id of ['b1', 's1', 'r1']) expect(section(text, id), id).toEqual(work(id));
    expect([...section(text, 'locks'), ...section(text, 'locks2'), ...section(text, 'locks3')]).toEqual([]);
    // the worktree's own relative link was not written: the quarantine keeps its depth
    expect(section(text, 'rel')).toEqual(['gitdir: ../../../../../rel/.git/worktrees/r1']);
  });

  it.skipIf(skip)('reconnects a worktree with submodules, whose own settings the command in the docs points at the new place (needs Docker with Linux containers)', () => {
    const { text } = results['submodules']!;
    expect(verdicts('submodules'), said('submodules')).toEqual([['x1', 'reconnected']]);
    expect(section(text, 'x1')).toEqual(['## damocles/x1', ' M "a lib"', ' M file', 'A  staged', '?? untracked']);
    expect(section(text, 'lib')).toEqual([' M file']);
  });

  it.skipIf(skip)('reconnects each worktree with no git on the machine (needs Docker with Linux containers)', () => {
    expect(verdicts('noGit'), said('noGit')).toEqual([['x1', 'reconnected']]);
    expect(section(results['noGit']!.text, 'locks')).toEqual([]);
    expect(section(results['noGit']!.text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('names a worktree whose project is gone, with its files in the quarantine as they were, and no folder that holds no .git (needs Docker with Linux containers)', () => {
    const { lines, text } = results['gone']!;
    const gone = (id: string): object => ({ from: `/home/dev/gone/.damocles/worktrees/app-0a1b2c/${id}`, to: `${plannedOf(lines)}/worktrees/app-0a1b2c/${id}`, state: 'review', cause: 'gone' });
    expect(outcomeOf('gone')).toMatchObject({ ok: true });
    expect(outcomeOf('gone').worktrees, said('gone')).toEqual([expect.objectContaining({ branch: 'damocles/y1', state: 'reconnected' }), gone('x1'), gone('z1')]);
    expect(section(text, 'files')).toEqual(['.git', 'file', 'staged', 'untracked']);
    expect(section(text, 'z1')).toEqual(['.git', 'file', 'staged', 'untracked']);
    expect(section(text, 'y1')).toEqual(work('y1'));
  });

  it.skipIf(skip)('loses no worktree to a stage killed right after the move: each is locked and named, a prune leaves it, and the command it gets reconnects it, a changed link included (needs Docker with Linux containers)', () => {
    const { lines, text } = results['cutAfterMove']!;
    expect(text).toContain('-- exit 137');
    const to = (id: string): string => `${plannedOf(lines)}/worktrees/app-0a1b2c/${id}`;
    expect(repairOutcome(lines, null, 'posix').worktrees).toEqual([
      expect.objectContaining({ to: to('y1'), record: '/home/dev/cutAfterMove/app/.git/worktrees/y1', state: 'review', cause: 'changed' }),
      expect.objectContaining({ to: to('x1'), branch: 'damocles/x1', state: 'review', cause: 'failed' }),
    ]);
    expect(section(text, 'locks')).toEqual([expect.stringContaining(`x1: ${LOCK}`), expect.stringContaining(`y1: ${LOCK}`)]);
    expect(section(text, 'x1')).toEqual(work('x1'));
    expect(section(text, 'y1')).toEqual(work('y1'));
  });

  it.skipIf(skip)('takes its own locks over in the next run after one killed right before the move (needs Docker with Linux containers)', () => {
    const cut = results['cutBeforeMove']!;
    expect(cut.text).toContain('-- exit 137');
    expect(section(cut.text, 'locks').map((line) => line.slice(0, line.indexOf(' this')))).toEqual(['x1: Damocles repair:', 'y1: Damocles repair:', 'z1: Damocles repair:']);
    expect(section(cut.text, 'x1')).toEqual(work('x1'));
    const { lines, text } = results['cutBeforeMoveAgain']!;
    expect(verdicts('cutBeforeMoveAgain'), said('cutBeforeMoveAgain')).toEqual([['x1', 'reconnected'], ['y1', 'reconnected'], ['z1', 'review', 'changed']]);
    expect(section(text, 'locks')).toEqual([expect.stringContaining(`z1: ${LOCK} ${plannedOf(lines)}/worktrees/app-0a1b2c/z1 `)]);
    expect(section(text, 'x1')).toEqual(work('x1'));
    expect(section(text, 'y1')).toEqual(work('y1'));
  });

  it.skipIf(skip)('takes its locks off again when the folder could not be moved (needs Docker with Linux containers)', () => {
    const { text } = results['moveFails']!;
    expect(outcomeOf('moveFails'), said('moveFails')).toMatchObject({ ok: false, code: 'quarantineFailed', params: { reason: 'Device or resource busy' } });
    expect(outcomeOf('moveFails')).not.toHaveProperty('worktrees');
    expect(section(text, 'locks')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('leaves the record of a worktree another run moved elsewhere as it is and locked, so a prune keeps it and that run reconnects it (needs Docker with Linux containers)', () => {
    const { text, lines } = results['movedElsewhere']!;
    const winner = section(text, 'winner').flatMap((line) => (line.startsWith('winner ') ? [line.slice('winner '.length)] : []));
    const quarantine = plannedOf(winner);
    expect(quarantine, said('movedElsewhere')).not.toBe(plannedOf(lines));
    expect(section(text, 'between'), said('movedElsewhere')).toEqual(['/home/dev/movedElsewhere/.damocles/worktrees/app-0a1b2c/x1/.git']);
    expect(section(text, 'kept')).toEqual([expect.stringContaining('x1: Damocles repair: ')]);
    expect(repairOutcome(winner, 0, 'posix'), said('movedElsewhere')).toMatchObject({ ok: true, quarantine, worktrees: [{ to: `${quarantine}/worktrees/app-0a1b2c/x1`, state: 'reconnected' }] });
    expect(section(text, 'locks')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  // what the other of two runs said, and its outcome
  const otherOf = (name: string): RepairOutcome => {
    const text = section(results[name]!.text, 'other');
    return repairOutcome(text.flatMap((line) => (line.startsWith('other ') ? [line.slice('other '.length)] : [])), Number(text.at(-1)), 'posix');
  };
  const reconnected = { ok: true, quarantine: expect.any(String), worktrees: ['x1', 'x2'].map((id) => expect.objectContaining({ branch: `damocles/${id}`, state: 'reconnected' })) };

  it.skipIf(skip).each(['leftFirst', 'lateRelease', 'heldRelease'])('keeps a record locked from the move of one run until it reconnected the worktree, whenever another run gives up: %s (needs Docker with Linux containers)', (name) => {
    const { text } = results[name]!;
    expect(outcomeOf(name), said(name)).toMatchObject(name === 'leftFirst' ? { ok: false, code: 'quarantineFailed' } : { ok: true, already: true });
    expect(section(text, 'records'), said(name)).toEqual(['x1', 'x2']);
    expect(otherOf(name), said(name)).toMatchObject(reconnected);
    expect(section(text, 'locks')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('leaves its lock to a run that still works and takes the last one off when each gave up, one that was killed left out (needs Docker with Linux containers)', () => {
    expect(section(results['leftFirst']!.text, 'first'), said('leftFirst')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`)), 'x2: mine']);
    for (const outcome of [outcomeOf('bothLeave'), otherOf('bothLeave'), outcomeOf('killedLockerNext')]) expect(outcome, said('bothLeave')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(section(results['bothLeave']!.text, 'first')).toEqual([expect.stringMatching(new RegExp(`^${LOCK}`))]);
    expect(section(results['bothLeave']!.text, 'locks')).toEqual(['x2: mine']);
    expect(section(results['bothLeave']!.text, 'debris')).toEqual([]);
    expect(section(results['bothLeave']!.text, 'x1')).toEqual(work('x1'));
    expect(results['killedLocker']!.text).toContain('-- exit 137');
    expect(section(results['killedLocker']!.text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    for (const part of ['locks', 'debris']) expect(section(results['killedLockerNext']!.text, part), said('killedLockerNext')).toEqual([]);
  });

  it.skipIf(skip)('leaves its lock to a run of another pid namespace on a machine of the same name, whether or not that one still works (needs Docker with Linux containers)', () => {
    expect(results['elsewhere']!.text).toContain('-- exit 137');
    expect(outcomeOf('elsewhereNext'), said('elsewhereNext')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(section(results['elsewhereNext']!.text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    expect(section(results['elsewhereNext']!.text, 'debris')).toEqual([expect.stringMatching(/^\.damocles-claim-/)]);
  });

  it.skipIf(skip)('leaves no lock on a worktree another run reconnected before this one wrote its own (needs Docker with Linux containers)', () => {
    const { text } = results['lateLock']!;
    expect(outcomeOf('lateLock'), said('lateLock')).toEqual({ ok: true, already: true, left: [] });
    expect(otherOf('lateLock'), said('lateLock')).toMatchObject(reconnected);
    expect(section(text, 'locks')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('leaves the lock on a record whose worktree another run moved while this one gave up, one that ended or was killed (needs Docker with Linux containers)', () => {
    const lockedFor = (name: string): string => `x1: ${LOCK} ${plannedOf(section(results[name]!.text, 'other').filter((line) => line.startsWith('other ')).map((line) => line.slice('other '.length)))}/worktrees/app-0a1b2c/x1 `;
    expect(otherOf('leftForReview'), said('leftForReview')).toMatchObject({ ok: true, worktrees: [{ branch: 'damocles/x2', state: 'reconnected' }, { branch: 'damocles/x1', state: 'review', cause: 'foreign' }] });
    expect(section(results['leftForReview']!.text, 'locks'), said('leftForReview')).toEqual([expect.stringContaining(lockedFor('leftForReview')), 'x2: mine']);
    expect(section(results['leftKilled']!.text, 'locks'), said('leftKilled')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`)), 'x2: mine']);
    for (const name of ['leftForReview', 'leftKilled']) {
      expect(outcomeOf(name), said(name)).toEqual({ ok: true, already: true, left: [] });
      expect(section(results[name]!.text, 'debris'), name).toEqual([]);
      expect(section(results[name]!.text, 'x1'), said(name)).toEqual(work('x1'));
    }
  });

  it.skipIf(skip)('plans no quarantine another run planned in the same second, so it never takes that one\'s worktree for its own, and leaves nothing of that in the home (needs Docker with Linux containers)', () => {
    const { text, lines } = results['sameName']!;
    expect(outcomeOf('sameName'), said('sameName')).toEqual({ ok: true, already: true, left: [] });
    expect(otherOf('sameName'), said('sameName')).toMatchObject(reconnected);
    expect(plannedOf(lines)).toBe('/home/dev/sameName/.damocles-quarantine-20260714-143207');
    expect(section(text, 'home')).toEqual(['.damocles-quarantine-20260714-143207-2']);
    expect(section(text, 'locks'), said('sameName')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('leaves no lock on worktrees another run of a mount point put back while this one, which saw them away, gave up too (needs Docker with Linux containers)', () => {
    const { text } = results['backLate']!;
    for (const outcome of [outcomeOf('backLate'), otherOf('backLate')]) expect(outcome, said('backLate')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(section(text, 'locks'), said('backLate')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('names no place for worktrees another run of a mount point holds, but leaves the move to that one (needs Docker with Linux containers)', () => {
    const { text } = results['heldTrees']!;
    expect(outcomeOf('heldTrees'), said('heldTrees')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(outcomeOf('heldTrees')).not.toHaveProperty('worktrees');
    expect(otherOf('heldTrees'), said('heldTrees')).toMatchObject(reconnected);
    expect(section(text, 'locks')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
  });

  it.skipIf(skip)('takes a worktree another run of a mount point renamed for no one of its own, though both planned their quarantine in the same second (needs Docker with Linux containers)', () => {
    const { text, lines } = results['oneSecond']!;
    for (const outcome of [outcomeOf('oneSecond'), otherOf('oneSecond')]) expect(outcome, said('oneSecond')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(section(text, 'x1'), said('oneSecond')).toEqual(work('x1'));
    expect(section(text, 'locks'), said('oneSecond')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(plannedOf(lines)).toBe('/mnt/oneSecond/.damocles-quarantine-20260714-143207-*');
    expect(section(text, 'other').join('\n')).toContain('/mnt/oneSecond/.damocles-quarantine-20260714-143207-2-*');
  });

  it.skipIf(skip).each(['treesAway', 'treesBack'])('moves no worktree it could not see because another run of a mount point had renamed it meanwhile and put it back: %s (needs Docker with Linux containers)', (name) => {
    const { text } = results[name]!;
    expect(otherOf(name), said(name)).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(outcomeOf(name), said(name)).toMatchObject({ ok: false, code: 'quarantineFailed', params: { reason: '', cause: 'script' } });
    expect(section(text, 'volume')).toEqual(['hooks.json', 'server', 'worktrees']);
    expect(section(text, 'locks')).toEqual(['x2: mine']);
    expect(section(text, 'debris')).toEqual([]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('hands no project a worktree with a folder this user cannot list, or, where no tool shows an ACL, a file the user\'s group may write (needs Docker with Linux containers)', () => {
    for (const name of ['shutInside', 'aclUnseen']) expect(verdicts(name), said(name)).toEqual([['x1', 'review', 'foreign']]);
  });

  it.skipIf(skip)('reconnects a worktree in a mount point, whose entries move aside in place, leaving one in an earlier quarantine as it is (needs Docker with Linux containers)', () => {
    const { lines, text } = results['mountTrees']!;
    const outcome = outcomeOf('mountTrees');
    expect(outcome, said('mountTrees')).toMatchObject({ ok: true });
    expect(outcome.worktrees).toEqual([{ from: '/mnt/vol/worktrees/app-0a1b2c/x1', to: `${plannedOf(lines).slice(0, -1)}worktrees/app-0a1b2c/x1`, project: '/home/dev/mountTrees/app', record: '/home/dev/mountTrees/app/.git/worktrees/x1', branch: 'damocles/x1', state: 'reconnected' }]);
    expect(section(text, 'x1')).toEqual(work('x1'));
    expect(section(text, 'locks')).toEqual([]);
    expect(section(text, 'earlier')).toEqual([]);
  });

  it.skipIf(skip)('names at most 32 worktrees, those for review first, counts the rest and reconnects every one (needs Docker with Linux containers)', () => {
    const { text } = results['many']!;
    const outcome = outcomeOf('many');
    expect(outcome, said('many')).toMatchObject({ ok: true, moreWorktrees: 2 });
    expect(outcome.worktrees).toHaveLength(32);
    expect(outcome.worktrees!.filter(({ state }) => state === 'review').map(({ to }) => to.split('/').pop())).toEqual(['w34']);
    expect(section(text, 'left')).toEqual(['34']);
    expect(section(text, 'old')).toEqual(['app/.git/worktrees/w34/gitdir']);
  });
});

// bob had write access to ~/.damocles and may still run: what he left there names his own git dirs in /srv/evil, holds pipes and
// links, or changes while the stage runs. Nothing outside ~/.damocles may change through it.
describe('the write repair against another account in a Linux container', async () => {
  const docker = await linuxDocker();
  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  const ownKey = runKeyOf(OWN_ID);
  const EVIL = '/srv/evil';
  const evil = (name: string, id: string, record = id): string => `. /tmp/wt.sh && evil ${EVIL}/${name} "${record}" "$PWD/.damocles/worktrees/app-0a1b2c/${id}" && chown -R bob:bob ${EVIL}/${name}`;
  const pointed = (id: string, name: string): string => `echo "gitdir: ${EVIL}/${name}/.git/worktrees/${id}" > .damocles/worktrees/app-0a1b2c/${id}/.git`;
  // a file of the user's that no repair may touch
  const profile = 'echo "alias ll=ls" > "$HOME/profile"';
  const elsewhere = '. /tmp/wt.sh; print elsewhere sh -c \'cd "$HOME/elsewhere" && find . | sort && find . -type f -exec cat {} +\'';
  // bob runs $1 in a loop until the case ends
  const looping = (name: string, command: string): string => `{ su bob -s /bin/sh -c 'while [ ! -e /tmp/${name}-done ]; do ${command}; done' >/dev/null 2>&1 & }`;
  const cases: Record<string, RepairCase> = {
    // bob pointed x1, whose project has its own record of it, and z1, whose project is gone, at records of his that name them back
    records: {
      root: `${evil('records', 'x1')} && ${evil('records', 'z1')}`,
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c y1', 'repo "$HOME/gone"', 'tree "$HOME/gone" app-0a1b2c z1', 'rm -rf gone', pointed('x1', 'records'), pointed('z1', 'records'), `cp -R ${EVIL}/records evil-before`].join(' && '),
      after: `moved_to; print evil diff -r evil-before ${EVIL}/records; locks locks app/.git; git -C app worktree prune; relink app "$q/worktrees/app-0a1b2c/x1" "$HOME/app/.git/worktrees/x1"; shown x1 app "$q/worktrees/app-0a1b2c/x1"`,
    },
    // his record's lock is a pipe, which the write of a lock would open for ever
    lockPipe: {
      root: `${evil('lockPipe', 'x1')} && mkfifo -m 666 ${EVIL}/lockPipe/.git/worktrees/x1/locked`,
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'rm -rf app', pointed('x1', 'lockPipe')].join(' && '),
    },
    // his record's name holds a line that reads as a worktree of the git dir /tmp/tmp, with the stage in /
    forgedLine: {
      root: `. /tmp/wt.sh && git init -q --bare /tmp/tmp && chown -R bob:bob /tmp/tmp && ${evil('forgedLine', 'x1', "$(printf 'x\\n0\\tfailed\\ttmp')")}`,
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', `printf '{ "worktrees": [{ "id": "x1", "repositoryRoot": "${EVIL}/forgedLine" }] }' > .damocles/worktrees/registry.json`, 'cd /'].join(' && '),
      after: 'cd "$HOME"; moved_to; print tmp ls /tmp/tmp/worktrees; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // the user's own record, which any account may change: once the stage has read its lock, bob makes it a link to a file of
    // the user's, which the write of the lock would follow
    openRecord: {
      dev: [start, profile, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'echo "Damocles repair: of an earlier run" > app/.git/worktrees/x1/locked', 'chmod o+w app/.git/worktrees/x1'].join(' && '),
      edit: (stage) => insertAfter(stage, '  if [ ! -L locked ] && { [ -d locked ] || { [ -f locked ] && ! own_lock; }; }; then return 0; fi', '  rm -f locked; ln -s "$HOME/profile" locked'),
      after: 'moved_to; print profile cat profile; print locked sh -c "ls -A app/.git/worktrees/x1 | grep -c locked"; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // bob owns the folder the worktree lies in, so he can put another in its place at any time; its link was changed
    foreignParent: {
      root: 'mkdir -p .damocles/worktrees/app-0a1b2c && chmod 777 .damocles/worktrees/app-0a1b2c && chown dev:dev .damocles .damocles/worktrees && chown bob:bob .damocles/worktrees/app-0a1b2c',
      dev: ['. /tmp/wt.sh', writeClass, 'mkdir -m 700 .damocles/server', 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'printf \'{ "worktrees": [{ "id": "x1", "repositoryRoot": "%s/app" }] }\' "$HOME" > .damocles/worktrees/registry.json', 'echo "gitdir: /nowhere/worktrees/x1" > .damocles/worktrees/app-0a1b2c/x1/.git'].join(' && '),
      after: 'moved_to; locks locks app/.git; print link cat "$q/worktrees/app-0a1b2c/x1/.git"; print record cat app/.git/worktrees/x1/gitdir',
    },
    // bob still holds x1's link open, and points it at the record of another project once the folder has moved
    openHandle: {
      root: '{ su bob -s /bin/sh -c \'until [ -e /tmp/handle-ready ]; do sleep 0.1; done; exec 9<>/home/dev/openHandle/.damocles/worktrees/app-0a1b2c/x1/.git; : > /tmp/handle-open; until [ -e /tmp/handle-moved ]; do sleep 0.1; done; echo "gitdir: /home/dev/openHandle/other/.git/worktrees/y1" >&9; : > /tmp/handle-written\' >/dev/null 2>&1 & }',
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'repo "$HOME/other"', 'git -C other worktree add -q -b y1 "$HOME/y1"', 'chmod 666 .damocles/worktrees/app-0a1b2c/x1/.git', ': > /tmp/handle-ready', 'until [ -e /tmp/handle-open ]; do sleep 0.1; done'].join(' && '),
      edit: (stage) => insertAfter(stage, `say '{"kind":"moved"}'`, ': > /tmp/handle-moved; until [ -e /tmp/handle-written ]; do sleep 0.1; done'),
      after: 'moved_to; print other cat other/.git/worktrees/y1/gitdir; locks locks app/.git; print record cat app/.git/worktrees/x1/gitdir',
    },
    // a copy of the project has the same record of the worktree
    twice: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'cp -R app copy', 'printf \'{ "worktrees": [{ "id": "x1", "repositoryRoot": "%s/copy" }] }\' "$HOME" > .damocles/worktrees/registry.json'].join(' && '),
      after: 'moved_to; git -C app worktree prune; git -C copy worktree prune; locks locks app/.git; locks copied copy/.git; relink app "$q/worktrees/app-0a1b2c/x1" "$HOME/app/.git/worktrees/x1"; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // a submodule's settings another account can change
    openModule: {
      dev: [start, 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always', 'repo "$HOME/lib"', 'repo "$HOME/app"', 'git -C app submodule --quiet add "$HOME/lib" lib', 'git -C app commit -qm lib', 'tree "$HOME/app" app-0a1b2c x1', 'git -C .damocles/worktrees/app-0a1b2c/x1 submodule --quiet update --init', 'chmod o+w app/.git/worktrees/x1/modules', 'unset GIT_CONFIG_COUNT', 'cp app/.git/worktrees/x1/modules/lib/config before'].join(' && '),
      after: 'print config cmp before app/.git/worktrees/x1/modules/lib/config',
    },
    // links to folders where the marker and a record's lock go, which BusyBox' mv takes for the folders
    markerLink: {
      dev: [start, 'mkdir elsewhere', 'ln -s "$HOME/elsewhere" .damocles/server/repair-pending'].join(' && '),
      after: 'moved_to; print marker stat -c %F "$q/server/repair-pending"; print elsewhere ls -A elsewhere',
    },
    lockedLink: {
      dev: [start, 'mkdir elsewhere', 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'ln -s "$HOME/elsewhere" app/.git/worktrees/x1/locked'].join(' && '),
      edit: (stage) => insertAfter(stage, 'lock_worktrees', KILL),
      after: 'locks locks app/.git; print elsewhere ls -A elsewhere',
    },
    // a sibling record of the project names a worktree outside ~/.damocles whose .git names no record, which git's repair of
    // any one worktree rewrites
    sibling: {
      dev: [start, 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'git -C app worktree add -q -b outside "$HOME/outside"', 'echo "gitdir: /nowhere/worktrees/outside" > outside/.git'].join(' && '),
      after: 'moved_to; print sibling cat outside/.git; shown x1 app "$q/worktrees/app-0a1b2c/x1"',
    },
    // the folders the marker, the locks and the records go into are links out of ~/.damocles
    serverLink: {
      dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir elsewhere && echo keep > elsewhere/notes && ln -s "$HOME/elsewhere" .damocles/server`,
      after: elsewhere,
    },
    runLink: {
      dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && ${writeClass} && mkdir elsewhere && echo keep > elsewhere/notes && echo '{"pid":999999}' > elsewhere/daemon.pid && ln -s "$HOME/elsewhere" .damocles/server/run-${ownKey}`,
      after: elsewhere,
    },
    runEntries: {
      dev: `${profile} && mkdir -m 755 .damocles && mkdir -m 700 .damocles/server .damocles/server/run-${ownKey} && ${writeClass} && mkdir elsewhere && echo '{"pid":999999}' > elsewhere/77.json && ln -s "$HOME/elsewhere" .damocles/server/run-${ownKey}/terminal-hosts && ln -s "$HOME/profile" .damocles/server/run-${ownKey}/daemon.lock.owner`,
      after: `${elsewhere}; print profile cat profile`,
    },
    // a second name of the user's file, which bob keeps putting where the daemon lock's owner is written
    ownerLink: {
      dev: [profile, 'chmod 666 profile', `mkdir -m 755 .damocles && mkdir -m 777 .damocles/server .damocles/server/run-${ownKey}`, writeClass, looping('ownerLink', `ln -f /home/dev/ownerLink/profile /home/dev/ownerLink/.damocles/server/run-${ownKey}/daemon.lock.owner`)].join(' && '),
      after: ': > /tmp/ownerLink-done; . /tmp/wt.sh; print profile cat profile',
    },
    // bob keeps turning this machine's run folder into a link out of ~/.damocles
    runSwap: {
      dev: [profile, 'mkdir -m 777 elsewhere', `mkdir -m 755 .damocles && mkdir -m 777 .damocles/server`, writeClass, looping('runSwap', `rm -rf /home/dev/runSwap/.damocles/server/run-${ownKey}; ln -s /home/dev/runSwap/elsewhere /home/dev/runSwap/.damocles/server/run-${ownKey}`)].join(' && '),
      after: ': > /tmp/runSwap-done; . /tmp/wt.sh; print elsewhere ls -A "$HOME/elsewhere"',
    },
    // a file with a second name outside ~/.damocles, as a package store links it, keeps its mode
    secondName: {
      dev: [`mkdir -m 755 .damocles && ${writeClass}`, 'mkdir store && echo x > store/file && chmod 644 store/file && ln store/file .damocles/linked'].join(' && '),
      after: '. /tmp/wt.sh; print mode stat -c %a store/file',
    },
    // pipes where the stage reads daemons' records, the registry and the owners of locks that look fresh
    pipes: {
      dev: [`mkdir -m 755 .damocles && mkdir -m 700 .damocles/server .damocles/server/run-${ownKey} .damocles/server/run-aaaaaaaaaaaaaaaa`, writeClass, `mkfifo .damocles/server/run-aaaaaaaaaaaaaaaa/daemon.pid .damocles/server/run-${ownKey}/daemon.pid`, 'mkdir .damocles/worktrees && mkfifo .damocles/worktrees/registry.json'].join(' && '),
    },
    daemonOwnerPipe: { dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server .damocles/server/run-${ownKey} .damocles/server/run-${ownKey}/daemon.lock && ${writeClass} && mkfifo .damocles/server/run-${ownKey}/daemon.lock.owner` },
    installOwnerPipe: { dev: `mkdir -m 755 .damocles && mkdir -m 700 .damocles/server .damocles/server/install.lock && ${writeClass} && mkfifo .damocles/server/install.lock/owner` },
    // folders of ~/.damocles, and a link there to bob's programs, first on PATH, holding the programs the stage starts
    ownPath: {
      root: `mkdir -m 755 /srv/bin && for f in id find mv chmod stat mktemp head od; do printf '#!/bin/sh\\n: > /tmp/ran-%s\\nexec /usr/bin/env PATH=/usr/bin:/bin %s "$@"\\n' "$f" "$f" > /srv/bin/$f; chmod 755 /srv/bin/$f; done && chown -R bob:bob /srv/bin`,
      dev: [`mkdir -m 755 .damocles .damocles/bin && ${writeClass}`, 'ln -s "$HOME/.damocles/bin" bin', 'ln -s /srv/bin .damocles/linked', 'for f in id find mv chmod stat mktemp; do printf \'#!/bin/sh\\n: > %s/ran-%s\\nexec /usr/bin/env PATH=/usr/bin:/bin %s "$@"\\n\' "$HOME" "$f" "$f" > .damocles/bin/$f; chmod 755 .damocles/bin/$f; done'].join(' && '),
      path: '$HOME/.damocles/linked:$HOME/bin:$HOME/.damocles/bin:.damocles/bin:$PATH',
      after: '. /tmp/wt.sh; print ran sh -c "ls | grep ran-; ls /tmp | grep ran-"',
    },
  };
  let results: RepairCaseResults = {};
  beforeAll(async () => {
    if (docker !== undefined) results = await runRepairCases(docker, cases, { packages: 'acl git', tmpfs: [], setup: `${WORKTREE_HELPERS}\nmkdir -m 755 ${EVIL}` });
  }, 420_000);

  const said = (name: string): string => saidIn(results, name);
  const outcomeOf = (name: string): RepairOutcome => outcomeIn(results, name);
  const verdicts = (name: string): unknown[] => (outcomeOf(name).worktrees ?? []).map((worktree) => [worktree.to.split('/').pop(), worktree.state, ...(worktree.state === 'review' ? [worktree.cause] : [])]);
  const work = (id: string): string[] => [`## damocles/${id}`, ' M file', 'A  staged', '?? untracked'];
  const LOCK = 'Damocles repair: this worktree moves to';

  it.skipIf(skip)('writes nothing into a record another account owns and points the user\'s own record of the same folder at its new place (needs Docker with Linux containers)', () => {
    const { text } = results['records']!;
    expect(verdicts('records'), said('records')).toEqual([['y1', 'reconnected'], ['x1', 'review', 'changed'], ['z1', 'review', 'unlocked']]);
    expect(section(text, 'evil')).toEqual([]);
    expect(outcomeOf('records').worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ cause: 'changed', project: '/home/dev/records/app', record: '/home/dev/records/app/.git/worktrees/x1', branch: 'damocles/x1' }),
      { from: '/home/dev/records/.damocles/worktrees/app-0a1b2c/z1', to: expect.stringMatching(/\/z1$/), project: `${EVIL}/records`, record: `${EVIL}/records/.git/worktrees/z1`, state: 'review', cause: 'unlocked' },
    ]));
    expect(section(text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('never waits on a pipe in a record of another account (needs Docker with Linux containers)', () => {
    expect(outcomeOf('lockPipe'), said('lockPipe')).toMatchObject({ ok: true, worktrees: [{ state: 'review', cause: 'unlocked' }] });
  });

  it.skipIf(skip)('takes no line a record\'s name forges and writes only in the user\'s own project (needs Docker with Linux containers)', () => {
    const { text } = results['forgedLine']!;
    expect(section(text, 'tmp'), said('forgedLine')).toEqual([expect.stringContaining('No such file')]);
    expect(verdicts('forgedLine')).toEqual([['x1', 'reconnected']]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('replaces a link that takes the lock\'s place in a record any account may change, never writing through it, and reconnects the worktree (needs Docker with Linux containers)', () => {
    const { text } = results['openRecord']!;
    expect(section(text, 'profile'), said('openRecord')).toEqual(['alias ll=ls']);
    expect(verdicts('openRecord')).toEqual([['x1', 'reconnected']]);
    expect(section(text, 'locked')).toEqual(['0']);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('changes nothing for a worktree whose parent folder another account owns, its record keeping the old place (needs Docker with Linux containers)', () => {
    const { text } = results['foreignParent']!;
    expect(verdicts('foreignParent'), said('foreignParent')).toEqual([['x1', 'review', 'foreign']]);
    expect(section(text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}.*Another account owns it`))]);
    expect(section(text, 'link')).toEqual(['gitdir: /nowhere/worktrees/x1']);
    expect(section(text, 'record')).toEqual(['/home/dev/foreignParent/.damocles/worktrees/app-0a1b2c/x1/.git']);
  });

  it.skipIf(skip)('hands no project a worktree whose link another account still holds open, so that account reaches no other record (needs Docker with Linux containers)', () => {
    const { text } = results['openHandle']!;
    expect(section(text, 'other'), said('openHandle')).toEqual(['/home/dev/openHandle/y1/.git']);
    expect(verdicts('openHandle')).toEqual([['x1', 'review', 'foreign']]);
    expect(section(text, 'locks')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    expect(section(text, 'record')).toEqual(['/home/dev/openHandle/.damocles/worktrees/app-0a1b2c/x1/.git']);
  });

  it.skipIf(skip)('locks both of the user\'s records that name one worktree, points both at its new place, and leaves the choice to the user (needs Docker with Linux containers)', () => {
    const { text } = results['twice']!;
    expect(outcomeOf('twice').worktrees, said('twice')).toEqual([expect.objectContaining({ project: '/home/dev/twice/app', state: 'review', cause: 'ambiguous' })]);
    for (const name of ['locks', 'copied']) expect(section(text, name), name).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('leaves a submodule\'s settings as they are (needs Docker with Linux containers)', () => {
    expect(verdicts('openModule'), said('openModule')).toEqual([['x1', 'reconnected']]);
    expect(section(results['openModule']!.text, 'config')).toEqual([]);
  });

  it.skipIf(skip)('changes no other worktree of the project, outside ~/.damocles, whatever its link says (needs Docker with Linux containers)', () => {
    const { text } = results['sibling']!;
    expect(section(text, 'sibling'), said('sibling')).toEqual(['gitdir: /nowhere/worktrees/outside']);
    expect(section(text, 'x1')).toEqual(work('x1'));
  });

  it.skipIf(skip)('replaces a link to a folder where the marker or a record\'s lock goes, reaching nothing through it (needs Docker with Linux containers)', () => {
    expect(outcomeOf('markerLink'), said('markerLink')).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect(section(results['markerLink']!.text, 'marker')).toEqual(['regular empty file']);
    expect(section(results['lockedLink']!.text, 'locks'), said('lockedLink')).toEqual([expect.stringMatching(new RegExp(`^x1: ${LOCK}`))]);
    for (const name of ['markerLink', 'lockedLink']) expect(section(results[name]!.text, 'elsewhere'), name).toEqual([]);
  });

  it.skipIf(skip)('writes, locks and deletes nothing through a link in the server or run folder (needs Docker with Linux containers)', () => {
    expect(section(results['serverLink']!.text, 'elsewhere'), said('serverLink')).toEqual(['.', './notes', 'keep']);
    expect(section(results['runLink']!.text, 'elsewhere').sort(), said('runLink')).toEqual(['.', './daemon.pid', './notes', 'keep', '{"pid":999999}'].sort());
    expect(section(results['runEntries']!.text, 'elsewhere'), said('runEntries')).toEqual(['.', './77.json', '{"pid":999999}']);
    expect(section(results['runEntries']!.text, 'profile')).toEqual(['alias ll=ls']);
    for (const name of ['serverLink', 'runLink', 'runEntries']) expect(outcomeOf(name), said(name)).toMatchObject({ ok: true });
  });

  it.skipIf(skip)('writes the daemon lock\'s owner into a run folder no earlier handle reaches, whatever another account keeps linking at that name (needs Docker with Linux containers)', () => {
    expect(section(results['ownerLink']!.text, 'profile'), said('ownerLink')).toEqual(['alias ll=ls']);
    expect(outcomeOf('ownerLink')).toMatchObject({ ok: true });
    expect(section(results['runSwap']!.text, 'elsewhere'), said('runSwap')).toEqual([]);
    expect(outcomeOf('runSwap')).toMatchObject({ ok: true });
  });

  it.skipIf(skip)('changes the mode of no file that has a second name (needs Docker with Linux containers)', () => {
    expect(section(results['secondName']!.text, 'mode'), said('secondName')).toEqual(['644']);
  });

  it.skipIf(skip)('never waits on a pipe where it reads a daemon\'s record, a lock\'s owner or the worktree registry (needs Docker with Linux containers)', () => {
    for (const name of ['pipes', 'daemonOwnerPipe', 'installOwnerPipe']) expect(outcomeOf(name), said(name)).toMatchObject({ ok: true });
  });

  it.skipIf(skip)('starts no program PATH names, in ~/.damocles, through a link there or by a relative entry (needs Docker with Linux containers)', () => {
    expect(outcomeOf('ownPath'), said('ownPath')).toMatchObject({ ok: true });
    expect(section(results['ownPath']!.text, 'ran')).toEqual([]);
  });
});

// bob put links that lead out of ~/.damocles at the names a stage would rename to, a fixed one and one for each pid in a fresh
// container; the stage runs first there, so its pid is among them
describe('the write repair at names another account planted in a Linux container', async () => {
  const docker = await linuxDocker();
  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  const cases: Record<string, RepairCase> = {
    plantedNames: {
      dev: [start, 'mkdir elsewhere && echo keep > elsewhere/notes', 'repo "$HOME/app"', 'tree "$HOME/app" app-0a1b2c x1', 'tree "$HOME/app" app-0a1b2c y1', 'cp .damocles/worktrees/app-0a1b2c/y1/.git .damocles/worktrees/app-0a1b2c/x1/.git',
        // pids come one after another here, and each link made takes one, so the stage's falls in the range they are made for
        ': > .damocles/worktrees/app-0a1b2c/x1.git-changed', 'p=$(sh -c \'echo $$\')', 'for n in $(seq $((p + 300)) $((p + 599))); do ln -s "$HOME/elsewhere" ".damocles/worktrees/app-0a1b2c/x1.git-changed-$n"; done'].join(' && '),
      after: '. /tmp/wt.sh; print elsewhere sh -c \'cd "$HOME/elsewhere" && find . | sort && find . -type f -exec cat {} +\'; moved_to; print x1 ls -A "$q/worktrees/app-0a1b2c/x1"',
    },
  };
  let results: RepairCaseResults = {};
  beforeAll(async () => {
    if (docker !== undefined) results = await runRepairCases(docker, cases, { packages: 'acl git', tmpfs: [], setup: WORKTREE_HELPERS });
  }, 420_000);

  it.skipIf(skip)('renames nothing onto a name another account put a link at, and nothing in the folder at all (needs Docker with Linux containers)', () => {
    const { text, lines, errors } = results['plantedNames']!;
    expect(section(text, 'elsewhere'), `${text.join('\n')}\n${errors}`).toEqual(['.', './notes', 'keep']);
    expect(section(text, 'x1')).toEqual(['.git', 'file', 'staged', 'untracked']);
    expect(repairOutcome(lines, 0, 'posix')).toMatchObject({ ok: true });
  });
});

// A stage cut off at each point of the interruption table (docs/invariants.md, "Make private and start fresh"), then Try again:
// every host must refuse the folder until it moved, stage 1's own rules judging it (verdict), and the next run must finish.
describe('the write repair cut off at each point in a Linux container', async () => {
  const docker = await linuxDocker();
  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  const ownKey = runKeyOf(OWN_ID);
  // what stage 1 makes of the folder: absent and fresh it makes or takes, open and serverOpen it refuses by the classification,
  // marked by the marker; PRIVATE-UNMARKED would run Damocles from a folder another account changed
  const verdict = [
    "cat > /tmp/verdict.sh <<'VERDICT'",
    buildPosixRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
    'd="$1/.damocles"',
    'if [ ! -e "$d" ] && [ ! -L "$d" ]; then echo absent',
    'elif ! folder_private "$d"; then echo open',
    'elif [ -e "$d/server/repair-pending" ]; then echo marked',
    'elif [ -e "$d/server" ] && ! folder_private "$d/server"; then echo serverOpen',
    'elif [ -z "$(ls -A "$d")" ]; then echo fresh',
    'else echo PRIVATE-UNMARKED; fi',
    'VERDICT',
  ].join('\n');
  const judged = `printf '%s\\n' '-- verdict'; sh /tmp/verdict.sh "$HOME"; printf '%s\\n' '-- quarantines'; ls -d "$HOME"/.damocles-quarantine-* 2>/dev/null | wc -l`;
  // ~/.damocles another account may change, with this user's open server folder and run folder
  const ownServer = `mkdir -m 755 .damocles .damocles/server && ${writeClass} && mkdir -m 777 .damocles/server/run-${ownKey} && : > .damocles/settings.json`;
  // the same with a server folder another account owns
  const foreignServer = { root: `mkdir -m 777 .damocles && mkdir -m 755 .damocles/server && chown bob:bob .damocles/server && chown dev:dev .damocles`, dev: ': > .damocles/settings.json' };
  // a server folder that is a link to a private folder of the user's, which stage 1 would take as private
  const linkedServer = { dev: `mkdir -m 755 .damocles && ${writeClass} && mkdir -m 700 kept && ln -s "$HOME/kept" .damocles/server` };
  const homes = { own: { dev: ownServer }, foreign: foreignServer, link: linkedServer } as const;
  const final = 'if ! write_marker "$others"; then fail_not_private "repair-pending could not be written into $top/server"; fi';
  const POINTS: Readonly<Record<string, readonly [string, string, keyof typeof homes]>> = {
    start: [`say '{"kind":"step","step":"private"}'`, 'open', 'own'],
    firstMarker: ['write_marker "$others" || echo "[repair] writing repair-pending into $top/server failed; it is settled below" >&2', 'open', 'own'],
    topWriteOff: [`(in_top && deny_others_write) 2>"$errors" || echo "[repair] taking other accounts' write off $top failed" >&2`, 'open', 'own'],
    serverWriteOff: ['    deny_others_write || exit 1', 'open', 'own'],
    serverMarker: ['    write_hosts "$1" || exit 1', 'open', 'own'],
    serverClosed: ['    close_here || exit 1', 'open', 'own'],
    topClosed: [final, 'marked', 'own'],
    runFolder: ['daemon_lock="$run_dir/daemon.lock"', 'marked', 'own'],
    worktreesLocked: ['lock_worktrees', 'marked', 'own'],
    moved: ['  # the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty', 'absent', 'own'],
    fresh: [`say '{"kind":"moved"}'`, 'fresh', 'own'],
    freshServerBuilt: ['  (enter_own "$ss_new" && write_hosts "$1") || exit 1', 'open', 'foreign'],
    serverSetAside: [`    echo "[repair] moved $top/server, a link or not this user's own folder, aside to $top/$ss_aside" >&2`, 'open', 'foreign'],
    serverRenamedIn: ['  move_entry "$ss_new" server >&2 || exit 1', 'open', 'foreign'],
    foreignTopClosed: [final, 'marked', 'foreign'],
    linkFreshServerBuilt: ['  (enter_own "$ss_new" && write_hosts "$1") || exit 1', 'open', 'link'],
    linkSetAside: [`    echo "[repair] moved $top/server, a link or not this user's own folder, aside to $top/$ss_aside" >&2`, 'open', 'link'],
    linkRenamedIn: ['  move_entry "$ss_new" server >&2 || exit 1', 'open', 'link'],
    linkTopClosed: [final, 'marked', 'link'],
  };
  const cases: Record<string, RepairCase> = {};
  for (const [name, [anchor, , home]] of Object.entries(POINTS)) {
    // inside a subshell the exit ends what the killed stage would not have run
    cases[`cut${name}`] = { ...homes[home], edit: (stage) => insertAfter(stage, anchor, `${KILL}; exit 137`), after: judged };
    cases[`again${name}`] = { home: `cut${name}`, dev: ':', after: judged };
  }
  // bob keeps swapping the server folder and the user's private ssh folder at the top while the whole stage runs (D1)
  cases['shuffled'] = {
    dev: `mkdir -m 777 .damocles && mkdir -m 755 .damocles/server && mkdir -m 700 .damocles/ssh && ${writeClass} && { su bob -s /bin/sh -c 'cd /home/dev/shuffled/.damocles && while [ ! -e /tmp/shuffled-done ]; do mv server x; mv ssh server; mv server ssh; mv x server; done' >/dev/null 2>&1 & }`,
    after: `: > /tmp/shuffled-done; ${judged}`,
  };
  let results: RepairCaseResults = {};
  beforeAll(async () => {
    if (docker !== undefined) results = await runRepairCases(docker, cases, { packages: 'acl', tmpfs: [], setup: verdict });
  }, 420_000);
  const said = (name: string): string => `${results[name]!.text.join('\n')}\n${results[name]!.errors}`;

  for (const [name, [, refused]] of Object.entries(POINTS)) {
    it.skipIf(skip)(`leaves the folder ${refused} when cut off after ${name}, and Try again finishes the repair (needs Docker with Linux containers)`, () => {
      const cut = results[`cut${name}`]!;
      expect(cut.text, said(`cut${name}`)).toContain('-- exit 137');
      expect(section(cut.text, 'verdict'), said(`cut${name}`)).toEqual([refused]);
      const again = results[`again${name}`]!;
      const exit = Number(/^-- exit (\d+)$/m.exec(again.text.join('\n'))?.[1]);
      expect(repairOutcome(again.lines, exit, 'posix'), said(`again${name}`)).toMatchObject({ ok: true });
      // cut off between the move and the fresh folder, the next connect makes it
      expect(section(again.text, 'verdict')).toEqual([name === 'moved' ? 'absent' : 'fresh']);
    });
  }

  it.skipIf(skip)('leaves the folder refused or fresh, never private and unmarked, while another account keeps swapping its server folder and a private folder of the user\'s (needs Docker with Linux containers)', () => {
    expect(section(results['shuffled']!.text, 'verdict'), said('shuffled')).toEqual([expect.stringMatching(/^(open|marked|fresh)$/)]);
  });
});

describe('the write repair started twice at once in a Linux container', async () => {
  const docker = await linuxDocker();
  const skip = docker === undefined ? 'needs Docker with Linux containers' : false;
  // the slower run waits right after its first step until the other has moved the folder and made a fresh one
  const pausedFor = (name: string) => (stage: string): string => insertAfter(stage, `say '{"kind":"step","step":"private"}'`, `: > /tmp/${name}-paused; until [ -e /tmp/${name}-go ]; do sleep 0.1; done`);
  // a ~/.damocles that is the mount point /mnt/<name>, and what is left there
  const onMount = (name: string): RepairCase => ({
    root: `chown dev:dev /mnt/${name} && chmod 755 /mnt/${name}`,
    dev: `ln -s /mnt/${name} .damocles && mkdir -m 755 .damocles/server .damocles/agents && ${writeClass} && echo first > .damocles/settings.json`,
    after: `printf '%s\\n' '-- volume'; ls -A /mnt/${name}; printf '%s\\n' '-- marker'; stat -c '%a' /mnt/${name}/server/repair-pending 2>/dev/null; printf '%s\\n' '-- settings'; cat /mnt/${name}/settings.json 2>/dev/null`,
  });
  // Two runs renaming the entries of one mount point: the case's own stops with agents and hooks.json renamed and settings.json
  // listed until the other, changed by edit, renamed that one, so it gives up and puts its two back. Without edit the other has
  // finished by then; untilUndone holds it until they are back. editOwn changes the case's own too.
  const overlapping = (name: string, edit?: (stage: string) => string, editOwn: (stage: string) => string = (stage) => stage): Record<string, RepairCase> => {
    const { root, dev, after } = onMount(name);
    const go = edit === undefined ? `: > /tmp/${name}-go` : ':';
    return {
      [`${name}Winner`]: { home: name, dev: 'false', ...(edit !== undefined ? { edit } : {}) },
      [name]: {
        ...(root !== undefined ? { root } : {}),
        dev: `${dev} && { (until [ -e /tmp/${name}-paused ]; do sleep 0.1; done; sh /tmp/repair-${name}Winner.sh > /tmp/${name}.out 2>&1; echo $? >> /tmp/${name}.out; ${go}; : > /tmp/${name}-over) & }`,
        edit: (stage) => insertAfter(
          insertAfter(editOwn(stage), 'case "$qp_name" in .damocles-quarantine-* | worktrees | server) continue ;; esac', `if [ "$qp_name" = settings.json ]; then : > /tmp/${name}-paused; until [ -e /tmp/${name}-go ]; do sleep 0.1; done; fi`),
          'settle_worktrees 0', `: > /tmp/${name}-undone`,
        ),
        after: `until [ -e /tmp/${name}-over ]; do sleep 0.1; done; printf '%s\\n' '-- winner'; sed 's/^@@DAMOCLES /winner /' /tmp/${name}.out; ${after ?? ':'}`,
      },
    };
  };
  const untilUndone = (name: string): string => `if [ ! -e /tmp/${name}-go ]; then : > /tmp/${name}-go; until [ -e /tmp/${name}-undone ]; do sleep 0.1; done; fi`;
  // The slower run waits where paused puts it until the other, whose quarantine a second later has another name, has finished and
  // next, what a connect does after that one, has run.
  const overtaken = (name: string, { root, dev, after, params }: RepairCase, paused: (stage: string, wait: string) => string, next: string): Record<string, RepairCase> => ({
    [`${name}Winner`]: { home: name, dev: 'false', ...(params !== undefined ? { params } : {}) },
    [name]: {
      ...(root !== undefined ? { root } : {}), ...(params !== undefined ? { params } : {}),
      dev: `${dev} && { (until [ -e /tmp/${name}-paused ]; do sleep 0.1; done; sleep 1; sh /tmp/repair-${name}Winner.sh > /tmp/${name}.out 2>&1; echo $? >> /tmp/${name}.out; ${next}; : > /tmp/${name}-go) & }`,
      edit: (stage) => paused(stage, `: > /tmp/${name}-paused; until [ -e /tmp/${name}-go ]; do sleep 0.1; done`),
      after: `printf '%s\\n' '-- winner'; sed 's/^@@DAMOCLES /winner /' /tmp/${name}.out; ${after ?? ':'}`,
    },
  });
  const before = (text: string) => (stage: string, wait: string): string => swap(stage, `\n${text}`, `\n${wait}\n${text}`);
  const connected = (name: string): string => `mkdir -m 700 /mnt/${name}/server; : > /mnt/${name}/server/installed; echo fresh > /mnt/${name}/settings.json`;
  const freshFiles = "printf '%s\\n' '-- fresh'; find .damocles | sort";
  const openHome: RepairCase = { dev: `mkdir -m 755 .damocles .damocles/server && ${writeClass}`, after: freshFiles };
  const freshRun = `.damocles/server/run-${runKeyOf(OWN_ID)}`;
  // a stage or daemon of the fresh folder that still runs holds the lock $1, its owner in $2
  const heldBy = (lock: string, owner: string): string => `mkdir ${lock} && printf '%s %s\\n' "$(uname -n)" "$$" > ${owner}`;
  // where the slower run fails for a reason of its own once the other replaced the folder under it, and what the fresh one holds
  const FAILURES: Readonly<Record<string, readonly [string, string?]>> = {
    overtakenSettle: ['settled=$(settle_server'],
    overtakenClose: ['(in_top || exit 3; if [ -L server ]'],
    overtakenMarker: ['if ! write_marker "$others"; then fail_not_private'],
    overtakenRunFolder: ['if ! fresh_run_folder; then'],
    overtakenDaemon: ['if ! hold_daemon_lock "$run_dir/daemon.lock"; then', `mkdir -m 700 .damocles/server ${freshRun} && ${heldBy(`${freshRun}/daemon.lock`, `${freshRun}/daemon.lock.owner`)}`],
    overtakenInstall: ['take_install_lock "$top/server" ||', `mkdir -m 700 .damocles/server && ${heldBy('.damocles/server/install.lock', '.damocles/server/install.lock/owner')}`],
  };
  const cases: Record<string, RepairCase> = {
    // a mount point, which keeps its device and inode; the other run's connect then installs into it
    firstOnMount: { home: 'secondOnMount', dev: 'false' },
    secondOnMount: {
      root: 'chown dev:dev /mnt/vol && chmod 755 /mnt/vol',
      dev: `ln -s /mnt/vol .damocles && mkdir -m 755 .damocles/server && ${writeClass} && { (until [ -e /tmp/mount-paused ]; do sleep 0.1; done; sh /tmp/repair-firstOnMount.sh > /tmp/firstOnMount.out 2>/dev/null; mkdir -m 700 /mnt/vol/server; : > /mnt/vol/server/installed; : > /tmp/mount-go) & }`,
      edit: pausedFor('mount'),
      after: `printf '%s\\n' '-- first'; sed 's/^@@DAMOCLES /first /' /tmp/firstOnMount.out; printf '%s\\n' '-- volume'; ls -A /mnt/vol; printf '%s\\n' '-- fresh'; ls -A /mnt/vol/server`,
    },
    // its stage is only the one the other case starts
    first: { home: 'second', dev: 'false' },
    second: {
      dev: `mkdir -m 755 .damocles .damocles/server && ${writeClass} && { (until [ -e /tmp/twice-paused ]; do sleep 0.1; done; sh /tmp/repair-first.sh > /tmp/first.out 2>/dev/null; : > /tmp/twice-go) & }`,
      edit: pausedFor('twice'),
      after: `printf '%s\\n' '-- first'; sed 's/^@@DAMOCLES /first /' /tmp/first.out; printf '%s\\n' '-- home'; ${'find "$HOME" -mindepth 1 -maxdepth 1 -exec stat -c \'%n %a\' {} + | sed "s|^$HOME/||" | sort'}; printf '%s\\n' '-- fresh'; ls -A "$HOME/.damocles"`,
    },
    ...overlapping('undoneBetween', (stage) => insertAfter(stage, 'set -- "$@" "$qp_name"', untilUndone('undoneBetween'))),
    ...overlapping('undoneLast', (stage) => swap(stage, '\n  for qp_name in worktrees server; do\n', `\n  ${untilUndone('undoneLast')}\n  for qp_name in worktrees server; do\n`)),
    ...overlapping('undoneLate'),
    // the other finishes between the look at the server folder and the rename that puts an entry back
    ...overlapping(
      'undoneAcross',
      (stage) => insertAfter(stage, 'set -- "$@" "$qp_name"', ': > /tmp/undoneAcross-go; until [ -e /tmp/undoneAcross-undoing ]; do sleep 0.1; done'),
      (stage) => swap(stage, ' && move_entry "$up_prefix-$up_name" "$top/$up_name" >&2; then', ' && { : > /tmp/undoneAcross-undoing; until [ -e /tmp/undoneAcross-over ]; do sleep 0.1; done; } && move_entry "$up_prefix-$up_name" "$top/$up_name" >&2; then'),
    ),
    // the other sees entries back once its server folder went, so it puts that back while the slower one asks whether it finished
    ...overlapping(
      'undoneAway',
      (stage) => swap(
        swap(stage, '\n  for qp_name in worktrees server; do\n', `\n  ${untilUndone('undoneAway')}\n  for qp_name in worktrees server; do\n`),
        '\n    # with the marker in it, first\n', '\n    : > /tmp/undoneAway-away; sleep 0.5\n    # with the marker in it, first\n',
      ),
      (stage) => insertAfter(stage, 'settle_worktrees 0', 'until [ -e /tmp/undoneAway-away ]; do sleep 0.1; done'),
    ),
    // the other finished in the mount point right before the slower one renames its entries, with and without a connect since, and
    // right before it renames the server folder
    ...overtaken('takenFresh', onMount('takenFresh'), (stage, wait) => swap(stage, '  if ! quarantine_in_place "$prefix" "$errors"; then', `  ${wait}\n  if ! quarantine_in_place "$prefix" "$errors"; then`), connected('takenFresh')),
    ...overtaken('takenGone', onMount('takenGone'), (stage, wait) => swap(stage, '  if ! quarantine_in_place "$prefix" "$errors"; then', `  ${wait}\n  if ! quarantine_in_place "$prefix" "$errors"; then`), ':'),
    ...overtaken('takenAcross', onMount('takenAcross'), (stage, wait) => swap(stage, '! move_entry "$top/$qp_name" "$qp_prefix-$qp_name" 2>>"$qp_errors"; then', `! { if [ "$qp_name" = server ]; then ${wait}; fi; move_entry "$top/$qp_name" "$qp_prefix-$qp_name"; } 2>>"$qp_errors"; then`), connected('takenAcross')),
    ...Object.fromEntries(Object.entries(FAILURES).flatMap(([name, [line, next]]) => Object.entries(overtaken(name, openHome, before(line), next ?? ':')))),
    // a connect since installed a server into the configured folder, which the slower one would move aside
    ...overtaken('overtakenVersions', {
      root: 'mkdir -m 1777 /opt/overtaken',
      params: { installFolder: '/opt/overtaken' },
      dev: `${openHome.dev} && mkdir -m 700 /opt/overtaken/dev`,
      after: "printf '%s\\n' '-- installs'; ls -A /opt/overtaken/dev",
    }, before('lock_installs || fail_released installInProgress\ntake_install_lock'), 'mkdir /opt/overtaken/dev/3.7.1-linux-x64 && : > /opt/overtaken/dev/3.7.1-linux-x64/server-package.json'),
    // the slower one tries its move while the other has moved the folder and not made it again
    betweenWinner: {
      home: 'between',
      dev: 'false',
      edit: (stage) => insertAfter(stage, '# the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty', ': > /tmp/between-go; until [ -e /tmp/between-over ]; do sleep 0.1; done'),
    },
    between: {
      dev: `${openHome.dev} && { (until [ -e /tmp/between-paused ]; do sleep 0.1; done; sh /tmp/repair-betweenWinner.sh > /tmp/between.out 2>&1; echo $? >> /tmp/between.out; : > /tmp/between-done) & }`,
      edit: (stage) => swap(stage, '\nelif move_entry "$top" "$quarantine" 2>"$errors"; then', '\nelif { : > /tmp/between-paused; until [ -e /tmp/between-go ]; do sleep 0.1; done; move_entry "$top" "$quarantine"; } 2>"$errors"; then'),
      after: `: > /tmp/between-over; until [ -e /tmp/between-done ]; do sleep 0.1; done; printf '%s\\n' '-- winner'; sed 's/^@@DAMOCLES /winner /' /tmp/between.out; ${freshFiles}`,
    },
    // a program of the user's makes an entry for each one renamed, or the same one again
    refilling: { ...onMount('refilling'), edit: (stage) => insertAfter(stage, 'set -- "$@" "$qp_name"', ': > "$top/again-$#"') },
    madeAgain: { ...onMount('madeAgain'), edit: (stage) => insertAfter(stage, 'set -- "$@" "$qp_name"', 'if [ "$qp_name" = settings.json ]; then echo new > "$top/settings.json"; fi') },
  };
  let results: RepairCaseResults = {};
  beforeAll(async () => {
    if (docker !== undefined) results = await runRepairCases(docker, cases, { packages: 'acl', tmpfs: ['/mnt/vol', ...['undoneBetween', 'undoneLast', 'undoneLate', 'undoneAcross', 'undoneAway', 'takenFresh', 'takenGone', 'takenAcross', 'refilling', 'madeAgain'].map((name) => `/mnt/${name}`)] });
  }, 420_000);

  // the entries a run renamed; a run of the same second takes its prefix with -2
  const renamedBy = (text: readonly string[], prefix: string): string[] => section(text, 'volume').filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length)).filter((name) => !name.startsWith('2-'));
  const prefixOf = (lines: readonly string[]): string => path.posix.basename(plannedOf(lines)).slice(0, -1);
  const winnerOf = (name: string): { readonly lines: string[]; readonly outcome: RepairOutcome } => {
    const text = section(results[name]!.text, 'winner');
    const lines = text.flatMap((line) => (line.startsWith('winner ') ? [line.slice('winner '.length)] : []));
    return { lines, outcome: repairOutcome(lines, Number(text.at(-1)), 'posix') };
  };

  it.skipIf(skip)('moves what a run that gave up put back into a mount point meanwhile too, so nothing of the old folder is in the fresh one (needs Docker with Linux containers)', () => {
    const { text, lines } = results['undoneBetween']!;
    const { lines: won, outcome } = winnerOf('undoneBetween');
    expect(outcomeIn(results, 'undoneBetween'), saidIn(results, 'undoneBetween')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(outcome, saidIn(results, 'undoneBetween')).toMatchObject({ ok: true });
    expect(renamedBy(text, prefixOf(won))).toEqual(['agents', 'hooks.json', 'server', 'settings.json']);
    expect(renamedBy(text, prefixOf(lines))).toEqual([]);
    expect(section(text, 'volume')).toHaveLength(4);
  });

  it.skipIf(skip)('fails with the marker back in place when entries came back right before the server folder moved (needs Docker with Linux containers)', () => {
    const { text } = results['undoneLast']!;
    expect(winnerOf('undoneLast').outcome, saidIn(results, 'undoneLast')).toMatchObject({ ok: false, code: 'quarantineFailed', params: { reason: '', cause: 'script' } });
    expect(section(text, 'volume')).toEqual(['agents', 'hooks.json', 'server', 'settings.json']);
    expect(section(text, 'marker')).toEqual(['600']);
  });

  it.skipIf(skip)('puts nothing back once another run took the server folder of a mount point, and says that one finished (needs Docker with Linux containers)', () => {
    for (const name of ['undoneLate', 'undoneAcross']) {
      const { text, lines } = results[name]!;
      const { lines: won, outcome } = winnerOf(name);
      expect(outcome, saidIn(results, name)).toMatchObject({ ok: true });
      expect(outcomeIn(results, name), saidIn(results, name)).toEqual({ ok: true, already: true, left: [] });
      expect(renamedBy(text, prefixOf(won)), name).toEqual(['server', 'settings.json']);
      expect(renamedBy(text, prefixOf(lines)), saidIn(results, name)).toEqual(['agents', 'hooks.json']);
      expect(section(text, 'volume'), name).toHaveLength(4);
    }
  });

  it.skipIf(skip)('takes nothing of a mount point another run finished in, a connect\'s fresh server folder included, and says that one finished (needs Docker with Linux containers)', () => {
    for (const name of ['takenFresh', 'takenGone', 'takenAcross']) {
      const { text, lines } = results[name]!;
      const { lines: won, outcome } = winnerOf(name);
      expect(outcome, saidIn(results, name)).toMatchObject({ ok: true });
      expect(outcomeIn(results, name), saidIn(results, name)).toEqual({ ok: true, already: true, left: [] });
      expect(renamedBy(text, prefixOf(won)), name).toEqual(name === 'takenAcross' ? ['server'] : ['agents', 'hooks.json', 'server', 'settings.json']);
      expect(renamedBy(text, prefixOf(lines)), name).toEqual(name === 'takenAcross' ? ['agents', 'hooks.json', 'settings.json'] : []);
      expect(section(text, 'volume').filter((entry) => !entry.startsWith('.')), name).toEqual(name === 'takenGone' ? [] : ['server', 'settings.json']);
      expect(section(text, 'settings'), name).toEqual(name === 'takenGone' ? [] : ['fresh']);
    }
  });

  it.skipIf(skip)('fails as the other run does when that one put its server folder back rather than finishing (needs Docker with Linux containers)', () => {
    expect(winnerOf('undoneAway').outcome, saidIn(results, 'undoneAway')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(outcomeIn(results, 'undoneAway'), saidIn(results, 'undoneAway')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(section(results['undoneAway']!.text, 'marker')).toEqual(['600']);
  });

  it.skipIf(skip).each([...Object.keys(FAILURES), 'between'])('says that another run finished rather than failing, and leaves the fresh folder\'s locks: %s (needs Docker with Linux containers)', (name) => {
    expect(winnerOf(name).outcome, saidIn(results, name)).toMatchObject({ ok: true, quarantine: expect.any(String) });
    expect(outcomeIn(results, name), saidIn(results, name)).toEqual({ ok: true, already: true, left: [] });
    const locks: Readonly<Record<string, readonly string[]>> = {
      overtakenDaemon: ['.damocles/server', freshRun, `${freshRun}/daemon.lock`, `${freshRun}/daemon.lock.owner`],
      overtakenInstall: ['.damocles/server', '.damocles/server/install.lock', '.damocles/server/install.lock/owner'],
    };
    expect(section(results[name]!.text, 'fresh')).toEqual(['.damocles', ...(locks[name] ?? [])]);
  });

  it.skipIf(skip)('leaves the server a connect installed into the configured folder after another run finished (needs Docker with Linux containers)', () => {
    expect(outcomeIn(results, 'overtakenVersions'), saidIn(results, 'overtakenVersions')).toEqual({ ok: true, already: true, left: [] });
    expect(section(results['overtakenVersions']!.text, 'installs')).toEqual(['3.7.1-linux-x64']);
  });

  it.skipIf(skip)('gives up on a mount point that keeps filling, and replaces no entry it renamed with one made again (needs Docker with Linux containers)', () => {
    for (const name of ['refilling', 'madeAgain']) {
      const { text } = results[name]!;
      expect(outcomeIn(results, name), saidIn(results, name)).toMatchObject({ ok: false, code: 'quarantineFailed', params: { reason: '', cause: 'script' } });
      expect(section(text, 'volume'), name).toEqual(expect.arrayContaining(['agents', 'hooks.json', 'server', 'settings.json']));
      expect(section(text, 'volume').filter((entry) => entry.startsWith('.')), name).toEqual([]);
      expect(section(text, 'marker'), name).toEqual(['600']);
    }
    expect(section(results['madeAgain']!.text, 'settings')).toEqual(['first']);
  });

  it.skipIf(skip)('moves the folder once: the slower run finds it started fresh, writes nothing into the fresh one and says so (needs Docker with Linux containers)', () => {
    const { lines, text, errors } = results['second']!;
    const first = section(text, 'first').flatMap((line) => (line.startsWith('first ') ? [line.slice('first '.length)] : []));
    expect(first, `${text.join('\n')}\n${errors}`).toContain('{"kind":"moved"}');
    const quarantine = plannedOf(first);
    expect(repairOutcome(first, 0, 'posix'), `${text.join('\n')}\n${errors}`).toMatchObject({ ok: true, quarantine });
    expect(repairOutcome(lines, 0, 'posix'), `${text.join('\n')}\n${errors}`).toEqual({ ok: true, already: true, left: [] });
    expect(lines).toContain('{"kind":"already"}');
    expect(section(text, 'home')).toEqual(['.damocles 700', `${quarantine.slice('/home/dev/second/'.length)} 700`]);
    expect(section(text, 'fresh')).toEqual([]);
  });

  it.skipIf(skip)('leaves what the other run\'s connect installed into a mount point, which stays the same folder, where it is (needs Docker with Linux containers)', () => {
    const { lines, text } = results['secondOnMount']!;
    const first = section(text, 'first').flatMap((line) => (line.startsWith('first ') ? [line.slice('first '.length)] : []));
    expect(repairOutcome(first, 0, 'posix'), saidIn(results, 'secondOnMount')).toMatchObject({ ok: true });
    expect(outcomeIn(results, 'secondOnMount'), saidIn(results, 'secondOnMount')).toEqual({ ok: true, already: true, left: [] });
    expect(lines).toContain('{"kind":"already"}');
    const prefix = path.posix.basename(plannedOf(first)).slice(0, -1);
    expect(section(text, 'volume')).toEqual([`${prefix}hooks.json`, `${prefix}server`, 'server']);
    expect(section(text, 'fresh')).toEqual(['installed']);
  });
});

describe('the write repair in a real PowerShell', { timeout: 120_000 }, async () => {
  const shell = await powerShell();
  const windowsOnly = shell === undefined || process.platform !== 'win32';
  const user = process.env['USERNAME'] ?? '';
  const icacls = (target: string, args: string): string => `[void](& (Join-Path $env:SystemRoot 'System32\\icacls.exe') '${target}' ${args})`;
  const me = '*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)';
  // the stage ends every Damocles Node of this user on the machine, so a server running here outside the test stops the test; one
  // another test file runs ends within seconds
  const guard = (home: string): string => [
    '$deadline = (Get-Date).AddSeconds(20)',
    'while ($true) {',
    `  $outside = @(Get-Process | Where-Object { $_.Path -match '\\\\\\d+\\.\\d+\\.\\d+[^\\\\]*-win32-(x64|arm64)\\\\node\\\\node\\.exe$' -and -not $_.Path.StartsWith('${home}') })`,
    '  if ($outside.Count -eq 0 -or (Get-Date) -ge $deadline) { break }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    "if ($outside.Count -gt 0) { throw \"a Damocles server runs on this machine: $($outside.Path)\" }",
  ].join('\n');
  const run = async (home: string, setup: string, params: { readonly installFolder?: string; readonly previousInstallFolder?: string } = {}, main: (text: string) => string = (text) => text): Promise<{ readonly output: RunOutput; readonly lines: string[] }> => {
    const output = await runPowerShell(shell!, [
      `$env:USERPROFILE = '${home}'`,
      guard(home),
      setup,
      "$ErrorActionPreference = 'Stop'",
      ...WINDOWS_STDIO_SETUP,
      main(buildWindowsRepair({ secrets: damoclesSecretEntries(), ...params })),
    ].join('\n'));
    return { output, lines: stageLines(output.stdout.toString('utf8')) };
  };
  const aclOf = async (target: string): Promise<string> => (await runPowerShell(shell!, [
    `$acl = Get-Acl -LiteralPath '${target}'`,
    "[Console]::Out.Write(\"$($acl.AreAccessRulesProtected)|\" + ((@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | Sort-Object -Unique) -join ','))",
  ].join('\n'))).stdout.toString('utf8');
  const userSid = async (): Promise<string> => (await runPowerShell(shell!, '[Console]::Out.Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)')).stdout.toString('utf8');

  // a ~\.damocles Damocles made private, whose hooks.json Users may change, holding secrets and an installed server version
  function writeHome(home: string = scratchDir('repair-home-')): { readonly home: string; readonly data: string; readonly setup: string } {
    const data = path.join(home, '.damocles');
    for (const folder of ['server\\3.7.0-win32-x64\\node', 'ssh', 'pi\\agent', 'mcp\\oauth\\sha256-a']) mkdirSync(path.join(data, folder), { recursive: true });
    for (const file of ['server\\3.7.0-win32-x64\\server-package.json', 'ssh\\id_ed25519', 'ssh\\id_ed25519.pub', 'mcp\\oauth\\sha256-a\\tokens.json', 'settings.json', 'hooks.json']) writeFileSync(path.join(data, file), '');
    writeFileSync(path.join(data, 'pi', 'agent', 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'r' }, anthropic: { type: 'api_key', key: 'k' } }));
    const setup = [icacls(data, `/inheritance:r /grant:r "${me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"`), icacls(path.join(data, 'hooks.json'), '/grant "*S-1-5-32-545:M"')].join('\n');
    return { home, data, setup };
  }
  // the stage acts only on an install folder no other account can change or rename, and a machine's %TEMP% may grant others
  // delete child (an app container's or another local account's grant), so the install folders are made in %LOCALAPPDATA%
  const installRoots: string[] = [];
  afterAll(() => {
    for (const root of installRoots) rmSync(root, { recursive: true, force: true });
  });
  // an install folder <folder>\<user> holding a version folder and a staging folder
  function installFolder(): { readonly folder: string; readonly install: string } {
    const folder = mkdtempSync(path.join(process.env['LOCALAPPDATA'] ?? '', 'damocles-test-install-'));
    installRoots.push(folder);
    const install = path.join(folder, user);
    mkdirSync(path.join(install, '3.7.0-win32-x64'), { recursive: true });
    mkdirSync(path.join(install, '.staging-0a1b'));
    writeFileSync(path.join(install, '3.7.0-win32-x64', 'server-package.json'), '');
    writeFileSync(path.join(install, 'security-floor'), '');
    return { folder, install };
  }
  const quarantinesIn = (home: string): string[] => readdirSync(home).filter((name) => name.startsWith('.damocles-quarantine-'));

  it.skipIf(windowsOnly)('ends only the processes running an installed version\'s Node, moves the folder aside, makes a fresh private one and deletes the configured versions', async () => {
    const { home, data, setup } = writeHome();
    const { folder, install } = installFolder();
    const ping = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'PING.EXE');
    const proved = path.join(data, 'server', '3.7.0-win32-x64', 'node', 'node.exe');
    const decoy = path.join(home, 'other', 'node', 'node.exe');
    mkdirSync(path.dirname(decoy), { recursive: true });
    copyFileSync(ping, proved);
    copyFileSync(ping, decoy);
    const start = (file: string): string => `(Start-Process -PassThru -WindowStyle Hidden -FilePath '${file}' -ArgumentList '-n','600','127.0.0.1').Id`;
    const { output, lines } = await run(home, `${setup}\n[Console]::Error.WriteLine("pids $(${start(proved)}) $(${start(decoy)})")`, { installFolder: folder });
    const [provedPid, decoyPid] = /pids (\d+) (\d+)/.exec(output.stderr.toString('utf8'))!.slice(1).map(Number);
    try {
      expect(() => process.kill(decoyPid!, 0)).not.toThrow();
    } finally {
      process.kill(decoyPid!);
    }
    expect(lines).toContain(JSON.stringify({ kind: 'killed', pids: String(provedPid) }));
    const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
    const [quarantine] = quarantinesIn(home);
    expect(outcome, output.stderr.toString('utf8')).toEqual({
      ok: true,
      quarantine: path.join(realpathSync.native(home), quarantine!),
      left: [
        { secret: 'sshKey', entry: 'ssh/id_ed25519' },
        { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
        { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
        { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
      ],
      evidence: { entry: path.join(data, 'hooks.json'), access: 'change', whoKind: 'group', whoName: expect.stringMatching(/\\Users$/), acl: 0 },
    });
    const sid = await userSid();
    expect(readdirSync(data)).toEqual([]);
    expect(await aclOf(data)).toBe(`True|${[sid, 'S-1-5-18'].sort().join(',')}`);
    expect(await aclOf(path.join(home, quarantine!))).toBe(`True|${[sid, 'S-1-5-18'].sort().join(',')}`);
    expect(await aclOf(path.join(home, quarantine!, 'hooks.json'))).not.toContain('S-1-5-32-545');
    expect(existsSync(path.join(home, quarantine!, 'server', 'repair-pending'))).toBe(true);
    expect(readdirSync(install)).toEqual(['security-floor']);
    expect(lines.filter((line) => line.includes('"deleted"')).length).toBe(2);
    expect([home, folder].flatMap((root) => readdirSync(root, { recursive: true }).map(String)).filter((entry) => path.basename(entry) === 'removed')).toEqual([]);
  });

  // a handle Users opened with WRITE_DAC before the repair would outlive every DACL the stage sets
  it.skipIf(windowsOnly)('says another account may hold the folder\'s permissions open when it could change them, and still moves the folder', async () => {
    const { home, data, setup } = writeHome();
    const { output, lines } = await run(home, `${setup}\n${icacls(data, '/grant "*S-1-5-32-545:F"')}`);
    expect(lines.slice(0, 3)).toEqual([step('stop'), step('private'), '{"kind":"heldOpen"}']);
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, heldOpen: true, quarantine: expect.any(String) });
  });

  // another account could swap a junction into the folder while the versions are deleted by path
  // DELETE on a folder above renames it as surely as delete child on its parent
  it.skipIf(windowsOnly).each([
    ['change', (install: string) => icacls(install, '/grant "*S-1-5-32-545:(OI)(CI)M"')],
    ['rename through delete child on its parent', (_: string, folder: string) => icacls(folder, '/grant "*S-1-5-32-545:(DC)"')],
    ['rename through modify on its parent', (_: string, folder: string) => icacls(folder, '/grant "*S-1-5-32-545:M"')],
  ])('leaves a configured install folder another account may %s as it is', async (_name, grantOf) => {
    const { home, setup } = writeHome();
    const { folder, install } = installFolder();
    const { output, lines } = await run(home, `${setup}\n${grantOf(install, folder)}`, { installFolder: folder });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect(readdirSync(install).sort()).toEqual(['.staging-0a1b', '3.7.0-win32-x64', 'security-floor']);
    expect(lines.filter((line) => line.includes('"deleted"'))).toEqual([]);
    expect(output.stderr.toString('utf8')).toContain(`leaving ${realpathSync.native(install)} as it is`);
  });

  it.skipIf(windowsOnly)('writes the marker before it changes any permission, so a run ended there leaves the folder refused and unmoved', async () => {
    const { home, data, setup } = writeHome();
    const { output, lines } = await run(home, setup, {}, (text) => text.replace('# others keep reading the top', 'exit 137\n# others keep reading the top'));
    expect(output.exit?.code).toBe(137);
    expect(lines).toEqual([step('stop'), step('private')]);
    expect(existsSync(path.join(data, 'server', 'repair-pending'))).toBe(true);
    expect(await aclOf(path.join(data, 'hooks.json'))).toContain('S-1-5-32-545');
    expect(quarantinesIn(home)).toEqual([]);
  });

  // each point of the interruption table (docs/invariants.md, "Make private and start fresh"), judged by stage 1's own rules; the
  // home's top is private and an entry inside grants Users, so the marker refuses it from the start
  const CUTS: Readonly<Record<string, readonly [string, string]>> = {
    topWriteOff: ['$serverHeld = Set-DamoclesServer $top $others', 'marked'],
    serverSettled: ['Write-DamoclesLog "[repair] making $top private"', 'marked'],
    innerClosed: ['  [Damocles.Entries]::Close($top, $topId, $user, $trusted)', 'marked'],
    topClosed: [`Send-DamoclesLine '{"kind":"step","step":"quarantine"}'`, 'marked'],
    beforeMove: ['  Move-DamoclesTop $top $quarantine $topId', 'marked'],
  };
  for (const [name, [anchor, refused]] of Object.entries(CUTS)) {
    it.skipIf(windowsOnly)(`leaves the folder ${refused} when cut off before ${name}, and Try again finishes the repair`, async () => {
      const { home, data, setup } = writeHome();
      const cut = await run(home, setup, {}, (text) => text.replace(anchor, `exit 137\n${anchor}`));
      expect(cut.output.exit?.code, cut.output.stderr.toString('utf8')).toBe(137);
      const verdict = await runPowerShell(shell!, [
        buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
        `$d = '${data}'`,
        "if (-not (Test-DamoclesFolderPrivate $d $true)) { 'open' } elseif (Test-Path -LiteralPath (Join-Path $d 'server\\repair-pending')) { 'marked' } elseif (@(Get-ChildItem -LiteralPath $d -Force).Count -eq 0) { 'fresh' } else { 'PRIVATE-UNMARKED' }",
      ].join('\n'));
      expect(verdict.stdout.toString('utf8').trim(), verdict.stderr.toString('utf8')).toBe(refused);
      const again = await run(home, '');
      expect(repairOutcome(again.lines, again.output.exit?.code ?? null, 'win32'), again.output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String) });
      expect(readdirSync(data)).toEqual([]);
    });
  }

  // a second name of a file outside, as a package store makes, and a junction out of the folder: icacls passes a folder's change
  // on to the first and a walk by path may follow the second
  it.skipIf(windowsOnly)('changes the ACL of no file with a second name and of nothing a junction reaches', async () => {
    const { home, data, setup } = writeHome();
    const outside = scratchDir('repair-outside-');
    writeFileSync(path.join(outside, 'linked'), 'x');
    writeFileSync(path.join(outside, 'reached'), 'y');
    mkdirSync(path.join(data, 'inner'));
    const linked = `cmd /c mklink /H "${path.join(data, 'inner', 'linked')}" "${path.join(outside, 'linked')}" | Out-Null`;
    const junction = `cmd /c mklink /J "${path.join(data, 'junction')}" "${outside}" | Out-Null`;
    // the home's own icacls setup first, which would pass its change on to the second name too
    await runPowerShell(shell!, [setup, icacls(outside, '/grant "*S-1-5-32-545:(OI)(CI)R"'), linked, junction].join('\n'));
    const before = [await aclOf(path.join(outside, 'linked')), await aclOf(path.join(outside, 'reached'))];
    expect(before[0]).toContain('S-1-5-32-545');
    const { output, lines } = await run(home, '');
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true });
    expect([await aclOf(path.join(outside, 'linked')), await aclOf(path.join(outside, 'reached'))]).toEqual(before);
    expect(await aclOf(path.join(outside, 'linked'))).toContain('S-1-5-32-545');
  });

  it.skipIf(windowsOnly)('moves the folder once when started twice: the slower run finds it started fresh and writes nothing into the fresh one', async () => {
    const { home, data, setup } = writeHome();
    const signals = scratchDir('repair-twice-');
    const [paused, go] = [path.join(signals, 'paused'), path.join(signals, 'go')];
    const second = run(home, setup, {}, (text) => text.replace(`Send-DamoclesLine '{"kind":"step","step":"private"}'`, `Send-DamoclesLine '{"kind":"step","step":"private"}'\n[IO.File]::WriteAllText('${paused}', '')\nwhile (-not (Test-Path -LiteralPath '${go}')) { Start-Sleep -Milliseconds 100 }`));
    while (!existsSync(paused)) await new Promise((resolve) => setTimeout(resolve, 100));
    const first = await run(home, '');
    writeFileSync(go, '');
    const slower = await second;
    expect(repairOutcome(first.lines, first.output.exit?.code ?? null, 'win32'), first.output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String) });
    expect(repairOutcome(slower.lines, slower.output.exit?.code ?? null, 'win32'), slower.output.stderr.toString('utf8')).toEqual({ ok: true, already: true, left: [] });
    expect(slower.lines).toContain('{"kind":"already"}');
    expect(quarantinesIn(home)).toHaveLength(1);
    expect(readdirSync(data)).toEqual([]);
  });

  // the stage waits before the line anchor; meanwhile the test moves ~\.damocles away as another repair does, then runs next
  const overtaken = async (home: string, setup: string, anchor: string, next: () => void, params: { readonly installFolder?: string } = {}): ReturnType<typeof run> => {
    const signals = scratchDir('repair-overtaken-');
    const [paused, go] = [path.join(signals, 'paused'), path.join(signals, 'go')];
    const slower = run(home, setup, params, (text) => swap(text, `\n${anchor}`, `\n[IO.File]::WriteAllText('${paused}', '')\nwhile (-not (Test-Path -LiteralPath '${go}')) { Start-Sleep -Milliseconds 100 }\n${anchor}`));
    const ended = slower.then(() => true);
    while (!existsSync(paused) && !(await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 100))]))) { /* until the stage waits, or ended before it did */ }
    renameSync(path.join(home, '.damocles'), path.join(home, '.damocles-moved'));
    next();
    writeFileSync(go, '');
    return slower;
  };
  const RUN_FOLDER_STEP = 'if (-not (Reset-DamoclesRunFolder $server $runDir)) {';
  const DAEMON_LOCK_STEP = "if (-not (Enter-DamoclesDaemonLock $daemonLock)) {";
  const MOVE_STEP = '  Move-DamoclesTop $top $quarantine $topId';

  it.skipIf(windowsOnly).each([
    ['the run folder is made anew', RUN_FOLDER_STEP, true],
    ['the daemon lock is taken, which a fresh daemon holds', DAEMON_LOCK_STEP, true],
    ['the move, with no fresh folder yet', MOVE_STEP, false],
  ])('says that another run finished rather than failing or ending without a word, when it did before %s', async (_name, anchor, remade) => {
    const { home, data, setup } = writeHome();
    const lock = path.join(data, 'server', `run-${await machineRunKey()}`, 'daemon.lock');
    const held = anchor === DAEMON_LOCK_STEP;
    const owner = `${hostname()} ${process.pid}\n`;
    const { output, lines } = await overtaken(home, setup, anchor, () => {
      if (!remade) return;
      mkdirSync(data);
      if (!held) return;
      mkdirSync(lock, { recursive: true });
      writeFileSync(`${lock}.owner`, owner);
    });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toEqual({ ok: true, already: true, left: [] });
    expect(existsSync(data)).toBe(remade);
    if (held) expect(readFileSync(`${lock}.owner`, 'utf8')).toBe(owner);
    expect(existsSync(lock)).toBe(held);
  });

  it.skipIf(windowsOnly)('leaves the server a connect installed into the configured folder after another run finished', async () => {
    const { home, data, setup } = writeHome();
    const { folder, install } = installFolder();
    const { output, lines } = await overtaken(home, setup, 'if (-not (Enter-DamoclesInstallLocks $server)) {', () => mkdirSync(data), { installFolder: folder });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toEqual({ ok: true, already: true, left: [] });
    expect(readdirSync(install).sort()).toEqual(['.staging-0a1b', '3.7.0-win32-x64', 'security-floor']);
  });

  it.skipIf(windowsOnly)('keeps the folder private and marked while another machine\'s record is live, one whose clock runs a little ahead included, never counting one dated further ahead', async () => {
    const { home, data, setup } = writeHome();
    for (const [key, host, date] of [['aaaaaaaaaaaaaaaa', 'build-02', new Date()], ['bbbbbbbbbbbbbbbb', 'build-04', new Date('2099-01-01')], ['cccccccccccccccc', 'build-03', new Date(Date.now() + 240_000)]] as const) {
      const file = path.join(data, 'server', `run-${key}`, 'daemon.pid');
      mkdirSync(path.dirname(file));
      writeFileSync(file, JSON.stringify({ version: '3.7.0', pid: 4242, hostname: host, endpoint: '\\\\.\\pipe\\x', socketFolder: null, updatedAt: 0 }));
      utimesSync(file, date, date);
    }
    const { output, lines } = await run(home, setup);
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'otherMachines', params: { hosts: 'build-02 build-03' } });
    expect(readFileSync(path.join(data, 'server', 'repair-pending'), 'utf8')).toBe('build-02\nbuild-03\n');
    expect(await aclOf(path.join(data, 'hooks.json'))).not.toContain('S-1-5-32-545');
    expect(quarantinesIn(home)).toEqual([]);
  });

  it.skipIf(windowsOnly)('moves nothing while a live stage holds an install lock', async () => {
    const { home, data, setup } = writeHome();
    const { folder, install } = installFolder();
    mkdirSync(path.join(install, 'install.lock'));
    const { output, lines } = await run(home, `${setup}\n[IO.File]::WriteAllText('${path.join(install, 'install.lock', 'owner')}', "$([Environment]::MachineName) $PID\`n")`, { installFolder: folder });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toEqual({ ok: false, code: 'installInProgress', params: {} });
    expect(existsSync(path.join(data, 'server', 'repair-pending'))).toBe(true);
    expect(readdirSync(install).sort()).toEqual(['.staging-0a1b', '3.7.0-win32-x64', 'install.lock', 'security-floor']);
    expect(quarantinesIn(home)).toEqual([]);
  });

  // another device's repair finished since the refusal this one answers
  it.skipIf(windowsOnly)('ends with already, stopping and changing nothing, for a private folder with nothing in it another account could read or change', async () => {
    const { home, data, setup } = writeHome();
    const { folder, install } = installFolder();
    const { output, lines } = await run(home, `${setup}\n${icacls(path.join(data, 'hooks.json'), '/remove:g "*S-1-5-32-545"')}`, { installFolder: folder });
    expect(lines, output.stderr.toString('utf8')).toEqual([step('stop'), '{"kind":"already"}']);
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32')).toEqual({ ok: true, already: true, left: [] });
    expect(quarantinesIn(home)).toEqual([]);
    expect(existsSync(path.join(data, 'server', 'repair-pending'))).toBe(false);
    expect(readdirSync(install).sort()).toEqual(['.staging-0a1b', '3.7.0-win32-x64', 'security-floor']);
  });

  // the refusal, the launch check and this repair ask the same question, so none sends the user in a circle
  it.skipIf(windowsOnly)('ends with already for a folder only a deleted account\'s entries keep from being private', async () => {
    const { home, data, setup } = writeHome();
    const { deleted } = await windowsAccounts(shell!);
    const { output, lines } = await run(home, [setup, icacls(path.join(data, 'hooks.json'), '/remove:g "*S-1-5-32-545"'), grantSid(path.join(data, 'hooks.json'), deleted, 'Modify'), grantSid(data, deleted, 'FullControl', true)].join('\n'));
    expect(lines, output.stderr.toString('utf8')).toEqual([step('stop'), '{"kind":"already"}']);
  });

  it.skipIf(windowsOnly)('ends with already for a folder only the entries of an account Codex lists as made up keep from being private, on a computer joined to a domain', async () => {
    const { home, data, setup } = writeHome(realpathSync.native(scratchDir('repair-home-')));
    const closed = [icacls(home, `/inheritance:r /grant:r "${me}:(OI)(CI)F"`), setup, icacls(path.join(data, 'hooks.json'), '/remove:g "*S-1-5-32-545"')];
    const { output, lines } = await run(home, [...closed, codexRanIn(home), grantSid(data, MADE_UP, 'FullControl', true)].join('\n'), {}, joined(home));
    expect(lines, output.stderr.toString('utf8')).toEqual([step('stop'), '{"kind":"already"}']);
  });

  it.skipIf(windowsOnly)('takes a deleted account\'s entries off without counting them as another account\'s, and names no sign-in file without a credential', async () => {
    const { home, data, setup } = writeHome();
    const { deleted } = await windowsAccounts(shell!);
    writeFileSync(path.join(data, 'pi', 'agent', 'auth.json'), '{}');
    const { output, lines } = await run(home, [setup, grantSid(data, deleted, 'FullControl', true)].join('\n'));
    const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String), evidence: { entry: path.join(data, 'hooks.json'), whoKind: 'group' } });
    expect(outcome.left?.map(({ entry }) => entry)).toEqual(['ssh/id_ed25519', 'mcp/oauth/sha256-a']);
    // the account that could change the permissions of the folder itself is gone
    expect(outcome.heldOpen).toBeUndefined();
    const quarantine = path.join(home, quarantinesIn(home)[0]!);
    for (const entry of [quarantine, path.join(quarantine, 'settings.json')]) expect(await aclOf(entry), entry).not.toContain(deleted);
  });

  // every account may pass the closed top on Windows, so a grant on the key itself is all it takes
  it.skipIf(windowsOnly)('repairs a private folder with a key in it Users can read, naming the key and who could read it', async () => {
    const { home, data, setup } = writeHome();
    const key = path.join(data, 'ssh', 'id_ed25519');
    const { output, lines } = await run(home, [setup, icacls(path.join(data, 'hooks.json'), '/remove:g "*S-1-5-32-545"'), icacls(key, '/grant "*S-1-5-32-545:R"')].join('\n'));
    const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String), evidence: { entry: key, access: 'read', whoKind: 'group' } });
    expect(outcome.left).toContainEqual({ secret: 'sshKey', entry: 'ssh/id_ed25519' });
  });

  it.skipIf(windowsOnly)('repairs a private folder whose server folder shows this user no permissions or is a plain file, which goes aside, and one with a folder in it this user cannot list', async () => {
    const clean = (folder: string): string => icacls(folder, `/inheritance:r /grant:r "${me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"`);
    for (const kind of ['denied', 'file'] as const) {
      const { home, data } = writeHome();
      const server = path.join(data, 'server');
      rmSync(server, { recursive: true });
      if (kind === 'denied') mkdirSync(server);
      else writeFileSync(server, '');
      const { output, lines } = await run(home, `${clean(data)}\n${kind === 'denied' ? permissionsDenied(server) : ''}`);
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String), evidence: { entry: server, access: 'change', whoKind: 'user', whoName: kind === 'denied' ? '?' : expect.stringContaining(`\\${user}`) } });
      expect(readdirSync(path.join(home, quarantinesIn(home)[0]!)).filter((name) => name.startsWith('.server-aside-')), kind).toHaveLength(1);
    }
    const other = writeHome();
    const unlisted = path.join(other.data, 'unlisted');
    mkdirSync(unlisted);
    const { output, lines } = await run(other.home, `${clean(other.data)}\n${icacls(unlisted, `/deny "${me}:(RD)"`)}`);
    try {
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String) });
    } finally {
      await runPowerShell(shell!, icacls(path.join(other.home, quarantinesIn(other.home)[0] ?? '.damocles'), '/reset /t /c /q'));
    }
  });

  // a program of the test's own that calls a Win32 function
  const win32 = (name: string, library: string, signature: string): string => `Add-Type -Namespace DamoclesTest -Name ${name} -MemberDefinition '[DllImport("${library}", CharSet = CharSet.Unicode, SetLastError = true)] public static extern ${signature};'`;

  // the handle shares everything and outlives every DACL; only a share check meets it
  it.skipIf(windowsOnly)('sets a server folder aside that a handle holds open to delete or rename, so the top never closes over a folder that can still leave it', async () => {
    const { home, data, setup } = writeHome();
    const holder = [
      win32('Holder', 'kernel32.dll', 'Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template)'),
      `$holding = [DamoclesTest.Holder]::CreateFileW('${path.join(data, 'server')}', 0x10000, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)`,
      "if ($holding.IsInvalid) { throw 'the holder could not open the folder' }",
    ].join('\n');
    const { output, lines } = await run(home, `${setup}\n${holder}`, {}, (text) => swap(text, '$MOVE_RETRY_S = 30', '$MOVE_RETRY_S = 1'));
    // the handle still lies in the folder, which Windows then does not rename
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'quarantineFailed' });
    expect(readdirSync(data).filter((name) => name.startsWith('.server-aside-'))).toHaveLength(1);
    expect(existsSync(path.join(data, 'server', 'repair-pending'))).toBe(true);
    expect(await aclOf(data)).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
  });

  it.skipIf(windowsOnly).each(['server', ''])('closes a folder without any access control, server or the top (%j)', async (folder) => {
    const { home, data, setup } = writeHome();
    const open = [
      win32('Sd', 'advapi32.dll', 'bool SetFileSecurityW(string name, int info, byte[] sd)'),
      "$nullSd = New-Object Security.AccessControl.RawSecurityDescriptor 'D:NO_ACCESS_CONTROL'",
      '$nullBytes = New-Object byte[] $nullSd.BinaryLength',
      '$nullSd.GetBinaryForm($nullBytes, 0)',
      `if (-not [DamoclesTest.Sd]::SetFileSecurityW('${path.join(data, folder)}', 4, $nullBytes)) { throw 'SetFileSecurity failed' }`,
    ].join('\n');
    const { output, lines } = await run(home, `${setup}\n${open}`);
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, heldOpen: true, quarantine: expect.any(String) });
    expect(await aclOf(path.join(home, quarantinesIn(home)[0]!, folder))).toBe(`True|${[await userSid(), 'S-1-5-18'].sort().join(',')}`);
  });

  it.skipIf(windowsOnly)('goes on past a folder this user cannot list and a file where a folder belongs, naming each as the entry itself', async () => {
    const { home, data, setup } = writeHome();
    rmSync(path.join(data, 'ssh'), { recursive: true });
    writeFileSync(path.join(data, 'ssh'), '');
    const { output, lines } = await run(home, [setup, ...['server', 'pi\\agent', 'mcp\\oauth'].map((folder) => icacls(path.join(data, folder), `/deny "${me}:(RD)"`))].join('\n'));
    const quarantine = path.join(home, quarantinesIn(home)[0] ?? '');
    try {
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, left: [
        { secret: 'sshKey', entry: 'ssh' }, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }, { secret: 'mcp', entry: 'mcp/oauth' },
      ] });
    } finally {
      // so the test's folder can be removed
      await runPowerShell(shell!, icacls(quarantine, '/reset /t /c /q'));
    }
  });

  it.skipIf(windowsOnly)('names at most 60 items of one secret entry it leaves and the entry itself for the rest, and a config file that may hold tokens', async () => {
    const { home, data, setup } = writeHome();
    for (let index = 0; index < 61; index++) writeFileSync(path.join(data, 'mcp', 'oauth', `more-${index}`), '');
    writeFileSync(path.join(data, 'pi', 'agent', 'auth.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 61 }, (_, index) => [`provider-${index}`, { type: 'api_key', key: 'k' }]))));
    writeFileSync(path.join(data, 'mcp.json'), '{}');
    const { output, lines } = await run(home, setup);
    const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
    expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
    const left = outcome.left!;
    expect(left.filter(({ secret }) => secret === 'apiKey')).toHaveLength(60);
    expect(left.filter(({ secret }) => secret === 'mcp')).toHaveLength(61);
    for (const item of [{ secret: 'piAuth', entry: 'pi/agent/auth.json' }, { secret: 'mcp', entry: 'mcp/oauth' }, { secret: 'configTokens', entry: 'mcp.json' }]) expect(left).toContainEqual(item);
  });

  it.skipIf(windowsOnly)('names a secret past 260 characters it leaves as a short one', async () => {
    const { data } = writeHome();
    const long = ['id_ed25519-', 'sha256-'].map((name) => `${name}${'n'.repeat(200)}`);
    for (const file of [path.join(data, 'ssh', long[0]!), path.join(data, 'ssh', `${long[0]}.pub`), path.join(data, 'mcp', 'oauth', long[1]!)]) writeFileSync(file, '');
    const output = await runPowerShell(shell!, [...WINDOWS_STDIO_SETUP, buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!, SHORT_PATHS, `Send-DamoclesLeftSecrets '${data}'`].join('\n'));
    const named = stageLines(output.stdout.toString('utf8')).map((line) => (JSON.parse(line) as { entry: string }).entry);
    expect(named, output.stderr.toString('utf8')).toEqual(['ssh/id_ed25519', `ssh/${long[0]}`, 'pi/agent/auth.json', 'pi/agent/auth.json', 'mcp/oauth/sha256-a', `mcp/oauth/${long[1]}`]);
  });

  it.skipIf(windowsOnly)('leaves out an install folder on a drive that is not there', async () => {
    const { home, setup } = writeHome();
    const { output, lines } = await run(home, setup, { installFolder: `${absentDrive()}tools`, previousInstallFolder: absentDrive() });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String) });
  });

  it.skipIf(windowsOnly)('moves an install folder in ~\\.damocles with it and looks for it no more', async () => {
    const root = mkdtempSync(path.join(process.env['LOCALAPPDATA'] ?? '', 'damocles-test-home-'));
    installRoots.push(root);
    const { home, data, setup } = writeHome(root);
    mkdirSync(path.join(data, user, '3.7.0-win32-x64'), { recursive: true });
    writeFileSync(path.join(data, user, '3.7.0-win32-x64', 'server-package.json'), '');
    const { output, lines } = await run(home, setup, { installFolder: '~/.damocles' });
    expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, quarantine: expect.any(String) });
    expect(readdirSync(path.join(home, quarantinesIn(home)[0]!, user))).toContain('.staging-repair-3.7.0-win32-x64');
    expect(readdirSync(data)).toEqual([]);
  });

  it.skipIf(windowsOnly)('gives a cause in place of a reason Windows did not give, and stops nothing before it knows the folder is one it can close', async () => {
    const home = scratchDir('repair-home-');
    const data = path.join(home, '.damocles');
    symlinkSync(home, data, 'junction');
    const linked = await run(home, '');
    expect(linked.lines.map((line) => JSON.parse(line)), linked.output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'notMadePrivate', params: { folder: data, reason: realpathSync.native(home), cause: 'leadsToHome' } }]);
    rmSync(data);
    // one that leads nowhere is what a repair cut off after the move leaves
    symlinkSync(path.join(home, 'gone'), data, 'junction');
    const nowhere = await run(home, '');
    expect(repairOutcome(nowhere.lines, nowhere.output.exit?.code ?? null, 'win32'), nowhere.output.stderr.toString('utf8')).toEqual({ ok: true, left: [] });
    rmSync(data);
    mkdirSync(data);
    // an OWNER RIGHTS entry takes the owner's own right to read and change the permissions, as another account's folder does; the
    // delete right lets the test remove it
    const shut = await run(home, icacls(data, `/inheritance:r /grant:r "${me}:(RA,D,S)" "*S-1-3-4:(RA,D,S)"`));
    expect(shut.lines.map((line) => JSON.parse(line)), shut.output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'notMadePrivate', params: { folder: data, reason: '?', cause: 'notEntered' } }]);
    rmdirSync(data);
    const { home: marked, setup } = writeHome();
    const unmarked = await run(marked, setup, {}, (text) => swap(text, '# BEGIN MAIN', 'function Set-DamoclesRepairMarker { $false }\n# BEGIN MAIN'));
    expect(repairOutcome(unmarked.lines, unmarked.output.exit?.code ?? null, 'win32'), unmarked.output.stderr.toString('utf8')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: path.join(marked, '.damocles'), reason: '', cause: 'script' } });
  });

  it.skipIf(windowsOnly)('says why it cannot follow a link at ~\\.damocles, one to a folder this user may not look at included', async () => {
    const home = scratchDir('repair-home-');
    const data = path.join(home, '.damocles');
    // refused by the folder's own ACL and by that of the folder above, whose list right would show its attributes
    const shut = path.join(home, 'theirs', 'shut');
    mkdirSync(shut, { recursive: true });
    symlinkSync(shut, data, 'junction');
    const refused = await run(home, [icacls(shut, `/inheritance:r /grant:r "${me}:(D)" "*S-1-3-4:(D)"`), icacls(path.dirname(shut), `/deny "${me}:(RD)"`)].join('\n'));
    // so the test's folder can be removed
    await runPowerShell(shell!, icacls(path.dirname(shut), '/reset'));
    rmdirSync(shut);
    expect(refused.lines.map((line) => JSON.parse(line)), refused.output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'notMadePrivate', params: { folder: data, reason: '?', cause: 'notEntered' } }]);
    // the error of a drive that is not ready, which no folder here answers
    const notReady = await run(home, '', {}, (text) => swap(text, '# BEGIN MAIN', 'function Get-DamoclesFinalPath { throw (New-Object ComponentModel.Win32Exception 21) }\n# BEGIN MAIN'));
    expect(notReady.lines.map((line) => JSON.parse(line)), notReady.output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'notMadePrivate', params: { folder: data, reason: expect.stringMatching(/\S/) } }]);
  });

  it.skipIf(windowsOnly)('names the drive as the project of a worktree whose repository is a drive\'s root', async () => {
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      "$script:DaemonLock = ''",
      'function Get-DamoclesCommonDirs { }',
      "function Get-DamoclesMovingWorktrees { @(New-DamoclesMovingWorktree 3 'worktrees\\a\\1' 'C:\\.git' 'C:\\.git\\worktrees\\1' 'unlocked'), @(New-DamoclesMovingWorktree 3 'worktrees\\b\\1' 'C:' 'C:\\worktrees\\1' 'unlocked') }",
      "Lock-DamoclesWorktrees 'C:\\Users\\ci\\.damocles' 'C:\\Users\\ci\\.damocles-quarantine-1'",
    ].join('\n'));
    const projects = stageLines(output.stdout.toString('utf8')).map((line) => repairLine(line)).map((line) => (line?.kind === 'worktree' ? line.worktree.project : line));
    expect(projects, output.stderr.toString('utf8')).toEqual(['C:\\', 'C:\\']);
  });

  // each look at a file or a folder adds 5 s to the daemon lock's age, as one another account holds up with an oplock takes
  it.skipIf(windowsOnly)('keeps this machine\'s daemon lock fresh while it looks for the worktrees and their records, each look as slow as an open may be', async () => {
    const home = realpathSync.native(scratchDir('repair-looks-'));
    const [top, project, lock] = ['.damocles', 'project', 'daemon.lock'].map((name) => path.join(home, name)) as [string, string, string];
    mkdirSync(lock);
    mkdirSync(path.join(project, '.git'), { recursive: true });
    writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const ids = Array.from({ length: 6 }, (_, index) => `x${index}`);
    for (const id of ids) {
      const [folder, record] = [path.join(top, 'worktrees', 'project-0a1b2c', id), path.join(project, '.git', 'worktrees', id)];
      mkdirSync(folder, { recursive: true });
      mkdirSync(record, { recursive: true });
      writeFileSync(path.join(folder, '.git'), `gitdir: ${record.replaceAll('\\', '/')}\n`);
      for (const [name, content] of [['gitdir', `${folder.replaceAll('\\', '/')}/.git`], ['commondir', '../..'], ['HEAD', `ref: refs/heads/${id}`]] as const) writeFileSync(path.join(record, name), `${content}\n`);
    }
    const slow = (name: string): string => [
      `$own${name} = \${function:Get-Damocles${name}}`,
      `function Get-Damocles${name} {`,
      '  $touched = [IO.Directory]::GetLastWriteTime($script:DaemonLock).AddSeconds(-5)',
      '  [IO.Directory]::SetLastWriteTime($script:DaemonLock, $touched)',
      "  $loop = @(Get-PSCallStack | Where-Object { @('Get-DamoclesCommonDirs', 'Get-DamoclesMovingWorktrees') -contains $_.FunctionName } | ForEach-Object { \"$($_.FunctionName) line $($_.ScriptLineNumber)\" })[0]",
      '  $script:Oldest[$loop] = [Math]::Max([int]$script:Oldest[$loop], [int]((Get-Date) - $touched).TotalSeconds)',
      `  & $own${name} @args`,
      '}',
    ].join('\n');
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      'Add-DamoclesType $PLAIN_FILE_SOURCE; Add-DamoclesType $ENTRIES_SOURCE',
      `$script:DaemonLock = '${lock}'; $script:Changed = New-Object 'Collections.Generic.List[string]'; $script:Oldest = @{}; $env:USERPROFILE = '${home}'`,
      slow('GitPath'),
      slow('FolderPlace'),
      // whose walk touches the lock itself
      'function Test-DamoclesWorktreeClean { $true }',
      `$found = @(Get-DamoclesMovingWorktrees '${top}' @(Get-DamoclesCommonDirs '${top}'))`,
      '[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ found = @($found | ForEach-Object { $_.cause }); oldest = $script:Oldest }))',
    ].join('\n'));
    const { found, oldest } = JSON.parse(output.stdout.toString('utf8')) as { readonly found: readonly string[]; readonly oldest: Readonly<Record<string, number>> };
    expect(found, output.stderr.toString('utf8')).toEqual(ids.map(() => 'failed'));
    // DAEMON_LOCK_STALE_S
    expect(Object.entries(oldest).filter(([, seconds]) => seconds > 20)).toEqual([]);
    expect(new Set(Object.keys(oldest).map((loop) => loop.split(' ')[0]))).toEqual(new Set(['Get-DamoclesCommonDirs', 'Get-DamoclesMovingWorktrees']));
  });

  it.skipIf(windowsOnly)('keeps this machine\'s daemon lock fresh while it tries a move a program holds up', async () => {
    const home = realpathSync.native(scratchDir('repair-held-'));
    const [top, lock] = ['.damocles', 'daemon.lock'].map((name) => path.join(home, name)) as [string, string];
    mkdirSync(lock);
    mkdirSync(top);
    writeFileSync(path.join(top, 'open.txt'), '');
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      'Add-DamoclesType $ENTRIES_SOURCE',
      `$MOVE_RETRY_S = 1; $script:DaemonLock = '${lock}'`,
      `[IO.Directory]::SetLastWriteTime('${lock}', (Get-Date).AddSeconds(-15))`,
      `$held = [IO.File]::Open('${path.join(top, 'open.txt')}', 'Open', 'Read', 'None')`,
      '$moved = $true',
      `try { Move-DamoclesTop '${top}' '${top}-quarantine-1' ([Damocles.Entries]::IdOf('${top}')) } catch { $moved = $false } finally { $held.Dispose() }`,
      `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ moved = $moved; age = [int]((Get-Date) - [IO.Directory]::GetLastWriteTime('${lock}')).TotalSeconds }))`,
    ].join('\n'));
    const { moved, age } = JSON.parse(output.stdout.toString('utf8')) as { readonly moved: boolean; readonly age: number };
    expect(moved, output.stderr.toString('utf8')).toBe(false);
    expect(age).toBeLessThan(10);
  });

  it.skipIf(windowsOnly)('keeps this machine\'s daemon lock fresh while it tries to move a version folder a program holds a file of open in', async () => {
    const home = realpathSync.native(scratchDir('repair-versions-'));
    const [install, lock] = ['install', 'daemon.lock'].map((name) => path.join(home, name)) as [string, string];
    mkdirSync(lock);
    mkdirSync(path.join(install, '3.7.0-win32-x64'), { recursive: true });
    const file = path.join(install, '3.7.0-win32-x64', 'server-package.json');
    writeFileSync(file, '');
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      `$MOVE_RETRY_S = 1; $script:DaemonLock = '${lock}'`,
      `[IO.Directory]::SetLastWriteTime('${lock}', (Get-Date).AddSeconds(-15))`,
      `$held = [IO.File]::Open('${file}', 'Open', 'Read', 'None')`,
      `try { $reason = Move-DamoclesVersionsAside '${install}' } finally { $held.Dispose() }`,
      `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ failed = $reason -ne ''; age = [int]((Get-Date) - [IO.Directory]::GetLastWriteTime('${lock}')).TotalSeconds }))`,
    ].join('\n'));
    const { failed, age } = JSON.parse(output.stdout.toString('utf8')) as { readonly failed: boolean; readonly age: number };
    expect(failed, output.stderr.toString('utf8')).toBe(true);
    expect(age).toBeLessThan(10);
  });

  // a virus scanner or an indexer opens a file as it is made, sharing no deletion, and lets go of it a moment later
  it.skipIf(windowsOnly)('writes a file though another program holds it or the new one for a moment, this machine\'s daemon lock kept fresh, and fails with Windows\' reason when it never lets go', async () => {
    const folder = realpathSync.native(scratchDir('repair-scanned-'));
    const [marker, lock] = ['repair-pending', 'daemon.lock'].map((name) => path.join(folder, name)) as [string, string];
    writeFileSync(marker, 'old');
    mkdirSync(lock);
    const definitions = buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const letGo = '$timer = [PowerShell]::Create().AddScript({ param($held) Start-Sleep -Milliseconds 1500; $held.Dispose() }).AddArgument($held); [void]$timer.BeginInvoke()';
    const written = '      $stream.Dispose()\n    }\n';
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      swap(definitions, written, `${written}    if ($script:Scanned) { $script:Scanned = $false; $held = [IO.File]::Open($new, 'Open', 'Read', 'ReadWrite'); ${letGo} }\n`),
      'Add-DamoclesType $PLAIN_FILE_SOURCE',
      `$script:DaemonLock = '${lock}'; $report = [ordered]@{}`,
      `$held = [IO.File]::Open('${marker}', 'Open', 'Read', 'ReadWrite'); ${letGo}`,
      `[IO.Directory]::SetLastWriteTime('${lock}', (Get-Date).AddSeconds(-15))`,
      `Set-DamoclesFile '${marker}' 'target held'; $report.target = [IO.File]::ReadAllText('${marker}')`,
      `$report.age = [int]((Get-Date) - [IO.Directory]::GetLastWriteTime('${lock}')).TotalSeconds`,
      `$script:Scanned = $true; Set-DamoclesFile '${marker}' 'new one held'; $report.new = [IO.File]::ReadAllText('${marker}')`,
      `$MOVE_RETRY_S = 1; $held = [IO.File]::Open('${marker}', 'Open', 'Read', 'ReadWrite'); $started = Get-Date`,
      `try { Set-DamoclesFile '${marker}' 'x' } catch { $report.failed = @(5, 32) -contains $_.Exception.GetBaseException().NativeErrorCode } finally { $held.Dispose() }`,
      '$report.tried = ((Get-Date) - $started).TotalSeconds -ge 1; $started = Get-Date',
      // which no wait lifts
      `[void][IO.Directory]::CreateDirectory('${marker}-folder'); $MOVE_RETRY_S = 30; try { Set-DamoclesFile '${marker}-folder' 'x' } catch { $report.folder = ((Get-Date) - $started).TotalSeconds -lt 5 }`,
      `$report.left = @([IO.Directory]::GetFileSystemEntries('${folder}') | ForEach-Object { [IO.Path]::GetFileName($_) })`,
      '[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $report))',
    ].join('\n'));
    const report = JSON.parse(output.stdout.toString('utf8') || '{}') as Record<string, unknown>;
    expect(report, output.stderr.toString('utf8')).toEqual({ target: 'target held', age: expect.any(Number), new: 'new one held', failed: true, tried: true, folder: true, left: ['daemon.lock', 'repair-pending', 'repair-pending-folder'] });
    expect(report['age']).toBeLessThan(10);
  });

  it.skipIf(windowsOnly)('notes each changeable folder once for all in it, and reads what any run noted, the whole folder for notes past its bounds, and nothing through a link', async () => {
    const top = path.join(realpathSync.native(scratchDir('repair-notes-')), '.damocles');
    const elsewhere = scratchDir('repair-notes-elsewhere-');
    const [server, aside] = ['server', '.server-aside-1'].map((name) => path.join(top, name)) as [string, string];
    for (const folder of [server, aside]) mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(aside, 'repair-changed-1'), 'aside\n');
    writeFileSync(path.join(elsewhere, 'repair-changed-1'), 'linked\n');
    symlinkSync(elsewhere, path.join(top, '.server-link'), 'junction');
    const output = await runPowerShell(shell!, [
      ...WINDOWS_STDIO_SETUP,
      buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
      'Add-DamoclesType $PLAIN_FILE_SOURCE; Add-DamoclesType $ENTRIES_SOURCE',
      `$top = '${top}'; $script:DaemonLock = ''; $report = [ordered]@{}`,
      '$read = { @(Get-DamoclesNoted $top "changed" | Sort-Object -Unique | ForEach-Object { $_.Substring($top.Length) }) }',
      "[void](Add-DamoclesNotes $top \"$top\\server\" 'changed' @(\"$top\\chats\", \"$top\\Chats\\a\", \"$top\\worktrees\\app\\x1\\file\"))",
      '$report.lines = @(Get-ChildItem "$top\\server" | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }); $report.read = & $read',
      "[void](Add-DamoclesNotes $top \"$top\\server\" 'many' @(0..5010 | ForEach-Object { \"$top\\f$_\" })); $many = @(Get-ChildItem \"$top\\server\\repair-many-*\" | ForEach-Object { [IO.File]::ReadAllLines($_.FullName) }); $report.many = @($many.Count, $many[-1])",
      '[IO.File]::WriteAllBytes("$top\\server\\repair-changed-big", (New-Object byte[] ($MAX_NOTES_BYTES + 1))); $report.big = (& $read) -contains ""; [IO.File]::Delete("$top\\server\\repair-changed-big")',
      '0..$MAX_NOTES | ForEach-Object { [IO.File]::WriteAllText("$top\\server\\repair-changed-$_", "") }; $report.tooMany = @(& $read)',
      '[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $report))',
    ].join('\n'));
    expect(JSON.parse(output.stdout.toString('utf8') || '{}'), output.stderr.toString('utf8')).toEqual({ lines: ['chats\nworktrees\\app\\x1\\file\n'], read: ['\\aside', '\\chats', '\\worktrees\\app\\x1\\file'], many: [5001, '.'], big: true, tooMany: [''] });
  });

  describe('and the git worktrees in it', () => {
    // git as the user runs it, reading no config of this machine's user
    const git = async (home: string, cwd: string, ...args: readonly string[]): Promise<string> => {
      const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@x', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@x' };
      const output = await runProcess({ file: gitExecutable(), args, cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 60_000 });
      if (output.exit?.code !== 0) throw new Error(`git ${args.join(' ')} in ${cwd} exited with ${String(output.exit?.code)}: ${output.stderr.toString('utf8')}`);
      return output.stdout.toString('utf8');
    };
    const repository = async (home: string, name: string): Promise<string> => {
      const project = path.join(home, name);
      mkdirSync(project, { recursive: true });
      await git(home, project, 'init', '-q');
      await git(home, project, 'config', 'core.autocrlf', 'false');
      writeFileSync(path.join(project, 'file'), 'one\n');
      await git(home, project, 'add', 'file');
      await git(home, project, 'commit', '-qm', 'one');
      return project;
    };
    // staged, unsaved and untracked work
    const writeWork = async (home: string, folder: string): Promise<void> => {
      writeFileSync(path.join(folder, 'staged'), 'two\n');
      await git(home, folder, 'add', 'staged');
      writeFileSync(path.join(folder, 'file'), 'one\nedit\n');
      writeFileSync(path.join(folder, 'untracked'), 'new\n');
    };
    // a worktree where Damocles makes it, ~\.damocles\worktrees\<project folder>\<id>
    const worktree = async (home: string, project: string, folder: string, id: string): Promise<string> => {
      const at = path.join(home, '.damocles', 'worktrees', folder, id);
      await git(home, project, 'worktree', 'add', '-q', '-b', `damocles/${id}`, at);
      await writeWork(home, at);
      return at;
    };
    const work = (id: string): string => [`## damocles/${id}`, ' M file', 'A  staged', '?? untracked', ''].join('\n');
    const statusOf = (home: string, folder: string): Promise<string> => git(home, folder, 'status', '--porcelain', '--branch');
    const lockOf = (project: string, record: string): string | undefined => {
      const file = path.join(project, '.git', 'worktrees', record, 'locked');
      return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
    };
    const quarantineOf = (home: string): string => path.join(realpathSync.native(home), quarantinesIn(home)[0]!);
    const isolated = (home: string): string => `$env:HOME = '${home}'`;

    it.skipIf(windowsOnly)('reconnects each confirmed one, locks one whose link was changed without rewriting another\'s record, and runs no git another account could have changed', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'my projects\\app one');
      const real = realpathSync.native(project);
      for (const id of ['x1', 'x2', 'y1', 'z1']) await worktree(home, project, 'app one-0a1b2c', id);
      await git(home, project, 'worktree', 'lock', '--reason', 'agent 7 works here', path.join(data, 'worktrees', 'app one-0a1b2c', 'x2'));
      const trees = path.join(data, 'worktrees', 'app one-0a1b2c');
      copyFileSync(path.join(trees, 'y1', '.git'), path.join(trees, 'z1', '.git'));
      // a project with a submodule, checked out and changed in its worktree
      const library = await repository(home, 'library');
      const parent = await repository(home, 'έργο');
      const allow = ['-c', 'protocol.file.allow=always'];
      await git(home, parent, ...allow, 'submodule', '--quiet', 'add', library.replaceAll('\\', '/'), 'lib');
      await git(home, parent, 'commit', '-qm', 'lib');
      const withLibrary = await worktree(home, parent, 'parent-0a1b2c', 'p1');
      await git(home, withLibrary, ...allow, 'submodule', '--quiet', 'update', '--init');
      writeFileSync(path.join(withLibrary, 'lib', 'file'), 'one\nedit\n');
      const outside = path.join(home, 'outside tree');
      await git(home, project, 'worktree', 'add', '-q', '-b', 'outside', outside);
      await writeWork(home, outside);
      const outsideFiles = [path.join(outside, '.git'), path.join(project, '.git', 'worktrees', 'outside-tree', 'gitdir')];
      const before = outsideFiles.map((file) => [readFileSync(file, 'utf8'), statSync(file).mtimeMs]);
      // a project that is gone, and one whose only worktree has a changed link: only the registry names it
      const gone = await repository(home, 'gone');
      await worktree(home, gone, 'gone-0a1b2c', 'g1');
      rmSync(gone, { recursive: true, force: true });
      const solo = await repository(home, 'solo');
      await worktree(home, solo, 'solo-0a1b2c', 's1');
      // git hides the .git file, which Windows then opens for no plain write
      rmSync(path.join(data, 'worktrees', 'solo-0a1b2c', 's1', '.git'));
      writeFileSync(path.join(data, 'worktrees', 'solo-0a1b2c', 's1', '.git'), 'gitdir: C:/nowhere/worktrees/s1\n');
      writeFileSync(path.join(data, 'worktrees', 'registry.json'), JSON.stringify({ worktrees: [{ id: 's1', repositoryRoot: solo }] }));
      const ran = path.join(home, 'ran');
      await git(home, project, 'config', 'core.fsmonitor', `touch '${ran.replaceAll('\\', '/')}'`);
      const open = path.join(home, 'open');
      const inside = path.join(data, 'bin');
      const planted = [
        `foreach ($folder in @('${open}', '${inside}')) { [void](New-Item -ItemType Directory -Force -Path $folder); Add-Type -TypeDefinition "public class Planted$([Guid]::NewGuid().ToString('N')) { public static void Main() { System.IO.File.WriteAllText(@""${ran}"", """"); System.Console.WriteLine(""git version 2.99.0""); } }" -OutputAssembly (Join-Path $folder 'git.exe') -OutputType ConsoleApplication }`,
        icacls(open, '/grant "*S-1-1-0:(OI)(CI)M"'),
        `$env:PATH = '${inside};${open};' + $env:PATH`,
      ].join('\n');
      const { output, lines } = await run(home, [isolated(home), planted, setup].join('\n'));
      const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
      expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
      const quarantine = quarantineOf(home);
      const at = (folder: string, id: string): string => path.join(quarantine, 'worktrees', folder, id);
      const from = (folder: string, id: string): string => path.join(realpathSync.native(home), '.damocles', 'worktrees', folder, id);
      const listed = (folder: string, id: string, root: string): object => ({ from: from(folder, id), to: at(folder, id), project: root, record: path.join(root, '.git', 'worktrees', id), branch: `damocles/${id}` });
      expect(outcome, output.stderr.toString('utf8')).toHaveProperty('worktrees', [
        ...['x1', 'x2', 'y1'].map((id) => ({ ...listed('app one-0a1b2c', id, real), state: 'reconnected' })),
        { ...listed('parent-0a1b2c', 'p1', realpathSync.native(parent)), state: 'reconnected' },
        { ...listed('app one-0a1b2c', 'z1', real), state: 'review', cause: 'changed' },
        { ...listed('solo-0a1b2c', 's1', realpathSync.native(solo)), state: 'review', cause: 'changed' },
        { from: from('gone-0a1b2c', 'g1'), to: at('gone-0a1b2c', 'g1'), state: 'review', cause: 'gone' },
      ]);
      expect(existsSync(ran)).toBe(false);
      // the planted programs do run
      for (const planted of [path.join(open, 'git.exe'), path.join(quarantine, 'bin', 'git.exe')]) {
        await runProcess({ file: planted, args: ['--version'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
        expect(existsSync(ran), planted).toBe(true);
        rmSync(ran);
      }
      await git(home, project, 'config', '--unset', 'core.fsmonitor');
      expect(outsideFiles.map((file) => [readFileSync(file, 'utf8'), statSync(file).mtimeMs])).toEqual(before);
      expect([lockOf(project, 'x1'), lockOf(project, 'x2'), lockOf(project, 'y1')]).toEqual([undefined, 'agent 7 works here', undefined]);
      expect(lockOf(project, 'z1')).toContain(`Damocles repair: this worktree moves to ${at('app one-0a1b2c', 'z1')} `);
      expect(lockOf(solo, 's1')).toContain('Damocles repair:');
      await git(home, project, 'worktree', 'prune');
      await git(home, solo, 'worktree', 'prune');
      for (const id of ['x1', 'x2', 'y1']) expect(await statusOf(home, at('app one-0a1b2c', id)), id).toBe(work(id));
      // a submodule's own settings name the worktree's old place until the user runs the command the docs give
      await git(home, parent, 'config', '--file', path.join(realpathSync.native(parent), '.git', 'worktrees', 'p1', 'modules', 'lib', 'config'), 'core.worktree', `${at('parent-0a1b2c', 'p1')}\\lib`.replaceAll('\\', '/'));
      expect(await statusOf(home, at('parent-0a1b2c', 'p1'))).toBe(['## damocles/p1', ' M file', ' M lib', 'A  staged', '?? untracked', ''].join('\n'));
      // the command the result shows for a worktree locked for review
      for (const [root, folder, id] of [[real, 'app one-0a1b2c', 'z1'], [realpathSync.native(solo), 'solo-0a1b2c', 's1']] as const) {
        const reviewed = await runPowerShell(shell!, [isolated(home), reconnectWorktreeCommand(root, at(folder, id), path.join(root, '.git', 'worktrees', id))!].join('\n'));
        expect(reviewed.exit?.code, reviewed.stderr.toString('utf8')).toBe(0);
        expect(await statusOf(home, at(folder, id)), id).toBe(work(id));
      }
      expect(await statusOf(home, at('app one-0a1b2c', 'y1'))).toBe(work('y1'));
    });

    // one account cannot give its files away, so the stage is told that what lies in these folders is owned by Users
    const ownedByOthers = (...folders: readonly string[]) => (text: string): string => text.replace('# BEGIN MAIN', () => [
      '$ownAcl = ${function:Get-DamoclesEntryAcl}',
      'function Get-DamoclesEntryAcl([string]$entry, [bool]$owner = $false) {',
      '  $acl = & $ownAcl $entry $owner',
      `  foreach ($other in @(${folders.map((folder) => `'${folder}'`).join(', ')})) { if ($owner -and "$entry\\".StartsWith("$other\\", [StringComparison]::OrdinalIgnoreCase)) { $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545')) } }`,
      '  return $acl',
      '}',
      '# BEGIN MAIN',
    ].join('\n'));
    // points a worktree's link at a record; git hides the .git file, which Windows then opens for no plain write
    const point = (worktreeFolder: string, record: string): void => {
      rmSync(path.join(worktreeFolder, '.git'));
      writeFileSync(path.join(worktreeFolder, '.git'), `gitdir: ${record.replaceAll('\\', '/')}\n`);
    };

    it.skipIf(windowsOnly)('get no lock in a record another account owns, but in the user\'s own of the same folder, and stay as they are in a folder another account owns', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      await worktree(home, project, 'app-0a1b2c', 'y1');
      const f1 = await worktree(home, project, 'foreign-0a1b2c', 'f1');
      const gone = await repository(home, 'gone');
      const z1 = await worktree(home, gone, 'gone-0a1b2c', 'z1');
      rmSync(gone, { recursive: true, force: true });
      const evil = realpathSync.native(scratchDir('repair-evil-'));
      mkdirSync(path.join(evil, '.git'));
      writeFileSync(path.join(evil, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      for (const [id, folder] of [['x1', x1], ['z1', z1]] as const) {
        const record = path.join(evil, '.git', 'worktrees', id);
        mkdirSync(record, { recursive: true });
        for (const [name, content] of [['gitdir', `${folder.replaceAll('\\', '/')}/.git`], ['commondir', '../..'], ['HEAD', 'ref: refs/heads/evil']] as const) writeFileSync(path.join(record, name), `${content}\n`);
        point(folder, record);
      }
      const evilFiles = (): string[] => readdirSync(evil, { recursive: true }).map(String).sort().map((name) => (statSync(path.join(evil, name)).isFile() ? `${name}: ${readFileSync(path.join(evil, name), 'utf8')}` : name));
      const before = evilFiles();
      const link = readFileSync(path.join(f1, '.git'), 'utf8');
      const foreign = path.join(realpathSync.native(data), 'worktrees', 'foreign-0a1b2c');
      const { output, lines } = await run(home, [isolated(home), setup].join('\n'), {}, ownedByOthers(evil, foreign));
      const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
      expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
      expect(evilFiles()).toEqual(before);
      const real = realpathSync.native(project);
      expect(outcome.worktrees?.map((item) => [path.basename(item.to), item.project, item.state === 'review' ? item.cause : item.state]), output.stderr.toString('utf8')).toEqual([
        ['y1', real, 'reconnected'], ['f1', real, 'foreign'], ['x1', real, 'changed'], ['z1', evil, 'unlocked'],
      ]);
      const at = (folder: string, id: string): string => path.join(quarantineOf(home), 'worktrees', folder, id);
      expect(lockOf(project, 'x1')).toContain(`Damocles repair: this worktree moves to ${at('app-0a1b2c', 'x1')} `);
      expect(lockOf(project, 'f1')).toContain('run no git command in it');
      expect(lockOf(project, 'y1')).toBeUndefined();
      expect(readFileSync(path.join(at('foreign-0a1b2c', 'f1'), '.git'), 'utf8')).toBe(link);
      await git(home, project, 'worktree', 'prune');
      const reviewed = await runPowerShell(shell!, [isolated(home), reconnectWorktreeCommand(real, at('app-0a1b2c', 'x1'), path.join(real, '.git', 'worktrees', 'x1'))!].join('\n'));
      expect(reviewed.exit?.code, reviewed.stderr.toString('utf8')).toBe(0);
      expect(await statusOf(home, at('app-0a1b2c', 'x1'))).toBe(work('x1'));
      expect(evilFiles()).toEqual(before);
    });

    // the pass closes the grant before the worktrees are judged, so they are judged by what it found
    it.skipIf(windowsOnly)('leave a worktree with an entry another account could change before the pass foreign, its record naming the old place and locked, and reconnect one with a deleted account\'s', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      await worktree(home, project, 'app-0a1b2c', 'y1');
      const record = path.join(realpathSync.native(project), '.git', 'worktrees', 'x1', 'gitdir');
      const recorded = readFileSync(record, 'utf8');
      const { deleted } = await windowsAccounts(shell!);
      const { output, lines } = await run(home, [isolated(home), setup, icacls(path.join(x1, 'file'), '/grant "*S-1-5-32-545:M"'), grantSid(path.join(data, 'worktrees', 'app-0a1b2c', 'y1', 'file'), deleted, 'Modify')].join('\n'));
      const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
      expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true });
      expect(outcome.worktrees?.map((item) => [path.basename(item.to), item.state === 'review' ? item.cause : item.state])).toEqual([['y1', 'reconnected'], ['x1', 'foreign']]);
      expect(readFileSync(record, 'utf8')).toBe(recorded);
      expect(lockOf(project, 'x1')).toContain('run no git command in it');
      expect(lockOf(project, 'y1')).toBeUndefined();
    });

    // a handle opened on the top with a right to change its permissions outlives the move, so that account can still reach every worktree
    it.skipIf(windowsOnly)('leave every worktree foreign when another account could change the permissions of ~\\.damocles alone', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const record = path.join(realpathSync.native(project), '.git', 'worktrees', 'x1', 'gitdir');
      const recorded = readFileSync(record, 'utf8');
      const { output, lines } = await run(home, [isolated(home), setup, icacls(data, '/grant "*S-1-5-32-545:F"')].join('\n'));
      const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
      expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: true, heldOpen: true, worktrees: [{ state: 'review', cause: 'foreign' }] });
      expect(readFileSync(record, 'utf8')).toBe(recorded);
      expect(lockOf(project, 'x1')).toContain('run no git command in it');
    });

    it.skipIf(windowsOnly)('are reconnected whatever other roots the registry names, one on a drive that is not there or no path at all included, and with a path longer than 260 characters', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      const deep = path.join(x1, ...Array.from({ length: 5 }, () => 'd'.repeat(60)));
      mkdirSync(deep, { recursive: true });
      writeFileSync(path.join(deep, 'untracked'), '');
      const roots = [`${absentDrive()}gone`, '//a|b/c', project];
      writeFileSync(path.join(data, 'worktrees', 'registry.json'), JSON.stringify({ worktrees: roots.map((repositoryRoot, index) => ({ id: `r${index}`, repositoryRoot })) }));
      const { output, lines } = await run(home, [isolated(home), setup].join('\n'));
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, worktrees: [{ project: realpathSync.native(project), state: 'reconnected' }] });
    });

    it.skipIf(windowsOnly)('keep this machine\'s daemon lock fresh while each is looked through', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      // the lock is as old as a long look leaves it, and its age is read once the look ended
      const { output, lines } = await run(home, [isolated(home), setup].join('\n'), {}, (text) => swap(text, '# BEGIN MAIN', [
        '$ownLook = ${function:Test-DamoclesWorktreeClean}',
        'function Test-DamoclesWorktreeClean([string]$top, [string]$worktree) {',
        "  [IO.Directory]::SetLastWriteTime($script:DaemonLock, [DateTime]'2000-01-01')",
        '  $clean = & $ownLook $top $worktree',
        '  [Console]::Error.WriteLine("lock age $([int]((Get-Date) - [IO.Directory]::GetLastWriteTime($script:DaemonLock)).TotalSeconds)")',
        '  return $clean',
        '}',
        '# BEGIN MAIN',
      ].join('\n')));
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, worktrees: [{ state: 'reconnected' }] });
      expect(Number(/lock age (\d+)/.exec(output.stderr.toString('utf8'))?.[1])).toBeLessThanOrEqual(20);
    });

    it.skipIf(windowsOnly)('are locked in both of the user\'s records that name one, and left for the user to tell apart', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const copy = path.join(home, 'copy');
      cpSync(project, copy, { recursive: true });
      writeFileSync(path.join(data, 'worktrees', 'registry.json'), JSON.stringify({ worktrees: [{ id: 'x1', repositoryRoot: copy }] }));
      const { output, lines } = await run(home, [isolated(home), setup].join('\n'));
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject({ ok: true, worktrees: [{ project: realpathSync.native(project), state: 'review', cause: 'ambiguous' }] });
      for (const root of [project, copy]) expect(lockOf(root, 'x1'), root).toContain('another record names it too');
    });

    it.skipIf(windowsOnly)('reconnect with no git on PATH, and stay locked when the stage ends right after the move, so a prune leaves them and the command they get reconnects them', async () => {
      for (const kind of ['noGit', 'cut'] as const) {
        const { home, setup } = writeHome();
        const project = await repository(home, 'app');
        await worktree(home, project, 'app-0a1b2c', 'x1');
        const moved = "Send-DamoclesLine '{\"kind\":\"moved\"}'";
        const { output, lines } = kind === 'noGit'
          ? await run(home, [isolated(home), "$env:PATH = Join-Path $env:SystemRoot 'System32'", setup].join('\n'))
          : await run(home, [isolated(home), setup].join('\n'), {}, (text) => text.replace(moved, `${moved}\nexit 137`));
        const place = path.join(quarantineOf(home), 'worktrees', 'app-0a1b2c', 'x1');
        expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toMatchObject(kind === 'noGit'
          ? { ok: true, worktrees: [{ to: place, branch: 'damocles/x1', state: 'reconnected' }] }
          : { ok: false, worktrees: [{ to: place, branch: 'damocles/x1', state: 'review', cause: 'failed' }] });
        if (kind === 'cut') {
          expect(lockOf(project, 'x1')).toContain(`Damocles repair: this worktree moves to ${place} `);
          await git(home, project, 'worktree', 'prune');
          const reviewed = await runPowerShell(shell!, [isolated(home), reconnectWorktreeCommand(realpathSync.native(project), place)!].join('\n'));
          expect(reviewed.exit?.code, reviewed.stderr.toString('utf8')).toBe(0);
        }
        expect(lockOf(project, 'x1')).toBeUndefined();
        expect(await statusOf(home, place)).toBe(work('x1'));
      }
    });

    it.skipIf(windowsOnly)('stay locked in their record, which names the old place still, when another run moved them elsewhere, so a prune keeps them', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const record = path.join(project, '.git', 'worktrees', 'x1', 'gitdir');
      const recorded = readFileSync(record, 'utf8');
      const { output, lines } = await overtaken(home, [isolated(home), setup].join('\n'), MOVE_STEP, () => undefined);
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')).toEqual({ ok: true, already: true, left: [] });
      await git(home, project, 'worktree', 'prune');
      expect(readFileSync(record, 'utf8')).toBe(recorded);
      expect(lockOf(project, 'x1')).toContain('Damocles repair:');
    });

    // two repairs at once, each held at a point of its stage until the test lets it go on
    const points = (): { readonly hold: (name: string) => string; readonly reached: (name: string, stage: Promise<unknown>) => Promise<void>; readonly go: (name: string) => void } => {
      const folder = scratchDir('repair-points-');
      return {
        hold: (name) => `[IO.File]::WriteAllText('${path.join(folder, name)}', ''); while (-not (Test-Path -LiteralPath '${path.join(folder, `${name}-go`)}')) { Start-Sleep -Milliseconds 50 }`,
        reached: async (name, stage) => {
          const ended = stage.then(() => true);
          while (!existsSync(path.join(folder, name))) if (await Promise.race([ended, new Promise<false>((resolve) => setTimeout(() => resolve(false), 50))])) throw new Error(`the stage ended before ${name}`);
        },
        go: (name) => writeFileSync(path.join(folder, `${name}-go`), ''),
      };
    };
    const MOVE = `\ntry {\n${MOVE_STEP}`;
    const MOVED = "\nSend-DamoclesLine '{\"kind\":\"moved\"}'";
    const before = (anchor: string, wait: string) => (text: string): string => swap(text, anchor, `\n${wait}${anchor}`);
    const givesUp = (text: string): string => swap(text, MOVE_STEP, "  throw 'busy'");
    const saidBy = ({ output, lines }: Awaited<ReturnType<typeof run>>): readonly [RepairOutcome, string] => [repairOutcome(lines, output.exit?.code ?? null, 'win32'), output.stderr.toString('utf8')];
    // what a repair left in the record: its lock and anything git does not know
    const leftIn = (project: string, record: string): string[] => readdirSync(path.join(project, '.git', 'worktrees', record)).filter((name) => name === 'locked' || name.startsWith('.damocles'));

    it.skipIf(windowsOnly)('stay locked from the move of one run until it reconnected them, though another run gave up meanwhile, and lose the lock with the last one that gives up', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      const place = await worktree(home, project, 'app-0a1b2c', 'x1');
      const { hold, reached, go } = points();
      // killed once it locked them, so nobody relies on what it left
      const killed = await run(home, [isolated(home), setup].join('\n'), {}, (text) => swap(text, MOVE, `\nexit 137${MOVE}`));
      expect(killed.output.exit?.code, killed.output.stderr.toString('utf8')).toBe(137);
      expect(leftIn(project, 'x1')).toEqual(['locked']);
      const first = run(home, isolated(home), {}, (text) => givesUp(before(MOVE, hold('first'))(text)));
      await reached('first', first);
      const second = run(home, isolated(home), {}, (text) => givesUp(before(MOVE, hold('second'))(text)));
      await reached('second', second);
      go('first');
      const [gaveUp, log] = saidBy(await first);
      expect(gaveUp, log).toMatchObject({ ok: false, code: 'quarantineFailed' });
      expect(lockOf(project, 'x1')).toContain('Damocles repair:');
      go('second');
      const [gaveUpToo, logToo] = saidBy(await second);
      expect(gaveUpToo, logToo).toMatchObject({ ok: false, code: 'quarantineFailed' });
      expect(leftIn(project, 'x1')).toEqual([]);
      expect(await statusOf(home, place)).toBe(work('x1'));

      const third = run(home, isolated(home), {}, (text) => givesUp(before(MOVE, hold('third'))(text)));
      await reached('third', third);
      const mover = run(home, isolated(home), {}, (text) => before(MOVED, hold('moved'))(before(MOVE, hold('mover'))(text)));
      await reached('mover', mover);
      go('third');
      expect(saidBy(await third)[0]).toMatchObject({ ok: false, code: 'quarantineFailed' });
      go('mover');
      await reached('moved', mover);
      await git(home, project, 'worktree', 'prune');
      go('moved');
      const [moved, moverLog] = saidBy(await mover);
      expect(moved, moverLog).toMatchObject({ ok: true, worktrees: [{ state: 'reconnected' }] });
      expect(leftIn(project, 'x1')).toEqual([]);
      expect(await statusOf(home, path.join(quarantineOf(home), 'worktrees', 'app-0a1b2c', 'x1'))).toBe(work('x1'));
    });

    it.skipIf(windowsOnly)('stay locked for a run that claimed them after another one had decided to take its lock off, which does so only after the move', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const { hold, reached, go } = points();
      const decided = '\n        $aside = Join-Path $record ".damocles-$([Guid]::NewGuid().ToString(\'N\'))"\n';
      const slower = run(home, [isolated(home), setup].join('\n'), {}, (text) => givesUp(before(decided, hold('decided'))(text)));
      await reached('decided', slower);
      const mover = run(home, isolated(home), {}, before(MOVED, hold('moved')));
      await reached('moved', mover);
      go('decided');
      const [gaveUp, log] = saidBy(await slower);
      expect(gaveUp, log).toEqual({ ok: true, already: true, left: [] });
      await git(home, project, 'worktree', 'prune');
      expect(lockOf(project, 'x1')).toContain('Damocles repair:');
      go('moved');
      const [moved, moverLog] = saidBy(await mover);
      expect(moved, moverLog).toMatchObject({ ok: true, worktrees: [{ state: 'reconnected' }] });
      expect(leftIn(project, 'x1')).toEqual([]);
    });

    it.skipIf(windowsOnly)('keep no lock a run wrote only after another one had moved and reconnected them', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const { hold, reached, go } = points();
      const looked = '    if ((Get-DamoclesMovingWorktree $top $record) -ne $path) { return $false }';
      const slower = run(home, [isolated(home), setup].join('\n'), {}, (text) => swap(text, looked, `${looked}\n${hold('looked')}`));
      await reached('looked', slower);
      const [moved, log] = saidBy(await run(home, isolated(home)));
      expect(moved, log).toMatchObject({ ok: true, worktrees: [{ state: 'reconnected' }] });
      go('looked');
      const [already, slowerLog] = saidBy(await slower);
      expect(already, slowerLog).toEqual({ ok: true, already: true, left: [] });
      expect(leftIn(project, 'x1')).toEqual([]);
      await git(home, project, 'worktree', 'prune');
      expect(await statusOf(home, path.join(quarantineOf(home), 'worktrees', 'app-0a1b2c', 'x1'))).toBe(work('x1'));
    });

    // x1 has a second name for its .git, which makes it foreign, or the other run was killed right after it moved a clean one
    it.skipIf(windowsOnly).each(['foreign', 'killed'])('stay locked when another run moved them right after this one gave up on them still in place: %s', async (kind) => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      if (kind === 'foreign') linkSync(path.join(x1, '.git'), path.join(home, 'second-name'));
      const { hold, reached, go } = points();
      const slower = run(home, [isolated(home), setup].join('\n'), {}, (text) => givesUp(swap(text, '\n      Exit-DamoclesRecord ', `\n      ${hold('inPlace')}\n      Exit-DamoclesRecord `)));
      await reached('inPlace', slower);
      const mover = await run(home, isolated(home), {}, (text) => (kind === 'killed' ? swap(text, MOVED, `${MOVED}\nexit 137`) : text));
      const place = path.join(quarantineOf(home), 'worktrees', 'app-0a1b2c', 'x1');
      const [moved, moverLog] = saidBy(mover);
      expect(moved, moverLog).toMatchObject({ ok: kind === 'foreign', worktrees: [{ to: place, state: 'review', cause: kind === 'foreign' ? 'foreign' : 'failed' }] });
      go('inPlace');
      const [gaveUp, log] = saidBy(await slower);
      expect(gaveUp, log).toEqual({ ok: true, already: true, left: [] });
      expect(lockOf(project, 'x1'), log).toContain(kind === 'foreign' ? `Damocles repair: this worktree moves to ${place} ` : 'Damocles repair:');
      expect(leftIn(project, 'x1')).toEqual(['locked']);
      await git(home, project, 'worktree', 'prune');
      expect(await statusOf(home, place)).toBe(work('x1'));
    });

    it.skipIf(windowsOnly)('keep no lock of a run that planned the same quarantine in the same second and looked at them while another one moved them', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const { hold, reached, go } = points();
      const inOneSecond = (text: string): string => swap(text, "$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)", "$stamp = '20260714-143207'");
      const looks = '\n    if ($item.order -lt 3 -and -not (Test-DamoclesWorktreeClean ';
      const slower = run(home, [isolated(home), setup].join('\n'), {}, (text) => inOneSecond(swap(text, looks, `\n    ${hold('looks')}${looks}`)));
      await reached('looks', slower);
      const [moved, moverLog] = saidBy(await run(home, isolated(home), {}, inOneSecond));
      expect(moved, moverLog).toMatchObject({ ok: true, worktrees: [{ state: 'reconnected' }] });
      go('looks');
      const [already, log] = saidBy(await slower);
      expect(already, log).toEqual({ ok: true, already: true, left: [] });
      expect(leftIn(project, 'x1'), log).toEqual([]);
      expect(quarantinesIn(home)).toEqual(['.damocles-quarantine-20260714-143207-2']);
      await git(home, project, 'worktree', 'prune');
      expect(await statusOf(home, path.join(quarantineOf(home), 'worktrees', 'app-0a1b2c', 'x1'))).toBe(work('x1'));
    });

    // a virus scanner or an indexer opens the lock too, and may share no deletion or nothing at all
    it.skipIf(windowsOnly).each(['ReadWrite', 'None'])('lose the lock of a run that gives up though another program holds it for a moment and shares %s, this machine\'s daemon lock kept fresh', async (share) => {
      const home = realpathSync.native(scratchDir('repair-lock-held-'));
      const project = await repository(home, 'app');
      const place = await worktree(home, project, 'app-0a1b2c', 'x1');
      const record = path.join(project, '.git', 'worktrees', 'x1');
      const output = await runPowerShell(shell!, [
        ...WINDOWS_STDIO_SETUP,
        buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!,
        'Add-DamoclesType $PLAIN_FILE_SOURCE; Add-DamoclesType $ENTRIES_SOURCE',
        `$env:USERPROFILE = '${home}'; $top = '${path.join(home, '.damocles')}'; $script:Claims = @{}; $script:DaemonLock = 'held'; $script:Touched = 0`,
        `$script:Worktrees = @(New-DamoclesMovingWorktree 1 '${path.relative(path.join(home, '.damocles'), place)}' '${path.join(project, '.git')}' '${record}' 'failed')`,
        `if (-not (Lock-DamoclesRecord $top '${record}' $script:Worktrees[0].path "$WORKTREE_LOCK of this run")) { throw 'not locked' }`,
        'function Update-DamoclesDaemonLock([string]$lock) { $script:Touched++ }',
        `$held = [IO.File]::Open('${path.join(record, 'locked')}', 'Open', 'Read', '${share}')`,
        '$timer = [PowerShell]::Create().AddScript({ param($held) Start-Sleep -Milliseconds 1500; $held.Dispose() }).AddArgument($held); [void]$timer.BeginInvoke()',
        'Complete-DamoclesWorktrees $top "$top-quarantine-1" $false',
        '[Console]::Out.Write($script:Touched)',
      ].join('\n'));
      expect(leftIn(project, 'x1'), output.stderr.toString('utf8')).toEqual([]);
      // once for the worktree, then before each new try
      expect(Number(output.stdout.toString('utf8'))).toBeGreaterThan(2);
    });

    // a working folder in it, as a terminal's, is a handle that shares no delete, so Windows refuses the folder's rename
    const workingIn = (data: string): string => `[Environment]::CurrentDirectory = '${path.join(data, 'pi')}'`;
    const shortWait = (text: string): string => swap(text, '\n$MOVE_RETRY_S = 30\n', '\n$MOVE_RETRY_S = 1\n');

    // each run closes what it finds, so only what it noted tells the next one
    it.skipIf(windowsOnly).each([
      ['an entry in one', (_data: string, x1: string) => icacls(path.join(x1, 'file'), '/grant "*S-1-5-32-545:M"'), {}],
      ['the permissions of ~\\.damocles alone', (data: string) => icacls(data, '/grant "*S-1-5-32-545:F"'), { heldOpen: true }],
    ])('stay foreign on Try again when another account could change %s before a run that could not move the folder', async (_name, grant, told) => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      const record = path.join(project, '.git', 'worktrees', 'x1', 'gitdir');
      const recorded = readFileSync(record, 'utf8');
      const [failed, firstLog] = saidBy(await run(home, [isolated(home), setup, grant(data, x1), workingIn(data)].join('\n'), {}, shortWait));
      expect(failed, firstLog).toMatchObject({ ok: false, code: 'quarantineFailed', ...told });
      const [again, log] = saidBy(await run(home, isolated(home)));
      expect(again, log).toMatchObject({ ok: true, ...told, worktrees: [{ state: 'review', cause: 'foreign' }] });
      expect(readFileSync(record, 'utf8')).toBe(recorded);
      expect(lockOf(project, 'x1')).toContain('run no git command in it');
    });

    // where the server folder is no folder of the user's to hold the note, and no entry inside shows what the top did
    it.skipIf(windowsOnly)('are foreign after a run that was cut off right after it took other accounts\' rights off ~\\.damocles, whatever its server folder is', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      await worktree(home, project, 'app-0a1b2c', 'x1');
      const server = path.join(data, 'server');
      rmSync(server, { recursive: true });
      symlinkSync(scratchDir('repair-elsewhere-'), server, 'junction');
      const settles = '\n$serverHeld = Set-DamoclesServer $top $others';
      const cut = await run(home, [isolated(home), setup, icacls(data, '/grant "*S-1-5-32-545:F"')].join('\n'), {}, (text) => swap(text, settles, `\nexit 137${settles}`));
      expect(cut.output.exit?.code, cut.output.stderr.toString('utf8')).toBe(137);
      const [moved, log] = saidBy(await run(home, isolated(home)));
      expect(moved, log).toMatchObject({ ok: true, heldOpen: true, worktrees: [{ state: 'review', cause: 'foreign' }] });
    });

    it.skipIf(windowsOnly)('are foreign in a run that finds closed what another one beside it closed', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      const { hold, reached, go } = points();
      const closer = run(home, [isolated(home), setup, icacls(path.join(x1, 'file'), '/grant "*S-1-5-32-545:M"')].join('\n'), {}, before(MOVE, hold('closed')));
      await reached('closed', closer);
      const [moved, log] = saidBy(await run(home, isolated(home)));
      expect(moved, log).toMatchObject({ ok: true, worktrees: [{ state: 'review', cause: 'foreign' }] });
      go('closed');
      expect(saidBy(await closer)[0]).toEqual({ ok: true, already: true, left: [] });
      expect(lockOf(project, 'x1')).toContain('run no git command in it');
    });

    it.skipIf(windowsOnly)('are foreign when Make private closed what another account could change right before it said that this repair is needed', async () => {
      const { home, setup } = writeHome();
      const project = await repository(home, 'app');
      const x1 = await worktree(home, project, 'app-0a1b2c', 'x1');
      const read = await run(home, [isolated(home), setup, icacls(path.join(x1, 'file'), '/grant "*S-1-5-32-545:M"')].join('\n'), {}, () => unseen(buildWindowsPrivatize({ secrets: damoclesSecretEntries() })));
      expect(privatizeOutcome(read.lines, read.output.exit?.code ?? null), read.output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'needsFullRepair' });
      const [moved, log] = saidBy(await run(home, isolated(home)));
      expect(moved, log).toMatchObject({ ok: true, worktrees: [{ state: 'review', cause: 'foreign' }] });
    });

    it.skipIf(windowsOnly)('lose the repair\'s locks again when the folder could not be moved', async () => {
      const { home, data, setup } = writeHome();
      const project = await repository(home, 'app');
      const place = await worktree(home, project, 'app-0a1b2c', 'x1');
      const { output, lines } = await run(home, [isolated(home), setup, workingIn(data)].join('\n'), {}, shortWait);
      const outcome = repairOutcome(lines, output.exit?.code ?? null, 'win32');
      expect(outcome, output.stderr.toString('utf8')).toMatchObject({ ok: false, code: 'quarantineFailed' });
      expect(lines.some((line) => line.includes('"kind":"worktree"'))).toBe(true);
      expect(outcome).not.toHaveProperty('worktrees');
      expect(lockOf(project, 'x1')).toBeUndefined();
      expect(await statusOf(home, place)).toBe(work('x1'));
    });
  });

  // each names the junction's folder below ~\.damocles, from this machine's run folder key
  for (const [name, folderOf] of [['server folder', () => 'server'], ['run folder', (key: string) => `server\\run-${key}`], ['terminal hosts\' folder', (key: string) => `server\\run-${key}\\terminal-hosts`]] as const) {
    it.skipIf(windowsOnly)(`writes and deletes nothing through a junction where the ${name} goes`, async () => {
      const { home, data, setup } = writeHome();
      const elsewhere = scratchDir('repair-elsewhere-');
      for (const file of ['notes', 'daemon.pid', '77.json']) writeFileSync(path.join(elsewhere, file), '{"pid":999999}');
      const junction = path.join(data, folderOf(await machineRunKey()));
      rmSync(junction, { recursive: true, force: true });
      mkdirSync(path.dirname(junction), { recursive: true });
      symlinkSync(elsewhere, junction, 'junction');
      const { output, lines } = await run(home, setup);
      expect(readdirSync(elsewhere, { recursive: true }).map(String).sort(), output.stderr.toString('utf8')).toEqual(['77.json', 'daemon.pid', 'notes']);
      expect(repairOutcome(lines, output.exit?.code ?? null, 'win32')).toMatchObject({ ok: true });
    });
  }

  it.skipIf(windowsOnly)('reads only a plain file within its bound, and gives up one another program holds up with an oplock', async () => {
    const folder = scratchDir('repair-plain-');
    writeFileSync(path.join(folder, 'small'), 'gitdir: x\n');
    writeFileSync(path.join(folder, 'large'), 'x'.repeat(9000));
    const definitions = buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const holder = [
      "Add-Type -TypeDefinition @'",
      'using System; using System.Runtime.InteropServices; using System.Threading; using Microsoft.Win32.SafeHandles;',
      'public static class Holder {',
      '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);',
      '  [DllImport("kernel32.dll", SetLastError = true)] static extern unsafe bool DeviceIoControl(SafeFileHandle file, uint code, IntPtr input, uint inputLength, IntPtr output, uint outputLength, IntPtr returned, IntPtr overlapped);',
      '  // GENERIC_READ, every share mode, OPEN_EXISTING, FILE_FLAG_OVERLAPPED; FSCTL_REQUEST_BATCH_OPLOCK; ERROR_IO_PENDING once granted',
      '  public static object Hold(string path) {',
      '    SafeFileHandle file = CreateFileW(path, 0x80000000, 7, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);',
      '    IntPtr overlapped = Marshal.AllocHGlobal(64); for (int i = 0; i < 64; i++) Marshal.WriteByte(overlapped, i, 0);',
      '    if (DeviceIoControl(file, 0x00090008, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, overlapped) || Marshal.GetLastWin32Error() != 997) throw new Exception("no oplock: " + Marshal.GetLastWin32Error());',
      '    return file;',
      '  }',
      '}',
      "'@",
    ].join('\n').replace('static extern unsafe bool', 'static extern bool');
    const read = (name: string): string => `try { [Console]::Out.WriteLine('${name} ' + [Damocles.PlainFile]::Text('${path.join(folder, name)}', 8192).Trim()) } catch { [Console]::Out.WriteLine('${name} ' + $_.Exception.InnerException.GetType().Name) }`;
    const output = await runPowerShell(shell!, [definitions, 'Add-Type -TypeDefinition $PLAIN_FILE_SOURCE', holder, read('small'), read('large'), read('.'), read('missing'), `$held = [Holder]::Hold('${path.join(folder, 'small')}')`, read('small'), '[Environment]::Exit(0)'].join('\n'));
    expect(output.stdout.toString('utf8').split(/\r?\n/).filter(Boolean), output.stderr.toString('utf8')).toEqual(['small gitdir: x', 'large IOException', '. Win32Exception', 'missing Win32Exception', 'small TimeoutException']);
  });

  it.skipIf(windowsOnly)('computes the run key on the target as runKeyOf does from this machine\'s id', async () => {
    const definitions = buildWindowsRepair({ secrets: damoclesSecretEntries() }).split('# BEGIN MAIN')[0]!;
    const output = await runPowerShell(shell!, `${definitions}\n[Console]::Out.Write((Get-DamoclesRunKey))`);
    expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe(await machineRunKey());
  });
});
