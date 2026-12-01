import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UserModelsStore } from '../definitions-store';

const made: string[] = [];

function agentDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-shown-')));
  made.push(dir);
  return dir;
}

const store = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => ['openai-completions'] });
const sidecarPath = (dir: string) => path.join(dir, 'models.damocles.json');
const readSidecar = (dir: string) => JSON.parse(fs.readFileSync(sidecarPath(dir), 'utf8')) as Record<string, Record<string, unknown>>;

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the sidecar's shown selection", () => {
  it('saves a selection under the provider id, and the applied state reads it', async () => {
    const dir = agentDir();
    const applied = await store(dir).setShown('groq', ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b']);
    expect(readSidecar(dir)['shown']).toEqual({ groq: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b'] });
    expect(applied.sidecar!.shown['groq']).toEqual(['llama-3.3-70b-versatile', 'openai/gpt-oss-120b']);
  });

  it('removes the entry when the selection is empty', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.setShown('groq', ['llama-3.3-70b-versatile']);
    await models.setShown('mistral', ['mistral-large-latest']);
    const applied = await models.setShown('groq', []);
    expect(readSidecar(dir)['shown']).toEqual({ 'mistral': ['mistral-large-latest'] });
    expect(Object.hasOwn(applied.sidecar!.shown, 'groq')).toBe(false);
  });

  // the write is the store's locked read-modify-write, so what another process wrote since stays
  it("keeps another process's providers, selections and routes", async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.setShown('groq', ['llama-3.3-70b-versatile']);
    const other = readSidecar(dir);
    other['shown'] = { ...other['shown'], openrouter: ['anthropic/claude-sonnet-4.5'] };
    other['routes'] = { openai: { baseUrl: 'https://gateway.example/v1' } };
    other['providers'] = { lmstudio: { location: { kind: 'direct' }, baseUrlAtWrite: 'http://127.0.0.1:1234/v1', preset: 'lmstudio', secretHeaderNames: [], keyless: true, toolCalling: {} } };
    fs.writeFileSync(sidecarPath(dir), JSON.stringify(other));
    await models.setShown('cerebras', ['gpt-oss-120b']);
    const sidecar = readSidecar(dir);
    expect(sidecar['shown']).toEqual({ groq: ['llama-3.3-70b-versatile'], openrouter: ['anthropic/claude-sonnet-4.5'], cerebras: ['gpt-oss-120b'] });
    expect(sidecar['routes']).toEqual({ openai: { baseUrl: 'https://gateway.example/v1' } });
    expect(Object.keys(sidecar['providers']!)).toEqual(['lmstudio']);
  });

  it('lands two saves made at once', async () => {
    const dir = agentDir();
    const models = store(dir);
    await Promise.all([models.setShown('groq', ['a']), store(dir).setShown('mistral', ['b'])]);
    expect(readSidecar(dir)['shown']).toEqual(expect.objectContaining({ groq: ['a'], mistral: ['b'] }));
  });

  it('takes a provider id that names an object prototype key as plain data', async () => {
    const dir = agentDir();
    const applied = await store(dir).setShown('__proto__', ['x']);
    expect(Object.hasOwn(applied.sidecar!.shown, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});
