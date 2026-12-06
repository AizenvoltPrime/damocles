// Ids of per-chat page folders, `<chat id>.<name>` (docs/invariants.md "Design mode", D66).
import { isSafeAgentPathId } from './agent-path-id';
import { isReservedWindowsName } from './relative-path';
import { slugify } from './utils';

/** A page folder's name below its chat folder. */
export const PAGE_NAME: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The longest page folder id: a 36-character uuid chat id, the dot and a 64-character name. */
export const MAX_PAGE_FOLDER_ID_CHARS = 101;

// The dot is the separator, so a chat id holding one has no page folders; Windows makes no folder named like a device.
const isChatId = (chatId: string): boolean => isSafeAgentPathId(chatId) && !chatId.includes('.') && !isReservedWindowsName(chatId);
const isName = (name: string): boolean => PAGE_NAME.test(name) && !isReservedWindowsName(name);

/** `<chatId>.<name>`, or undefined when either half is not valid (a Windows device name included) or the whole is too long. */
export function pageFolderId(chatId: string, name: string): string | undefined {
  const id = `${chatId}.${name}`;
  return isChatId(chatId) && isName(name) && id.length <= MAX_PAGE_FOLDER_ID_CHARS ? id : undefined;
}

/** The chat id and name of a page folder id; undefined for anything `pageFolderId` would not return. */
export function parsePageFolderId(id: string): { readonly chatId: string; readonly name: string } | undefined {
  const dot = id.indexOf('.');
  if (dot < 0) return undefined;
  const chatId = id.slice(0, dot);
  const name = id.slice(dot + 1);
  return pageFolderId(chatId, name) === id ? { chatId, name } : undefined;
}

/**
 * An imported page's name: the title's slug, else the kind, then `-<8 random hex>` for an artifact or `-i<8 random hex>` for a
 * design, the slug cut so the whole matches PAGE_NAME.
 */
export function importedName(title: string, kind: 'artifact' | 'design'): string {
  const suffix = `${kind === 'design' ? '-i' : '-'}${randomHex8()}`;
  const slug = slugify(title).slice(0, 64 - suffix.length).replace(/-+$/, '') || kind;
  return `${slug}${suffix}`;
}

function randomHex8(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
