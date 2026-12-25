import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { runProcess, type SpawnSpec } from '../../process-launcher';
import { windowsSystemTool } from '../../system-tools';
import { startRecording } from '../recorder';

const launched: SpawnSpec[] = [];
vi.mock('../../process-launcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../process-launcher')>()),
  processLauncher: () => ({
    launch: (spec: SpawnSpec) => {
      launched.push(spec);
      throw new Error('not started by this test');
    },
  }),
}));

const temp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'recorder-open-temp-')));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe.runIf(process.platform === 'win32')('the Windows voice recorder', () => {
  // the script as the recorder passes it, up to its first use of the microphone
  it('compiles in a private folder below a temp folder every account may write to', { timeout: 60_000 }, async () => {
    const granted = await runProcess({ file: windowsSystemTool('icacls'), args: [temp, '/grant', '*S-1-1-0:(OI)(CI)F'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
    expect(granted.exit?.code).toBe(0);
    await expect(startRecording()).rejects.toThrow('not started by this test');
    const { file, args = [] } = launched[0]!;
    const script = args.at(-1)!;
    const compile = script.slice(0, script.indexOf('$sb = New-Object'));
    expect(compile).toContain('class WinMM');
    const seen = [
      'function Add-Type([string]$TypeDefinition) {',
      '  $acl = [IO.Directory]::GetAccessControl($env:TEMP)',
      '  $script:seen = "$(Split-Path -Parent $env:TEMP)|$($acl.AreAccessRulesProtected)"',
      '  Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition',
      '}',
    ].join('\n');
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !['TMP', 'TEMP', 'PSMODULEPATH'].includes(name.toUpperCase()))), TMP: temp, TEMP: temp };
    const { exit, stdout, stderr } = await runProcess({ file, args: [...args.slice(0, -1), `${seen}\n${compile}\n[Console]::Out.Write("$seen|$([WinMM].Name)|$env:TEMP")`], env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 50_000 });
    expect(exit?.code, stderr.toString('utf8')).toBe(0);
    expect(stdout.toString('utf8')).toBe(`${temp}|True|WinMM|${temp}`);
    expect(readdirSync(temp)).toEqual([]);
  });
});
