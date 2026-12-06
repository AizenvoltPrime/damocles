// What a gallery listing shows of each artifact's chat: its stored title, or that its session file is gone.
import type { ArtifactChat } from '../artifacts';
import type { StorageManager } from './storage-manager';

/** The chats of `chatIds`: listed ones with their title (custom, else AI, else first message), and deleted ones. */
export function artifactChats(storage: Pick<StorageManager, 'storedSession' | 'folderOf'>): (chatIds: readonly string[]) => Promise<ReadonlyMap<string, ArtifactChat>> {
  const chatOf = async (chatId: string): Promise<ArtifactChat> => {
    const row = await storage.storedSession(chatId);
    if (row) return { title: row.customTitle ?? row.aiTitle ?? row.preview };
    return (await storage.folderOf(chatId)) === undefined ? { deleted: true } : {};
  };
  return async (chatIds) => new Map(await Promise.all(chatIds.map(async (chatId) => [chatId, await chatOf(chatId)] as const)));
}
