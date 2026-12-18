import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ WebContentsView: vi.fn(), nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() }, protocol: {} }));

import { MAX_STAR_GROUP_ID_LENGTH, MAX_STAR_GROUP_NAME_CHARS } from '../../preload/shell-channels';
import { MAX_CONFIRM_DETAIL_LINES, MAX_OVERLAY_LABEL_LENGTH, OVERLAY_CHANNELS, type OverlayRequest } from '../../preload/overlay-channels';
import { parseOverlayAnswer, parseOverlayRequest, registerStarGroupPreview, type StarGroupOverlay } from '../overlay';

const anchor = { x: 120, y: 40, width: 48, height: 22 };
const EDITOR = { kind: 'starGroupEditor', anchor, groupId: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'Auth', color: 'success' } as const;

describe('the starGroupEditor request from the shell', () => {
  it('keeps a group id, its name and color, and an anchor', () => {
    expect(parseOverlayRequest(EDITOR)).toEqual(EDITOR);
    expect(parseOverlayRequest({ ...EDITOR, name: '', color: '#e0569cff' })).toEqual({ ...EDITOR, name: '', color: '#e0569cff' });
  });

  it('refuses a long name, a color outside the tag palette, a bad id or anchor, and an extra field', () => {
    for (const raw of [
      { ...EDITOR, name: 'x'.repeat(MAX_STAR_GROUP_NAME_CHARS + 1) },
      { ...EDITOR, name: 3 },
      { ...EDITOR, color: 'teal' },
      { ...EDITOR, groupId: '' },
      { ...EDITOR, groupId: 'x'.repeat(MAX_STAR_GROUP_ID_LENGTH + 1) },
      { ...EDITOR, anchor: { ...anchor, x: -1 } },
      { ...EDITOR, collapsed: true },
      { kind: 'starGroupEditor', anchor, groupId: EDITOR.groupId, name: 'Auth' },
    ]) expect(parseOverlayRequest(raw), JSON.stringify(raw)).toBeUndefined();
  });

  // the strip's tab menu names each group by an addToGroup:<id> item
  it('takes a tab menu whose Add to group items name the longest group id', () => {
    const id = `addToGroup:${'x'.repeat(MAX_STAR_GROUP_ID_LENGTH)}`;
    const menu = { kind: 'menu', label: 'Starred tab', anchor, items: [{ kind: 'submenu', id: 'addToGroup', label: 'Add to group', items: [{ kind: 'item', id, label: 'Auth', dot: 'success' }] }] };
    expect(parseOverlayRequest(menu)).toMatchObject({ items: [{ items: [{ id }] }] });
    expect(parseOverlayRequest({ ...EDITOR, groupId: 'x'.repeat(MAX_STAR_GROUP_ID_LENGTH) })).toBeDefined();
  });

  it('takes the editor\'s answer only as a bounded name and a tag color', () => {
    const request = parseOverlayRequest(EDITOR) as OverlayRequest;
    expect(parseOverlayAnswer({ kind: 'starGroupEditor', name: 'Release', color: 'info' }, request)).toEqual({ kind: 'starGroupEditor', name: 'Release', color: 'info' });
    expect(parseOverlayAnswer({ kind: 'starGroupEditor', name: '', color: '#e0569cff' }, request)).toEqual({ kind: 'starGroupEditor', name: '', color: '#e0569cff' });
    expect(parseOverlayAnswer({ kind: 'dismissed' }, request)).toEqual({ kind: 'dismissed' });
    for (const raw of [
      { kind: 'starGroupEditor', name: 'x'.repeat(MAX_STAR_GROUP_NAME_CHARS + 1), color: 'info' },
      { kind: 'starGroupEditor', name: 'Release', color: 'teal' },
      { kind: 'starGroupEditor', name: 'Release' },
      { kind: 'starGroupEditor', name: 'Release', color: 'info', groupId: 'g2' },
      { kind: 'tagPicker', tag: 'Release' },
    ]) expect(parseOverlayAnswer(raw, request), JSON.stringify(raw)).toBeUndefined();
  });
});

describe('the confirm detail lines', () => {
  const base = { kind: 'confirm', title: 'Unstar the 2 chats in Auth?', message: 'They leave the starred strip.', confirmLabel: 'Unstar 2 chats', cancelLabel: 'Cancel', danger: true } as const;

  it('keeps a labelled list of lines, a long line cut, or the labelled text, never both', () => {
    const long = 'y'.repeat(MAX_OVERLAY_LABEL_LENGTH + 10);
    const parsed = parseOverlayRequest({ ...base, detail: { label: 'Chats', lines: ['Fix token refresh', long] } }) as Extract<OverlayRequest, { kind: 'confirm' }>;
    expect(parsed.detail).toEqual({ label: 'Chats', lines: ['Fix token refresh', `${'y'.repeat(MAX_OVERLAY_LABEL_LENGTH - 1)}…`] });
    expect(parseOverlayRequest({ ...base, detail: { label: 'Chat', text: 'Fix login' } })).toMatchObject({ detail: { label: 'Chat', text: 'Fix login' } });
    expect(parseOverlayRequest({ ...base, detail: { label: 'Chats', text: 'a', lines: ['a'] } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, detail: { label: 'Chats', lines: 'a' } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, detail: { label: 'Chats', lines: [7] } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, detail: { label: 'Chats', lines: Array.from({ length: MAX_CONFIRM_DETAIL_LINES + 1 }, () => 'a') } })).toBeUndefined();
  });

  it('keeps the unstar accept icon and refuses any other', () => {
    expect(parseOverlayRequest({ ...base, acceptIcon: 'unstar' })).toMatchObject({ acceptIcon: 'unstar' });
    expect(parseOverlayRequest(base)).not.toHaveProperty('acceptIcon');
    expect(parseOverlayRequest({ ...base, acceptIcon: 'trash' })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, acceptIcon: 1 })).toBeUndefined();
  });
});

describe('the starGroupPreview channel', () => {
  type Handler = (...args: unknown[]) => unknown;
  let handlers: Map<string, { isOpen: () => boolean; handler: Handler }>;
  let open: Extract<OverlayRequest, { kind: 'starGroupEditor' }> | undefined;
  let preview: ReturnType<typeof vi.fn<(groupId: string, name: string, color: string) => void>>;

  // what main answers the overlay: closed while no editor is open, else the handler's value
  async function call(payload: unknown): Promise<unknown> {
    const entry = handlers.get(OVERLAY_CHANNELS.starGroupPreview)!;
    return entry.isOpen() ? { ok: true, value: await entry.handler(payload) } : { ok: false, reason: 'closed' };
  }

  beforeEach(() => {
    handlers = new Map();
    open = EDITOR;
    preview = vi.fn<(groupId: string, name: string, color: string) => void>();
    const overlay: StarGroupOverlay = {
      handleWhileOpen: (channel, isOpen, handler) => void handlers.set(channel, { isOpen, handler }),
      openRequestOf: () => open,
    };
    registerStarGroupPreview(overlay, preview);
  });

  it('previews the open editor\'s group with the name and color it is sent', async () => {
    expect(await call({ name: 'Rel', color: 'info' })).toEqual({ ok: true, value: undefined });
    expect(preview).toHaveBeenCalledWith(EDITOR.groupId, 'Rel', 'info');
  });

  it('answers closed when no editor is open, previewing nothing', async () => {
    open = undefined;
    expect(await call({ name: 'Rel', color: 'info' })).toEqual({ ok: false, reason: 'closed' });
    expect(preview).not.toHaveBeenCalled();
  });

  it('rejects a long name, a color outside the palette or another field', async () => {
    for (const raw of [{ name: 'x'.repeat(MAX_STAR_GROUP_NAME_CHARS + 1), color: 'info' }, { name: 'Rel', color: 'teal' }, { name: 'Rel', color: 'info', groupId: 'g2' }, 'Rel']) {
      await expect(call(raw), JSON.stringify(raw)).rejects.toThrow('Malformed');
    }
    expect(preview).not.toHaveBeenCalled();
  });
});
