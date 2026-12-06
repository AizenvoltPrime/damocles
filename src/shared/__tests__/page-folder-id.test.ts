import { afterEach, describe, expect, it, vi } from 'vitest';
import { importedName, MAX_PAGE_FOLDER_ID_CHARS, PAGE_NAME, pageFolderId, parsePageFolderId } from '../page-folder-id';

// pi's session ids are uuidv7: 36 characters, no dot.
const CHAT = '019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b';
const NAME_64 = `a${'b'.repeat(62)}c`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PAGE_NAME', () => {
  it('takes lowercase ASCII letters, digits and inner hyphens, 1 to 64 characters', () => {
    for (const name of ['design', 'a', '7', 'contacts-list', 'a-b-c', 'x1-i0a1b2c3d', NAME_64]) expect(PAGE_NAME.test(name), name).toBe(true);
  });

  it('refuses an empty name, a name over 64, an edge hyphen, upper case, a dot, a separator or a non-ASCII letter', () => {
    for (const name of ['', `${NAME_64}d`, '-design', 'design-', 'Design', 'de.sign', 'de/sign', 'de\\sign', 'de_sign', 'de sign', '.state', 'désign', 'ſ']) {
      expect(PAGE_NAME.test(name), JSON.stringify(name)).toBe(false);
    }
  });
});

describe('pageFolderId', () => {
  it('joins a chat id and a name with one dot', () => {
    expect(pageFolderId(CHAT, 'design')).toBe(`${CHAT}.design`);
    expect(pageFolderId('C', 'x')).toBe('C.x');
  });

  it('is at most MAX_PAGE_FOLDER_ID_CHARS, which a uuid chat id and the longest name fill exactly', () => {
    expect(MAX_PAGE_FOLDER_ID_CHARS).toBe(101);
    const longest = pageFolderId(CHAT, NAME_64);
    expect(longest).toHaveLength(MAX_PAGE_FOLDER_ID_CHARS);
    expect(pageFolderId(`${CHAT}0`, NAME_64)).toBeUndefined();
    expect(pageFolderId(`${CHAT}0`, NAME_64.slice(1))).toHaveLength(MAX_PAGE_FOLDER_ID_CHARS);
  });

  it('refuses a chat id holding a dot, since the dot separates the halves', () => {
    expect(pageFolderId('chat.one', 'design')).toBeUndefined();
    expect(pageFolderId('a.b', 'c')).toBeUndefined();
  });

  it('refuses a chat id that is no safe path segment', () => {
    for (const chatId of ['', '-chat', 'chat-', '..', 'a/b', 'a\\b', 'chat id', 'ch:at', '.state']) {
      expect(pageFolderId(chatId, 'design'), JSON.stringify(chatId)).toBeUndefined();
    }
  });

  it('refuses a Windows device name in either half, since Windows makes no folder of that name', () => {
    for (const device of ['con', 'nul', 'aux', 'prn', 'com1', 'lpt1']) {
      expect(pageFolderId(CHAT, device), device).toBeUndefined();
      expect(pageFolderId(device, 'design'), device).toBeUndefined();
      expect(pageFolderId(device.toUpperCase(), 'design'), device).toBeUndefined();
      expect(parsePageFolderId(`${CHAT}.${device}`), device).toBeUndefined();
    }
    expect(pageFolderId(CHAT, 'con-i0a1b2c3d')).toBe(`${CHAT}.con-i0a1b2c3d`);
    expect(pageFolderId(CHAT, 'console')).toBe(`${CHAT}.console`);
  });

  it('refuses a name PAGE_NAME refuses', () => {
    for (const name of ['', 'Design', 'design-', `${NAME_64}d`, 'a.b', '.state']) expect(pageFolderId(CHAT, name), JSON.stringify(name)).toBeUndefined();
  });
});

describe('parsePageFolderId', () => {
  it('is the inverse of pageFolderId', () => {
    for (const [chatId, name] of [[CHAT, 'design'], [CHAT, NAME_64], ['C', 'x'], ['Chat_1', 'contacts-i0a1b2c3d']] as const) {
      const id = pageFolderId(chatId, name)!;
      expect(parsePageFolderId(id)).toEqual({ chatId, name });
    }
  });

  it('refuses an id with no dot or more than one, as a legacy design id has', () => {
    for (const id of ['design', 'contacts-list-1a2b3c4d', 'contacts-list-1a2b3c4d-f9e8d7c6', `${CHAT}.design.x`, `a.b.design`, `${CHAT}..design`]) {
      expect(parsePageFolderId(id), id).toBeUndefined();
    }
  });

  it('refuses an empty half, an invalid name and an id over the limit', () => {
    for (const id of ['.design', `${CHAT}.`, '.', `${CHAT}.Design`, `${CHAT}.-design`, `${CHAT}.design-`, `${CHAT}0.${NAME_64}`, `${CHAT}./design`, `${CHAT}.de/sign`]) {
      expect(parsePageFolderId(id), id).toBeUndefined();
    }
  });
});

describe('importedName', () => {
  const ARTIFACT_NAME = /^[a-z0-9-]+-[0-9a-f]{8}$/;
  const DESIGN_NAME = /^[a-z0-9-]+-i[0-9a-f]{8}$/;

  const check = (title: string): { artifact: string; design: string } => {
    const artifact = importedName(title, 'artifact');
    const design = importedName(title, 'design');
    for (const name of [artifact, design]) {
      expect(PAGE_NAME.test(name), name).toBe(true);
      expect(name.length).toBeLessThanOrEqual(64);
      expect(pageFolderId(CHAT, name), name).toBe(`${CHAT}.${name}`);
    }
    expect(artifact).toMatch(ARTIFACT_NAME);
    expect(design).toMatch(DESIGN_NAME);
    return { artifact, design };
  };

  it('is the title\'s slug and an 8-hex suffix, `-i` before it for a design', () => {
    const { artifact, design } = check('Contacts List');
    expect(artifact).toMatch(/^contacts-list-[0-9a-f]{8}$/);
    expect(design).toMatch(/^contacts-list-i[0-9a-f]{8}$/);
  });

  it('takes the suffix from the platform\'s random source', () => {
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      new Uint8Array(array!.buffer).set([0xde, 0xad, 0x0b, 0x0f]);
      return array;
    });
    expect(importedName('Report', 'artifact')).toBe('report-dead0b0f');
    expect(importedName('Report', 'design')).toBe('report-idead0b0f');
  });

  it('cuts a long title so the whole name is 64 characters, the slug 55 for an artifact and 54 for a design', () => {
    const { artifact, design } = check('x'.repeat(200));
    expect(artifact).toHaveLength(64);
    expect(design).toHaveLength(64);
    expect(artifact.slice(0, 55)).toBe('x'.repeat(55));
    expect(design.slice(0, 54)).toBe('x'.repeat(54));
  });

  it('drops a hyphen the cut leaves at the end of the slug', () => {
    // 54 letters then a separator: an artifact's 55-character cut ends on the hyphen
    expect(check(`${'a'.repeat(54)} ${'b'.repeat(20)}`).artifact).toMatch(new RegExp(`^${'a'.repeat(54)}-[0-9a-f]{8}$`));
    // 53 letters then a separator: a design's 54-character cut ends on the hyphen
    expect(check(`${'a'.repeat(53)} ${'b'.repeat(20)}`).design).toMatch(new RegExp(`^${'a'.repeat(53)}-i[0-9a-f]{8}$`));
  });

  it('falls back to the kind for a title with no ASCII letter or digit', () => {
    for (const title of ['', '   ', '---', 'Καλημέρα', '日本語のタイトル', '🎨🎨', '\u0000\u202e']) {
      const { artifact, design } = check(title);
      expect(artifact, JSON.stringify(title)).toMatch(/^artifact-[0-9a-f]{8}$/);
      expect(design, JSON.stringify(title)).toMatch(/^design-i[0-9a-f]{8}$/);
    }
  });

  it('keeps only the ASCII letters and digits of a mixed or accented title', () => {
    const { artifact } = check('Café Ünïcode — Q3 Plan!');
    expect(artifact).toMatch(/^caf-n-code-q3-plan-[0-9a-f]{8}$/);
    check('İstanbul K Kelvin');
    check('../../etc/passwd');
    check('CON');
  });
});
