import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));

import { galleryHostChat, shownArtifactList } from '../artifacts/artifact-gallery';
import { parseArtifactAction, parseArtifactGalleryRequest, parseGalleryImportFile } from '../shell';

const ID = '0190a0b1-0000-7000-8000-000000000601.dashboard';

describe('a gallery tab', () => {
  const chats = [{ name: 'a', project: 'p', viewed: 1 }, { name: 'b', project: 'p', viewed: 3 }, { name: 'c', project: 'q', viewed: 9 }];
  const facts = { projectOf: (chat: (typeof chats)[number]) => chat.project, lastViewed: (chat: (typeof chats)[number]) => chat.viewed };

  it("asks the selected chat when it is of the tab's project, else the one of that project shown last, else none", () => {
    expect(galleryHostChat('p', chats[0], chats, facts)?.name).toBe('a');
    expect(galleryHostChat('p', chats[2], chats, facts)?.name).toBe('b');
    expect(galleryHostChat('r', chats[2], chats, facts)).toBeUndefined();
  });

  it("shows a core's titles as visible text on one line", () => {
    const list = shownArtifactList({ projectName: 'app\u202E', rows: [{ artifactId: ID, title: 'Release\n\u202Edashboard', chatId: 'c', chatTitle: 'Plan\u200B', createdAt: 0, updatedAt: 0 }] });
    expect(list.projectName).not.toContain('\u202E');
    expect(list.rows[0]!.title).not.toMatch(/[\n\u202E]/);
    expect(list.rows[0]!.chatTitle).not.toContain('\u200B');
  });

  it('cuts a long title between pieces, never inside an escape or a surrogate pair', () => {
    const list = shownArtifactList({ projectName: '\u0007'.repeat(100), rows: [{ artifactId: ID, title: `a${'😀'.repeat(100)}`, chatId: 'c', createdAt: 0, updatedAt: 0 }] });
    expect(list.projectName).toBe('\\u{7}'.repeat(24));
    expect(list.rows[0]!.title).toBe(`a${'😀'.repeat(59)}`);
  });

  it('takes a call only as a tab id and an artifact id', () => {
    expect(parseArtifactGalleryRequest({ tabId: 'tab-1', artifactId: ID })).toEqual({ tabId: 'tab-1', artifactId: ID });
    for (const malformed of [{ tabId: 'tab-1' }, { tabId: 'tab-1', artifactId: '../x' }, { tabId: 'tab-1', artifactId: ID, path: 'x' }, null]) {
      expect(parseArtifactGalleryRequest(malformed)).toBeUndefined();
    }
  });
});

describe("an artifact tab's action", () => {
  it('takes an ask id with Allow and Deny only, and requires it there', () => {
    expect(parseArtifactAction({ tabId: 'artifact-1', action: 'reload' })).toEqual({ tabId: 'artifact-1', action: 'reload' });
    expect(parseArtifactAction({ tabId: 'artifact-1', action: 'allowAccess', askId: 3 })).toEqual({ tabId: 'artifact-1', action: 'allowAccess', askId: 3 });
    expect(parseArtifactAction({ tabId: 'artifact-1', action: 'denyAccess', askId: 1 })).toEqual({ tabId: 'artifact-1', action: 'denyAccess', askId: 1 });
    const malformed = [
      { tabId: 'artifact-1', action: 'allowAccess' },
      { tabId: 'artifact-1', action: 'denyAccess' },
      { tabId: 'artifact-1', action: 'reload', askId: 1 },
      ...[0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1].map((askId) => ({ tabId: 'artifact-1', action: 'allowAccess', askId })),
      { tabId: 'artifact-1', action: 'allowAccess', askId: 1, extra: true },
      { tabId: 'artifact-1', action: 'launch' },
      null,
    ];
    for (const raw of malformed) expect(parseArtifactAction(raw)).toBeUndefined();
  });
});

describe('a gallery drop', () => {
  it('takes exactly a tab id and one bounded path string, which the bundle path rule checks later', () => {
    expect(parseGalleryImportFile({ tabId: 'tab-1', path: '/home/u/a.damocles-artifact' })).toEqual({ tabId: 'tab-1', path: '/home/u/a.damocles-artifact' });
    for (const malformed of [{ tabId: 'tab-1' }, { tabId: 'tab-1', path: '' }, { tabId: 'tab-1', path: 'x'.repeat(32_768) }, { tabId: 'tab-1', path: ['/a'] }, { tabId: 'tab-1', path: '/a', artifactId: ID }, '/a']) {
      expect(parseGalleryImportFile(malformed)).toBeUndefined();
    }
  });
});
