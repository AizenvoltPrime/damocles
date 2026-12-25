import { describe, expect, it, vi } from 'vitest';
import { LocalizedError, type LocalizedText } from '../../../shared/localized-text';
import { MAX_OVERLAY_LABEL_LENGTH } from '../../preload/overlay-channels';
import { copyPathsFailureMessage, deleteSummary, filesFailureMessage, filesFailureReason, reasonLine, settleFilesAction } from '../files/files-failure';
import { parseMessageRequest } from '../overlay';

vi.mock('electron', () => ({}));

const t = (message: string, ...args: string[]): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => args[Number(index)]!);
// the user's language, told apart from English by its prefix
const render = (text: LocalizedText): string => `[el] ${t(text.message, ...(text.args ?? []).map(String))}`;
// a file of this computer, whose host is never named
const local = (): string => {
  throw new Error('a local file has no host name');
};

describe('Files failures', () => {
  it('names the entry and the reason of every failed action once, and stays silent for a success or a cancel', () => {
    expect(filesFailureMessage(t, render, 'delete', 'locked.ts', local, { ok: false, reason: 'failed', message: 'EBUSY: resource busy or locked' }))
      .toBe('Damocles could not delete locked.ts: EBUSY: resource busy or locked');
    expect(filesFailureMessage(t, render, 'delete', 'gone.ts', local, { ok: false, reason: 'missing' })).toBe('Damocles could not delete gone.ts: It is no longer there.');
    expect(filesFailureMessage(t, render, 'reveal', 'a.ts', local, { ok: false, reason: 'failed', message: 'no file manager' })).toBe('Damocles could not reveal a.ts: no file manager');
    expect(filesFailureMessage(t, render, 'rename', 'old.ts', local, { ok: false, reason: 'exists' }, 'new.ts')).toBe('Damocles could not rename old.ts: A file or folder named new.ts already exists there.');
    expect(filesFailureMessage(t, render, 'create', 'x', local, { ok: false, reason: 'outside' })).toBe('Damocles could not create x: That location is outside the project.');
    expect(filesFailureMessage(t, render, 'list', 'src', local, { ok: false, reason: 'failed' })).toBe('Damocles could not open the folder src: The file system refused it.');
    expect(filesFailureMessage(t, render, 'list', 'src', local, { ok: true, entries: [] })).toBeUndefined();
    expect(filesFailureMessage(t, render, 'delete', 'a.ts', local, { ok: false, reason: 'cancelled' })).toBeUndefined();
    expect(filesFailureMessage(t, render, 'delete', 'a.ts', local, { ok: true })).toBeUndefined();
  });

  it('names the entry of a failed Copy Path, or counts several, with the reason', () => {
    expect(copyPathsFailureMessage(t, render, ['src/a\u202Eb.ts'], local, { ok: false, reason: 'failed' })).toBe('Damocles could not copy the path of a\\u{202E}b.ts: The file system refused it.');
    expect(copyPathsFailureMessage(t, render, ['src/a.ts', 'src', 'c.ts'], local, { ok: false, reason: 'failed', message: 'clipboard busy' })).toBe('Damocles could not copy the paths of 3 items: clipboard busy');
    expect(copyPathsFailureMessage(t, render, ['a.ts', 'b.ts'], local, { ok: false, reason: 'missing' })).toBe('Damocles could not copy the paths of 2 items: It is no longer there.');
  });

  it('names why a user open was refused: a link to a share, a file that is gone, a file system error, an older daemon', () => {
    expect(filesFailureMessage(t, render, 'open', 'x.ts', local, { ok: false, reason: 'outside', refusal: 'share' })).toBe('Damocles could not open x.ts: A link on its path leads to a network share or WSL path.');
    expect(filesFailureMessage(t, render, 'open', 'x.ts', local, { ok: false, reason: 'missing' })).toBe('Damocles could not open x.ts: It is no longer there.');
    expect(filesFailureMessage(t, render, 'open', 'x.ts', local, { ok: false, reason: 'failed', message: 'EACCES: permission denied' })).toBe('Damocles could not open x.ts: EACCES: permission denied');
    expect(filesFailureMessage(t, render, 'open', 'x.ts', () => 'build-box', { ok: false, reason: 'outside', refusal: 'oldDaemon' }))
      .toBe('Damocles could not open x.ts: Update the Damocles server on build-box to open links that lead outside the project.');
    expect(filesFailureMessage(t, render, 'open', 'x.ts', local, { ok: true, tabId: 't' })).toBeUndefined();
  });

  it('names why a folder expand or an entry action on a path through a link was refused', () => {
    expect(filesFailureMessage(t, render, 'list', 'deeper', local, { ok: false, reason: 'outside', refusal: 'share' })).toBe('Damocles could not open the folder deeper: A link on its path leads to a network share or WSL path.');
    expect(filesFailureMessage(t, render, 'list', 'out', () => 'build-box', { ok: false, reason: 'outside', refusal: 'oldDaemon' }))
      .toBe('Damocles could not open the folder out: Update the Damocles server on build-box to open links that lead outside the project.');
    expect(filesFailureMessage(t, render, 'create', 'x', local, { ok: false, reason: 'outside', refusal: 'share' })).toBe('Damocles could not create x: A link on its path leads to a network share or WSL path.');
    expect(filesFailureMessage(t, render, 'rename', 'a.ts', local, { ok: false, reason: 'outside', refusal: 'share' }, 'b.ts')).toBe('Damocles could not rename a.ts: A link on its path leads to a network share or WSL path.');
    expect(filesFailureMessage(t, render, 'delete', 'a.ts', local, { ok: false, reason: 'outside', refusal: 'share' })).toBe('Damocles could not delete a.ts: A link on its path leads to a network share or WSL path.');
  });

  it('names a refusal of an action that would reach chat session files', () => {
    const kept = 'Chat files are kept there, and only Damocles changes them.';
    expect(filesFailureMessage(t, render, 'delete', 'pi', local, { ok: false, reason: 'sessionFile' })).toBe(`Damocles could not delete pi: ${kept}`);
    expect(filesFailureMessage(t, render, 'rename', 's1.jsonl', local, { ok: false, reason: 'sessionFile' }, 'x.jsonl')).toBe(`Damocles could not rename s1.jsonl: ${kept}`);
    expect(filesFailureMessage(t, render, 'create', 'new.txt', local, { ok: false, reason: 'sessionFile' })).toBe(`Damocles could not create new.txt: ${kept}`);
  });

  it('names a failed walk by its own words in the user\'s language, before the generic text', () => {
    const drive = { message: 'The drive {0} did not answer within a second.', args: ['Q:\\'] };
    expect(filesFailureMessage(t, render, 'open', 'x.ts', local, { ok: false, reason: 'failed', error: drive })).toBe('Damocles could not open x.ts: [el] The drive Q:\\ did not answer within a second.');
    expect(filesFailureMessage(t, render, 'list', 'out', local, { ok: false, reason: 'failed', error: { message: '{0}', args: ['ELOOP: too many symbolic links'] } })).toBe('Damocles could not open the folder out: [el] ELOOP: too many symbolic links');
  });

  it('names an entry, a new name and a failure that hold control or bidi characters by their escapes', () => {
    expect(filesFailureMessage(t, render, 'rename', 'a\u202Eb.ts', local, { ok: false, reason: 'exists' }, 'c\u2066.ts'))
      .toBe('Damocles could not rename a\\u{202E}b.ts: A file or folder named c\\u{2066}.ts already exists there.');
    expect(filesFailureMessage(t, render, 'delete', 'a\u202Eb.ts', local, { ok: false, reason: 'failed', message: "EBUSY: resource busy or locked, unlink 'C:\\p\\a\u202Eb.ts'" }))
      .toBe("Damocles could not delete a\\u{202E}b.ts: EBUSY: resource busy or locked, unlink 'C:\\p\\a\\u{202E}b.ts'");
  });

  it('gives the reason alone for a "path: reason" line', () => {
    expect(filesFailureReason(t, render, local, { ok: false, reason: 'sessionFile' })).toBe('Chat files are kept there, and only Damocles changes them.');
    expect(filesFailureReason(t, render, local, { ok: false, reason: 'failed', message: 'EPERM: operation not permitted' })).toBe('EPERM: operation not permitted');
    expect(filesFailureReason(t, render, local, { ok: false, reason: 'failed', error: { message: '{0}', args: ['ELOOP'] } })).toBe('[el] ELOOP');
  });

  it("turns an action that throws into a failure carrying its message, a LocalizedError's in the user's language", async () => {
    const logged: string[] = [];
    expect(await settleFilesAction(async () => { throw new Error('boom'); }, (line) => logged.push(line), render)).toEqual({ ok: false, reason: 'failed', message: 'boom' });
    expect(await settleFilesAction(async () => ({ ok: true as const }), (line) => logged.push(line), render)).toEqual({ ok: true });
    const drive = new LocalizedError({ message: 'The drive {0} did not answer within a second.', args: ['Q:\\'] });
    expect(await settleFilesAction(async () => { throw drive; }, (line) => logged.push(line), render)).toEqual({ ok: false, reason: 'failed', message: '[el] The drive Q:\\ did not answer within a second.' });
    expect(logged).toEqual(['[files] boom', '[files] The drive Q:\\ did not answer within a second.']);
  });
});

describe('the summary of a delete of several entries', () => {
  const LINES = ['dist/: the folder is on another volume with no trash', 'src/shell/style.css: permission denied'];
  const details = (message: string, detail: string, preview: readonly string[]): object => ({ severity: 'info', message, detail, preview, wrapPreview: true, actions: ['OK'], defaultAction: 0 });

  it('is a warning when some were deleted, and Show details names where the others went and lists "path: reason" lines that wrap', () => {
    expect(deleteSummary(t, { total: 11, trashed: 9, removed: 0, lines: LINES })).toEqual({
      severity: 'warning',
      message: 'Damocles could not delete 2 of 11 items.',
      action: 'Show details',
      details: details('Damocles could not delete 2 of 11 items.', 'The other 9 are in the trash.', LINES),
    });
  });

  it('is an error when nothing was deleted', () => {
    const lines = ["src/core/: Chat files are kept there, and only Damocles changes them.", 'src/shell/: It changed while Damocles was asking.', 'src/shared/: permission denied'];
    expect(deleteSummary(t, { total: 3, trashed: 0, removed: 0, lines })).toMatchObject({
      severity: 'error',
      message: 'Damocles could not delete 3 of 3 items.',
      details: details('Damocles could not delete 3 of 3 items.', 'Nothing was deleted.', lines),
    });
  });

  it('says how the others went: one in the trash, deleted permanently, or both', () => {
    const lines = ['a.ts: permission denied'];
    expect(deleteSummary(t, { total: 2, trashed: 1, removed: 0, lines }).details.detail).toBe('The other item is in the trash.');
    expect(deleteSummary(t, { total: 2, trashed: 0, removed: 1, lines }).details.detail).toBe('The other item was deleted permanently.');
    expect(deleteSummary(t, { total: 4, trashed: 0, removed: 3, lines }).details.detail).toBe('The other 3 were deleted permanently.');
    expect(deleteSummary(t, { total: 6, trashed: 3, removed: 2, lines }).details.detail).toBe('The other 5 were deleted: 3 moved to the trash, 2 deleted permanently.');
  });

  it('lists every line that fits, within what the dialog takes, then how many more there are', () => {
    const lines = Array.from({ length: 200 }, (_, index) => `src/file-${index}.ts: permission denied`);
    const previewOf = (count: number): readonly string[] => {
      const { details } = deleteSummary(t, { total: count, trashed: 0, removed: 0, lines: lines.slice(0, count) });
      expect(parseMessageRequest({ kind: 'message', ...details })).toMatchObject({ preview: details.preview });
      return details.preview!;
    };
    expect(previewOf(12)).toEqual(lines.slice(0, 12));
    const many = previewOf(200);
    const shown = many.length - 1;
    expect(shown).toBeGreaterThan(40);
    expect(many).toEqual([...lines.slice(0, shown), `and ${200 - shown} more`]);
  });

  it('cuts the start of a long path, so its file name and the reason show', () => {
    const deep = `${'d/'.repeat(150)}a.ts`;
    const whole = reasonLine(deep, 'permission denied');
    expect(whole).toBe(`…${deep.slice(-(MAX_OVERLAY_LABEL_LENGTH - 1))}: permission denied`);
    const { details } = deleteSummary(t, { total: 2, trashed: 1, removed: 0, lines: [whole] });
    expect(details.preview).toEqual([whole]);
    expect(parseMessageRequest({ kind: 'message', ...details })).toBeDefined();
  });

  it('keeps a "path: reason" line within a bound by cutting the path first, whose end always shows', () => {
    const deep = `${'d/'.repeat(150)}a.ts`;
    const line = reasonLine(deep, 'permission denied', MAX_OVERLAY_LABEL_LENGTH);
    expect(line).toHaveLength(MAX_OVERLAY_LABEL_LENGTH);
    expect(line.startsWith('…')).toBe(true);
    expect(line.endsWith('/a.ts: permission denied')).toBe(true);
    expect(reasonLine('src/a.ts', 'permission denied', MAX_OVERLAY_LABEL_LENGTH)).toBe('src/a.ts: permission denied');
    expect(reasonLine(deep, 'r'.repeat(400), MAX_OVERLAY_LABEL_LENGTH)).toMatch(/^….{50,}\/a\.ts: r{400}$/);
  });
});
