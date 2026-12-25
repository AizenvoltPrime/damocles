// Which authorized_keys lines Remove Damocles server takes out: the removal stages' own matcher in a real sh (Git for Windows'
// gawk on Windows), busybox's awk in an Alpine container, and a real PowerShell, against the lines the daemon's parseKeyLine
// (daemon/authorized-keys.ts) reads as holding a given key.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runProcess, type RunOutput } from '../../../../core/process-launcher';
import { findOnAbsolutePathAsync, windowsSystemTool } from '../../../../core/system-tools';
import { ADMINISTRATORS_SID, csvSids } from '../../../daemon/authorized-keys';
import { buildPosixRemoval, buildWindowsRemoval, type RemovalParameters } from '../remove-server';
import { powerShell, runPowerShell, runSh, scratchDir, shellPath } from '../bootstrap/__tests__/shells';

const RUN_KEY = '0123456789abcdef';
// pinned as scripts/server-targets.ts ALPINE_TARGET_IMAGE pins it
const ALPINE = 'alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a';
const blob = (fill: string): string => `AAAAC3NzaC1lZDI1NTE5AAAAI${fill.repeat(43)}`;
// the record's own key, the shared key it installed before, its earlier own key, and another record's own key on the account
const OWN = `ssh-ed25519 ${blob('A')}`;
const SHARED = `ssh-ed25519 ${blob('S')}`;
const OLD = `ssh-ed25519 ${blob('O')}`;
const NEIGHBOUR = `ssh-ed25519 ${blob('B')}`;

type Line = readonly [text: string, end: '\n' | '\r\n' | '', kept: boolean];

// Every line as bytes (latin1 keeps \xff a single byte), in file order; the last one has no line break.
const AUTHORIZED: readonly Line[] = [
  [`# ${OWN} the old one`, '\n', true],
  [`${OWN} damocles@laptop`, '\r\n', false],
  [`command="echo ${OWN} done",no-pty ${NEIGHBOUR} damocles@desk`, '\n', true],
  [`no-pty,from="a b" ${OWN} c`, '\n', false],
  [`${NEIGHBOUR} note ${OWN}`, '\r\n', true],
  ['ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 admin@desk', '\n', true],
  [`command="say \\"hi there\\"",no-pty ${OWN} escaped`, '\n', false],
  // the escaped quote keeps the quoted value open, so the key after it is no key
  [`command="a \\" ${OWN} b" ${NEIGHBOUR} quoted`, '\n', true],
  // a backslash escapes only a double quote, as sshd reads options: a\\"b closes after b, and a\\" keeps the value open
  [`command="a\\\\"b" ${OWN} backslash`, '\n', false],
  [`command="a\\\\" ${OWN} " ${NEIGHBOUR} second`, '\r\n', true],
  [`command="a\\\\" ${OWN} "`, '\n', true],
  [`no-pty\\" ${OLD} outside`, '\n', false],
  [`ssh-ed25519 ${blob('a')} lower`, '\n', true],
  // sshd 7.6 and older also take the ED25519 short name in any case; no sshd takes another case of ssh-ed25519
  [`ed25519 ${blob('A')} short`, '\n', false],
  [`no-pty Ed25519 ${blob('S')} short`, '\r\n', false],
  [`SSH-ED25519 ${blob('A')} upper`, '\n', true],
  [`${OLD} damocles@laptop`, '\r\n', false],
  [`ssh-ed25519 ${blob('O').slice(0, -1)} prefix`, '\n', true],
  [`${OWN}AB longer`, '\n', true],
  // a certificate's or a security key's line holds another key type; sshd rejects a line whose quote never closes
  [`ssh-ed25519-cert-v01@openssh.com ${blob('A')} c`, '\n', true],
  [`sk-ssh-ed25519@openssh.com ${blob('A')} c`, '\n', true],
  [`command="x ${OWN}`, '\n', true],
  ['', '\n', true],
  [`\t ${OWN}\tdamocles@tab  `, '\n', false],
  [`  # ${SHARED}`, '\r\n', true],
  [`${SHARED} damocles@laptop`, '\n', false],
  ['# caf\xc3\xa9 \xff\xfe', '\n', true],
  [OWN, '\n', false],
  [`${NEIGHBOUR} damocles@laptop`, '\n', true],
  ['# the end', '', true],
];

const bytes = (lines: readonly Line[]): Buffer => Buffer.from(lines.map(([text, end]) => `${text}${end}`).join(''), 'latin1');
const kept = (lines: readonly Line[]): Buffer => bytes(lines.filter(([, , keep]) => keep));

// the other record's key, then this record's own one with no final line break
const TWO_RECORDS = Buffer.from(`${NEIGHBOUR} damocles@laptop\n${OWN} damocles@laptop`, 'latin1');

const lines = (output: RunOutput): unknown[] => output.stdout.toString('utf8').split(/\r?\n/).flatMap((line) => {
  const at = line.indexOf('@@DAMOCLES ');
  return at < 0 ? [] : [JSON.parse(line.slice(at + '@@DAMOCLES '.length)) as unknown];
});

const REMOVED = { kind: 'removed' };
const KEY_NOT_FOUND = { kind: 'notice', code: 'keyNotFound', params: {} };

function keysFile(home: string, name: string, content: Buffer): string {
  const file = path.join(home, '.ssh', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

describe('the POSIX removal stage\'s key lines in a real sh', { timeout: 120_000 }, () => {
  // Git for Windows' gawk reads files in text mode, dropping each CR, as no POSIX target's awk does (platform-detect.ts: MSYS is
  // no target)
  const binary = process.platform === 'win32' ? 'awk() { command awk -v BINMODE=3 "$@"; }\n' : '';
  const run = (home: string, params: RemovalParameters): Promise<RunOutput> => runSh(`HOME='${shellPath(home)}'\n${binary}${buildPosixRemoval(params)}`);

  it('takes out every line holding a given key\'s type and blob as sshd reads it, and keeps every other line byte for byte', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', bytes(AUTHORIZED));
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: shellPath(file) }, { entry: SHARED, file: shellPath(file) }, { entry: OLD, file: shellPath(file) }], disableLinger: false });
    expect(lines(output), output.stderr.toString('utf8')).toEqual([REMOVED]);
    expect(readFileSync(file).toString('latin1')).toBe(kept(AUTHORIZED).toString('latin1'));
  });

  it('keeps another record\'s key when it removes this record\'s own one', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', TWO_RECORDS);
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: shellPath(file) }], disableLinger: false });
    expect(lines(output)).toEqual([REMOVED]);
    expect(readFileSync(file, 'latin1')).toBe(`${NEIGHBOUR} damocles@laptop\n`);
  });

  it('takes each key from its own file', async () => {
    const home = scratchDir('remove-keys-');
    const own = keysFile(home, 'authorized_keys', Buffer.from(`${OWN} damocles@laptop\n${NEIGHBOUR} x\n`));
    const shared = keysFile(home, 'authorized_keys2', Buffer.from(`${NEIGHBOUR} x\n${SHARED} damocles@laptop\n`));
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: shellPath(own) }, { entry: SHARED, file: shellPath(shared) }], disableLinger: false });
    expect(lines(output)).toEqual([REMOVED]);
    expect(readFileSync(own, 'utf8')).toBe(`${NEIGHBOUR} x\n`);
    expect(readFileSync(shared, 'utf8')).toBe(`${NEIGHBOUR} x\n`);
  });

  it('says keyNotFound once when a key\'s line or file is missing, and still takes out the other keys\' lines', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', Buffer.from(`# ${SHARED}\n${OWN} damocles@laptop\n${OLD} damocles@laptop\n`));
    const partly = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: shellPath(file) }, { entry: SHARED, file: shellPath(file) }, { entry: OLD, file: shellPath(file) }], disableLinger: false });
    expect(lines(partly)).toEqual([KEY_NOT_FOUND, REMOVED]);
    expect(readFileSync(file, 'utf8')).toBe(`# ${SHARED}\n`);
    const missing = shellPath(path.join(home, '.ssh', 'missing'));
    const neither = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: missing }, { entry: SHARED, file: missing }], disableLinger: false });
    expect(lines(neither)).toEqual([KEY_NOT_FOUND, REMOVED]);
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(`# ${SHARED}\n`);
    const gone = await run(home, { runKey: RUN_KEY, keys: [{ entry: OLD, file: shellPath(file) }], disableLinger: false });
    expect(lines(gone)).toEqual([KEY_NOT_FOUND, REMOVED]);
  });

  it('takes a line whose install never answered from the file the daemon installs into, and says nothing when it is not there', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', Buffer.from(`${OWN} damocles@laptop\n${NEIGHBOUR} x\n`));
    const params: RemovalParameters = { runKey: RUN_KEY, keys: [{ entry: OWN }, { entry: SHARED }], disableLinger: false };
    for (let ran = 0; ran < 2; ran++) {
      expect(lines(await run(home, params))).toEqual([REMOVED]);
      expect(readFileSync(file, 'utf8')).toBe(`${NEIGHBOUR} x\n`);
    }
  });

  it('misses no key when the file it finds itself is the one another line of the same key names', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', Buffer.from(`${OWN} damocles@laptop\n${NEIGHBOUR} x\n`));
    expect(lines(await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN }, { entry: OWN, file: shellPath(file) }], disableLinger: false }))).toEqual([REMOVED]);
    expect(readFileSync(file, 'utf8')).toBe(`${NEIGHBOUR} x\n`);
  });
});

describe('the POSIX removal stage\'s key lines in busybox', { timeout: 200_000 }, async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const linuxDocker = docker !== undefined && (await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 })).stdout.toString('utf8').trim() === 'linux';

  it.skipIf(!linuxDocker)('matches as the daemon does with busybox awk, keeps every other line byte for byte, and keeps the file\'s inode, mode and owner (needs Docker with Linux containers)', async () => {
    const keys = '/root/.ssh/authorized_keys';
    const script = [
      'HOME=/root; mkdir -p /root/.ssh',
      `printf '%s' '${bytes(AUTHORIZED).toString('base64')}' | base64 -d > ${keys}`,
      `printf '%s' '${TWO_RECORDS.toString('base64')}' | base64 -d > ${keys}2`,
      `chmod 640 ${keys}; chown 1:1 ${keys}; printf 'before=%s\\n' "$(stat -c '%i %a %u:%g' ${keys})"`,
      `( ${buildPosixRemoval({ runKey: RUN_KEY, keys: [{ entry: OWN, file: keys }, { entry: SHARED, file: keys }, { entry: OLD, file: keys }], disableLinger: false })}\n)`,
      `printf 'after=%s\\n' "$(stat -c '%i %a %u:%g' ${keys})"`,
      `printf 'awk=%s\\n' "$(readlink -f "$(command -v awk)")"`,
      `printf 'kept=%s\\n' "$(base64 ${keys} | tr -d '\\n')"`,
      `( ${buildPosixRemoval({ runKey: RUN_KEY, keys: [{ entry: OWN, file: `${keys}2` }], disableLinger: false })}\n)`,
      `printf 'two=%s\\n' "$(base64 ${keys}2 | tr -d '\\n')"`,
    ].join('\n');
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 180_000 });
    const text = output.stdout.toString('utf8');
    expect(lines(output), output.stderr.toString('utf8')).toEqual([REMOVED, REMOVED]);
    expect(text).toContain('awk=/bin/busybox');
    // rewritten in place: the same inode, mode and owner
    const before = /^before=(.*)$/m.exec(text)?.[1];
    expect(before).toMatch(/^\d+ 640 1:1$/);
    expect(/^after=(.*)$/m.exec(text)?.[1]).toBe(before);
    expect(Buffer.from(/^kept=(.*)$/m.exec(text)?.[1] ?? '', 'base64').toString('latin1')).toBe(kept(AUTHORIZED).toString('latin1'));
    expect(Buffer.from(/^two=(.*)$/m.exec(text)?.[1] ?? '', 'base64').toString('latin1')).toBe(`${NEIGHBOUR} damocles@laptop\n`);
  }, 200_000);
});

describe('the Windows removal stage\'s key lines in a real PowerShell', { timeout: 120_000 }, async () => {
  const shell = await powerShell();
  const run = (home: string, params: RemovalParameters): Promise<RunOutput> => runPowerShell(shell!, [
    '$DamoclesOut = [Console]::OpenStandardOutput()',
    `$env:USERPROFILE = '${home}'`,
    "$env:USERNAME = 'dev'",
    buildWindowsRemoval(params),
    '',
  ].join('\n'));

  it.skipIf(shell === undefined)('takes out every line holding a given key\'s type and blob as sshd reads it, and keeps every other line byte for byte', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', bytes(AUTHORIZED));
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file }, { entry: SHARED, file }, { entry: OLD, file }], disableLinger: false });
    expect(lines(output), output.stderr.toString('utf8')).toEqual([REMOVED]);
    expect(readFileSync(file).toString('latin1')).toBe(kept(AUTHORIZED).toString('latin1'));
  });

  it.skipIf(shell === undefined)('keeps another record\'s key when it removes this record\'s own one', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', TWO_RECORDS);
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file }], disableLinger: false });
    expect(lines(output)).toEqual([REMOVED]);
    expect(readFileSync(file, 'latin1')).toBe(`${NEIGHBOUR} damocles@laptop\n`);
  });

  it.skipIf(shell === undefined)('takes each key from its own file', async () => {
    const home = scratchDir('remove-keys-');
    const own = keysFile(home, 'authorized_keys', Buffer.from(`${OWN} damocles@laptop\r\n${NEIGHBOUR} x\r\n`));
    const shared = keysFile(home, 'administrators_authorized_keys', Buffer.from(`${NEIGHBOUR} x\r\n${SHARED} damocles@laptop\r\n`));
    const output = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: own }, { entry: SHARED, file: shared }], disableLinger: false });
    expect(lines(output)).toEqual([REMOVED]);
    expect(readFileSync(own, 'utf8')).toBe(`${NEIGHBOUR} x\r\n`);
    expect(readFileSync(shared, 'utf8')).toBe(`${NEIGHBOUR} x\r\n`);
  });

  it.skipIf(shell === undefined)('says keyNotFound once when a key\'s line or file is missing, and still takes out the other keys\' lines', async () => {
    const home = scratchDir('remove-keys-');
    const file = keysFile(home, 'authorized_keys', Buffer.from(`# ${SHARED}\r\n${OWN} damocles@laptop\r\n${OLD} damocles@laptop\r\n`));
    const partly = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file }, { entry: SHARED, file }, { entry: OLD, file }], disableLinger: false });
    expect(lines(partly)).toEqual([KEY_NOT_FOUND, REMOVED]);
    expect(readFileSync(file, 'utf8')).toBe(`# ${SHARED}\r\n`);
    const missing = path.join(home, '.ssh', 'missing');
    const neither = await run(home, { runKey: RUN_KEY, keys: [{ entry: OWN, file: missing }, { entry: SHARED, file: missing }], disableLinger: false });
    expect(lines(neither)).toEqual([KEY_NOT_FOUND, REMOVED]);
    expect(existsSync(missing)).toBe(false);
    const gone = await run(home, { runKey: RUN_KEY, keys: [{ entry: OLD, file }], disableLinger: false });
    expect(lines(gone)).toEqual([KEY_NOT_FOUND, REMOVED]);
  });

  const asked = "& (Join-Path $env:SystemRoot 'System32\\whoami.exe') /groups /fo csv /nh";

  // Runs the stage with `groups` in place of its whoami call, for a key both files hold, and expects it gone from one alone.
  const expectTakenByGroups = async (groups: string, admin: boolean): Promise<void> => {
    const home = scratchDir('remove-keys-');
    const content = Buffer.from(`${OWN} damocles@laptop\r\n${NEIGHBOUR} x\r\n`);
    const user = keysFile(home, 'authorized_keys', content);
    const admins = path.join(home, 'ProgramData', 'ssh', 'administrators_authorized_keys');
    mkdirSync(path.dirname(admins), { recursive: true });
    writeFileSync(admins, content);
    const script = buildWindowsRemoval({ runKey: RUN_KEY, keys: [{ entry: OWN }], disableLinger: false });
    expect(script).toContain(asked);
    const output = await runPowerShell(shell!, ['$DamoclesOut = [Console]::OpenStandardOutput()', `$env:USERPROFILE = '${home}'`, `$env:ProgramData = '${path.join(home, 'ProgramData')}'`, "$env:USERNAME = 'dev'", script.replace(asked, () => groups), ''].join('\n'));
    expect(lines(output), output.stderr.toString('utf8')).toEqual([REMOVED]);
    expect([user, admins].map((file) => readFileSync(file, 'utf8').includes(OWN)), groups).toEqual([admin, !admin]);
  };

  it.skipIf(shell === undefined || process.platform !== 'win32')('takes a line whose install never answered from the file the daemon picks by the real whoami\'s groups', async () => {
    const real = await runProcess({ file: windowsSystemTool('whoami', process.env), args: ['/groups', '/fo', 'csv', '/nh'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
    await expectTakenByGroups(asked, csvSids(real.stdout.toString('utf8')).includes(ADMINISTRATORS_SID));
  });

  it.skipIf(shell === undefined)('takes a line whose install never answered from the administrators\' file when whoami names their group, else from the user\'s own', async () => {
    const cases: ReadonlyArray<readonly [groups: string, admin: boolean]> = [
      [`'"BUILTIN\\Administrators","Alias","${ADMINISTRATORS_SID}","Enabled group"'`, true],
      ['\'"Everyone","Well-known group","S-1-1-0","Enabled group"\'', false],
    ];
    for (const [groups, admin] of cases) await expectTakenByGroups(groups, admin);
  });

  it.skipIf(shell === undefined)('fails with keyFile, editing neither file, when whoami names no groups', async () => {
    const everyone = '"Everyone","Well-known group","S-1-1-0","Enabled group"';
    for (const groups of ['@()', '& $env:ComSpec /d /c exit 1', `& $env:ComSpec /d /c 'echo ${everyone}& exit 1'`, "& (Join-Path $env:SystemRoot 'System32\\no-such-tool.exe')"]) {
      const home = scratchDir('remove-keys-');
      const content = `${OWN} damocles@laptop\r\n${NEIGHBOUR} x\r\n`;
      const user = keysFile(home, 'authorized_keys', Buffer.from(content));
      const admins = path.join(home, 'ProgramData', 'ssh', 'administrators_authorized_keys');
      mkdirSync(path.dirname(admins), { recursive: true });
      writeFileSync(admins, content);
      const script = buildWindowsRemoval({ runKey: RUN_KEY, keys: [{ entry: OWN }], disableLinger: false });
      expect(script).toContain(asked);
      const output = await runPowerShell(shell!, ['$DamoclesOut = [Console]::OpenStandardOutput()', `$env:USERPROFILE = '${home}'`, `$env:ProgramData = '${path.join(home, 'ProgramData')}'`, "$env:USERNAME = 'dev'", script.replace(asked, () => groups), ''].join('\n'));
      expect(lines(output), groups).toEqual([{ kind: 'fail', code: 'stageFailed', params: { code: 'keyFile' } }]);
      expect([user, admins].map((file) => readFileSync(file, 'utf8')), groups).toEqual([content, content]);
      expect(output.stderr.toString('utf8'), groups).toContain('whoami');
    }
  });
});
