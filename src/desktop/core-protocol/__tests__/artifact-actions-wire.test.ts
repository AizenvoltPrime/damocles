import { describe, expect, it } from 'vitest';
import { INVALID } from '../schema';
import { CORE_TO_MAIN, MAIN_TO_CORE } from '../messages';

const ARTIFACT = '0190a0b1-0000-7000-8000-000000000711.board';
const base = { panelId: 'panel-1', artifactId: ARTIFACT };

describe("a page's actions on the wire", () => {
  it('artifacts.sendToChat carries text of at most 16 KiB of UTF-8 and answers sent, composer or refused', () => {
    const send = MAIN_TO_CORE.requests['artifacts.sendToChat'];
    expect(send.params({ ...base, text: 'x'.repeat(16 * 1024) })).toEqual({ ...base, text: 'x'.repeat(16 * 1024) });
    expect(send.params({ ...base, text: 'x'.repeat(16 * 1024 + 1) })).toBe(INVALID);
    expect(send.params({ ...base, text: 'é'.repeat(8 * 1024 + 1) })).toBe(INVALID);
    expect(send.params({ ...base, artifactId: '../x', text: 'x' })).toBe(INVALID);
    for (const answer of ['sent', 'composer', 'refused']) expect(send.result(answer)).toBe(answer);
    expect(send.result('queued')).toBe(INVALID);
  });

  it('artifacts.openFile carries a non-empty path of at most 4096 characters and a line from 1 to 10^7', () => {
    const open = MAIN_TO_CORE.requests['artifacts.openFile'];
    expect(open.params({ ...base, path: 'src/x.ts', line: 1 })).toEqual({ ...base, path: 'src/x.ts', line: 1 });
    expect(open.params({ ...base, path: 'a'.repeat(4096), line: 10_000_000 })).not.toBe(INVALID);
    expect(open.params({ ...base, path: '', line: 1 })).toBe(INVALID);
    expect(open.params({ ...base, path: 'a'.repeat(4097), line: 1 })).toBe(INVALID);
    expect(open.params({ ...base, path: 'src/x.ts', line: 0 })).toBe(INVALID);
    expect(open.params({ ...base, path: 'src/x.ts', line: 10_000_001 })).toBe(INVALID);
    expect(open.params({ ...base, path: 'src/x.ts', line: 1.5 })).toBe(INVALID);
    expect(open.result('opened')).toBe('opened');
    expect(open.result('missing')).toBe(INVALID);
  });

  it('artifacts.model carries a prompt of 64 KiB, a system text of 8 KiB and maxTokens 1 to 2^31, and answers a reply of 64 KiB or a refusal code', () => {
    const model = MAIN_TO_CORE.requests['artifacts.model'];
    expect(model.params({ ...base, prompt: 'p' })).toEqual({ ...base, prompt: 'p' });
    expect(model.params({ ...base, prompt: 'p'.repeat(64 * 1024), system: 's'.repeat(8 * 1024), maxTokens: 2 ** 31 })).not.toBe(INVALID);
    expect(model.params({ ...base, prompt: 'p'.repeat(64 * 1024 + 1) })).toBe(INVALID);
    expect(model.params({ ...base, prompt: 'p', system: 's'.repeat(8 * 1024 + 1) })).toBe(INVALID);
    expect(model.params({ ...base, prompt: 'p', maxTokens: 0 })).toBe(INVALID);
    expect(model.params({ ...base, prompt: 'p', maxTokens: 2 ** 31 + 1 })).toBe(INVALID);
    expect(model.result({ reply: 'r'.repeat(64 * 1024) })).not.toBe(INVALID);
    expect(model.result({ reply: 'r'.repeat(64 * 1024 + 1) })).toBe(INVALID);
    for (const refused of ['denied', 'refused', 'failed', 'timeout']) expect(model.result({ refused })).toEqual({ refused });
    expect(model.result({ refused: 'busy' })).toBe(INVALID);
  });

  it('the access calls and events name a model access only', () => {
    expect(MAIN_TO_CORE.requests['artifacts.accessAnswer'].params({ panelId: 'panel-1', promptId: 'artifactaccess-1', allowed: true })).toEqual({ panelId: 'panel-1', promptId: 'artifactaccess-1', allowed: true });
    expect(MAIN_TO_CORE.requests['artifacts.accessAnswer'].params({ panelId: 'panel-1', promptId: 'artifactaccess-1', allowed: 'yes' })).toBe(INVALID);
    expect(MAIN_TO_CORE.requests['artifacts.accessReset'].params(base)).toEqual(base);
    const access = MAIN_TO_CORE.requests['artifacts.access'].result;
    expect(access({ grants: [{ kind: 'model' }] })).toEqual({ grants: [{ kind: 'model' }] });
    expect(access({ grants: [{ kind: 'tool', name: 'x' }] })).toBe(INVALID);
    const request = CORE_TO_MAIN.events['artifacts.accessRequest'];
    expect(request({ ...base, promptId: 'artifactaccess-1', access: { kind: 'model' } })).toEqual({ ...base, promptId: 'artifactaccess-1', access: { kind: 'model' } });
    expect(request({ ...base, promptId: 'artifactaccess-1', access: { kind: 'file' } })).toBe(INVALID);
    expect(CORE_TO_MAIN.events['artifacts.accessClosed']({ ...base, promptId: 'artifactaccess-1' })).toEqual({ ...base, promptId: 'artifactaccess-1' });
  });
});
