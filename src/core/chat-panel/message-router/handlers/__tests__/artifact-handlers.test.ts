import { beforeEach, describe, expect, it, vi } from 'vitest';
import { englishText, type LocalizedText } from '../../../../../shared/localized-text';
import type { ArtifactAttachmentInput } from '../../../../../shared/types/chat-attachment';
import type { ArtifactList } from '../../../../../shared/types/artifacts';
import { TerminalAttachmentManager } from '../../../terminal-attachment-manager';
import type { HandlerContext, HandlerDependencies } from '../../types';
import { createArtifactHandlers } from '../artifact-handlers';

const ID = '0190a0b1-0000-7000-8000-000000000201.dashboard';
const LIST: ArtifactList = { projectName: 'app', rows: [] };
const ATTACHMENT: ArtifactAttachmentInput = { kind: 'artifact', artifactId: ID, title: 'Release dashboard' };

interface Posted {
  readonly to: 'host' | 'reply';
  readonly message: { readonly type: string; readonly message?: LocalizedText; readonly notificationType?: string; readonly list?: ArtifactList };
}

let posted: Posted[];
let artifacts: {
  list: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  attachment: ReturnType<typeof vi.fn>;
  enabled: ReturnType<typeof vi.fn>;
};
let openGallery: ReturnType<typeof vi.fn>;
let ctx: HandlerContext;
let handlers: ReturnType<typeof createArtifactHandlers>;

const host = { name: 'every view' };
const reply = { name: 'asking view' };
const text = (entry: Posted): string | undefined => (entry.message.message ? englishText(entry.message.message) : undefined);

beforeEach(() => {
  posted = [];
  artifacts = {
    list: vi.fn(async () => LIST),
    delete: vi.fn(async () => 'deleted'),
    attachment: vi.fn(async () => ATTACHMENT),
    enabled: vi.fn(() => true),
  };
  openGallery = vi.fn(async () => undefined);
  ctx = {
    host, reply, panelId: 'panel-1',
    session: { artifacts },
    terminalAttachments: new TerminalAttachmentManager(() => undefined),
  } as unknown as HandlerContext;
  handlers = createArtifactHandlers({
    postMessage: (to: unknown, message: Posted['message']) => { posted.push({ to: to === host ? 'host' : 'reply', message }); },
    storageManager: {},
    platform: { artifactPages: { openGallery } },
  } as unknown as HandlerDependencies);
});

describe('artifact handlers', () => {
  it('posts the listing to every view of the chat', async () => {
    await handlers['requestArtifactList']!({ type: 'requestArtifactList' } as never, ctx);
    expect(posted).toEqual([{ to: 'host', message: { type: 'artifactList', list: LIST } }]);
  });

  it('tells the asking view of an artifact the chat may not open, adding or deleting nothing', async () => {
    artifacts.attachment.mockResolvedValue(undefined);
    await handlers['attachArtifact']!({ type: 'attachArtifact', artifactId: ID } as never, ctx);
    artifacts.delete.mockResolvedValue('refused');
    await handlers['deleteArtifact']!({ type: 'deleteArtifact', artifactId: ID } as never, ctx);
    expect(posted.map((entry) => [entry.to, entry.message.notificationType, text(entry)])).toEqual([
      ['reply', 'warning', 'This chat cannot open that artifact.'],
      ['reply', 'warning', 'The artifact was not deleted: this chat cannot open it, or its folder holds a link.'],
    ]);
    expect(ctx.terminalAttachments.displayInfo()).toEqual([]);
  });

  it('ignores a message whose artifact id names no artifact', async () => {
    for (const type of ['attachArtifact', 'deleteArtifact', 'openArtifactTab', 'requestArtifactThumbnail']) {
      await handlers[type]!({ type, artifactId: '../x' } as never, ctx);
    }
    expect(artifacts.attachment).not.toHaveBeenCalled();
    expect(artifacts.delete).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it('leaves the listing after a delete to the change broadcast, posting no second one', async () => {
    await handlers['deleteArtifact']!({ type: 'deleteArtifact', artifactId: ID } as never, ctx);
    expect(artifacts.delete).toHaveBeenCalledWith(ID);
    expect(artifacts.list).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it('posts the listing again after a delete that failed partway, which announced no change', async () => {
    artifacts.delete.mockRejectedValue(new Error('EBUSY'));
    await handlers['deleteArtifact']!({ type: 'deleteArtifact', artifactId: ID } as never, ctx);
    expect(posted.map((entry) => [entry.to, entry.message.type, entry.message.notificationType])).toEqual([
      ['reply', 'notification', 'error'],
      ['host', 'artifactList', undefined],
    ]);
  });

  it('attaches an artifact once, and says so when it is attached already', async () => {
    await handlers['attachArtifact']!({ type: 'attachArtifact', artifactId: ID } as never, ctx);
    expect(posted).toEqual([]);
    await handlers['attachArtifact']!({ type: 'attachArtifact', artifactId: ID } as never, ctx);
    expect(posted.map((entry) => [entry.to, entry.message.notificationType, text(entry)])).toEqual([['reply', 'info', 'Release dashboard is already attached.']]);
    expect(ctx.terminalAttachments.displayInfo()).toHaveLength(1);
  });

  it('opens the gallery of the chat\'s panel and tells the asking view, and opens none while artifacts are off', async () => {
    await handlers['openArtifactGallery']!({ type: 'openArtifactGallery' } as never, ctx);
    expect(openGallery).toHaveBeenCalledWith('panel-1');
    expect(posted).toEqual([{ to: 'reply', message: { type: 'artifactGalleryOpened' } }]);
    artifacts.enabled.mockReturnValue(false);
    await handlers['openArtifactGallery']!({ type: 'openArtifactGallery' } as never, ctx);
    expect(openGallery).toHaveBeenCalledTimes(1);
  });

  it('tells the asking view when the gallery cannot open', async () => {
    openGallery.mockRejectedValue(new Error('no window'));
    await handlers['openArtifactGallery']!({ type: 'openArtifactGallery' } as never, ctx);
    expect(posted.map((entry) => [entry.to, entry.message.notificationType, text(entry)])).toEqual([['reply', 'error', 'Could not open the gallery: no window']]);
  });
});
