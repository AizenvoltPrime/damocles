import { spawn } from 'child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { launcherDesktopEntry, pointDesktopEntryAtLauncher } from '../electron-builder-linux.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// LinuxTargetHelper.computeDesktopEntry's output for linux.executableName damocles, the damocles protocol and the bundle types
const GENERATED = [
  '[Desktop Entry]',
  'Name=Damocles',
  'Exec=/opt/Damocles/damocles %U',
  'Terminal=false',
  'Type=Application',
  'Icon=damocles',
  'StartupWMClass=Damocles',
  'Comment=An agentic development environment (ADE) for Windows, macOS and Linux, also available as a VS Code extension. Chat with Claude, GPT and other models, approve diffs, rewind checkpoints, and use persistent memory, subagents, teams and MCP, powered by the Pi agent runtime.',
  'MimeType=application/x-damocles-artifact;application/x-damocles-design;x-scheme-handler/damocles;',
  'Categories=Development;',
  '',
].join('\n');

describe('the deb\'s and rpm\'s .desktop file', () => {
  it('runs the launcher in place of the binary and keeps every other key, %U included', () => {
    expect(launcherDesktopEntry(GENERATED)).toBe(GENERATED.replace('Exec=/opt/Damocles/damocles %U', 'Exec=/opt/Damocles/resources/linux/damocles-launcher %U'));
  });

  it('fails the build when electron-builder\'s Exec is not the binary, so the package never ships a menu entry that skips the launcher', () => {
    expect(() => launcherDesktopEntry(GENERATED.replace('/opt/Damocles/damocles %U', '/opt/Damocles/damocles-app %U'))).toThrow('found Exec=/opt/Damocles/damocles-app %U');
    expect(() => launcherDesktopEntry(GENERATED.replace('Exec=/opt/Damocles/damocles %U\n', ''))).toThrow('found none');
    expect(() => launcherDesktopEntry(`${GENERATED}\n[Desktop Action new]\nExec=/opt/Damocles/damocles --new\n`)).toThrow('expected one Exec');
  });

  // FpmTarget's payload: its fpm arguments, which map the unpacked app onto the install directory, and the .desktop file it wrote
  function fpmPayload(launcherMode: number | undefined): { desktopFile: string; launcher: string; options: [string[], string] } {
    const dir = mkdtempSync(join(tmpdir(), 'electron-builder-linux-'));
    tempDirs.push(dir);
    const appOutDir = join(dir, 'linux-unpacked');
    const launcher = join(appOutDir, 'resources', 'linux', 'damocles-launcher');
    mkdirSync(dirname(launcher), { recursive: true });
    if (launcherMode !== undefined) {
      writeFileSync(launcher, '#!/bin/sh\n');
      chmodSync(launcher, launcherMode);
    }
    const desktopFile = join(dir, 'Damocles.desktop');
    writeFileSync(desktopFile, GENERATED);
    const args = ['--architecture', 'amd64', `${appOutDir}/=/opt/Damocles`, `${join(dir, 'icon.png')}=/usr/share/icons/hicolor/512x512/apps/damocles.png`, `${desktopFile}=/usr/share/applications/damocles.desktop`];
    return { desktopFile, launcher, options: [args, desktopFile] };
  }

  // Windows keeps no exec bit, so the hook's mode check can only pass on POSIX
  it.skipIf(process.platform === 'win32')('rewrites the .desktop file FpmTarget hands the packager hook and lets the build go on', async () => {
    const { desktopFile, options } = fpmPayload(0o755);
    await expect(pointDesktopEntryAtLauncher(options)).resolves.toBe(false);
    expect(readFileSync(desktopFile, 'utf8')).toBe(launcherDesktopEntry(GENERATED));
  });

  // electron-builder only logs a missing extraResources source, so a desktop build older than the launcher would pack without it
  it('fails the build when the unpacked app holds no launcher of mode 0755, leaving the .desktop file as it was', async () => {
    const missing = fpmPayload(undefined);
    await expect(pointDesktopEntryAtLauncher(missing.options)).rejects.toThrow(`${missing.launcher} is missing`);
    const notExecutable = fpmPayload(0o644);
    await expect(pointDesktopEntryAtLauncher(notExecutable.options)).rejects.toThrow(`${notExecutable.launcher} is not a regular file of mode 0755`);
    const directory = fpmPayload(undefined);
    mkdirSync(directory.launcher);
    await expect(pointDesktopEntryAtLauncher(directory.options)).rejects.toThrow(`${directory.launcher} is not a regular file of mode 0755`);
    for (const { desktopFile } of [missing, notExecutable, directory]) expect(readFileSync(desktopFile, 'utf8')).toBe(GENERATED);
    const unmapped = fpmPayload(0o755);
    await expect(pointDesktopEntryAtLauncher([unmapped.options[0].filter((arg) => !arg.endsWith('=/opt/Damocles')), unmapped.desktopFile])).rejects.toThrow('fpm arguments map no app directory onto /opt/Damocles');
  });

  it('refuses the payload of every other target, so a changed electron-builder fails the build', async () => {
    await expect(pointDesktopEntryAtLauncher({ snap: {} })).rejects.toThrow('without the deb or rpm .desktop file');
    await expect(pointDesktopEntryAtLauncher({ desktop: '[Desktop Entry]\n', desktopFileName: 'damocles.desktop' })).rejects.toThrow('without the deb or rpm .desktop file');
    // NsisTarget passes [defines, commands], an array like FpmTarget's
    await expect(pointDesktopEntryAtLauncher([{ APP_ID: 'com.damocles.app' }, { OutFile: '"Damocles Setup.exe"' }])).rejects.toThrow('without the deb or rpm .desktop file');
  });
});

// Needs a POSIX sh and exec bits; the ubuntu-latest Vitest runs of pr.yml and release.yml's verify job run it.
describe.skipIf(process.platform === 'win32')('resources/linux/damocles-launcher', () => {
  function install(): string {
    const app = mkdtempSync(join(tmpdir(), 'damocles-launcher-'));
    tempDirs.push(app);
    mkdirSync(join(app, 'resources', 'linux'), { recursive: true });
    const launcher = join(app, 'resources', 'linux', 'damocles-launcher');
    copyFileSync(new URL('../../resources/linux/damocles-launcher', import.meta.url), launcher);
    chmodSync(launcher, 0o755);
    // prints its pid, then one argument per line
    const binary = join(app, 'damocles');
    writeFileSync(binary, '#!/bin/sh\necho "$$"\nfor arg in "$@"; do printf \'%s\\n\' "$arg"; done\n');
    chmodSync(binary, 0o755);
    return launcher;
  }

  // the arguments the binary got, checking it runs in the launcher's own process
  async function run(launcher: string, args: string[], env: NodeJS.ProcessEnv): Promise<string[]> {
    const child = spawn(launcher, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => (out += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code).toBe(0);
    const [pid, ...lines] = out.split('\n').slice(0, -1);
    expect(Number(pid)).toBe(child.pid);
    return lines;
  }

  it('execs the binary beside its resources with the XWayland switch only while DISPLAY names an X server, the arguments kept as given', async () => {
    const launcher = install();
    const args = ['damocles://open?x=1 2', '', '/tmp/a b.damocles-design'];
    const base = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    expect(await run(launcher, args, { ...base, DISPLAY: ':0' })).toEqual(['--ozone-platform=x11', ...args]);
    expect(await run(launcher, args, base)).toEqual(args);
    expect(await run(launcher, args, { ...base, DISPLAY: '' })).toEqual(args);
  });
});
