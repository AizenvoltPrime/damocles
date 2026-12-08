import { describe, expect, it, vi } from 'vitest';
import { loadPiAi, type PiAiModule } from '../pi-loader';
import { argumentProblemsText, piCheckedArguments } from '../tool-arguments';

vi.mock('../pi-loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-loader')>();
  return { ...actual, loadPiAi: vi.fn(actual.loadPiAi) };
});

const parameters = { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'number' } }, required: ['path'] };

describe('piCheckedArguments', () => {
  it("returns the input as pi coerces it, or each of pi's problems once at its path", async () => {
    expect(await piCheckedArguments({ name: 'read', parameters }, { path: 'a', limit: '5' })).toEqual({ input: { path: 'a', limit: 5 } });
    expect(await piCheckedArguments({ name: 'read', parameters }, { limit: 'many' })).toEqual({
      problems: [{ path: 'path', message: 'missing' }, { path: 'limit', message: 'expected number, got string' }],
    });
  });

  it("gives a compatibility shim's refusal as one root problem", async () => {
    const prepareArguments = () => {
      throw new Error('Read takes one path.');
    };
    expect(await piCheckedArguments({ name: 'read', parameters, prepareArguments }, { path: 'a' })).toEqual({ problems: [{ path: 'root', message: 'Read takes one path.' }] });
  });

  it('throws when pi-ai cannot be loaded', async () => {
    vi.mocked(loadPiAi).mockResolvedValueOnce(null);
    await expect(piCheckedArguments({ name: 'read', parameters }, { path: 'a' })).rejects.toThrow('pi-ai could not be loaded, so a tool input cannot be checked');
  });

  it("throws a failure that is not pi's ToolArgumentsError, even one worded as pi's", async () => {
    const piAi = (await loadPiAi())!;
    const worded = new Error('Validation failed for tool "read":\n  - limit: expected number, got string');
    vi.mocked(loadPiAi).mockResolvedValueOnce({ ...piAi, validateToolArguments: () => { throw worded; } } as PiAiModule);
    await expect(piCheckedArguments({ name: 'read', parameters }, { path: 'a' })).rejects.toBe(worded);
  });
});

describe('argumentProblemsText', () => {
  it('joins the problems, each as its path and message, a root problem as its message alone', () => {
    expect(argumentProblemsText([{ path: 'edits.0.oldText', message: 'missing' }, { path: 'limit', message: 'expected number, got string' }])).toBe('edits.0.oldText: missing; limit: expected number, got string');
    expect(argumentProblemsText([{ path: 'root', message: 'expected object, got string' }])).toBe('expected object, got string');
  });
});
