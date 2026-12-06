import { spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as path from 'path';

/** Another process holds `file` open on Windows, sharing only `share`, until the returned function runs. */
async function holdOpen(file: string, share: 'Read' | 'None'): Promise<() => Promise<void>> {
  const script = `$f = [IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', '${share}'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(holder, 'exit');
  await new Promise<void>((resolve, reject) => {
    holder.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('held')) resolve();
    });
    void exited.then(([code]) => reject(new Error(`the holder exited with ${String(code)} before it held ${file}`)));
  });
  return async () => {
    holder.stdin.end('\n');
    await exited;
  };
}

/**
 * Makes `file` impossible to replace or delete until the returned function runs: on Windows another process holds it open sharing
 * `share`, elsewhere its folder is read-only.
 */
export async function holdAgainstChange(file: string, share: 'Read' | 'None' = 'Read'): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    fs.chmodSync(path.dirname(file), 0o555);
    return async () => fs.chmodSync(path.dirname(file), 0o755);
  }
  return holdOpen(file, share);
}

/** Makes `file` impossible to read until the returned function runs: on Windows another process holds it open sharing nothing, elsewhere its mode is 000. */
export async function holdAgainstReading(file: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o000);
    return async () => fs.chmodSync(file, 0o644);
  }
  return holdOpen(file, 'None');
}
