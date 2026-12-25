import { describe, expect, it } from 'vitest';
import { crossedAuthority, crossedByMention, crossedByViewMessage, ownRemoteDrop } from '../mention-authority';

describe('crossedAuthority', () => {
  it('names the other authority of a project file, and nothing for the chat\'s own', () => {
    expect(crossedAuthority('loopback', 'c:\\work\\app')).toBe('local');
    expect(crossedAuthority('local', 'loopback|c:\\work\\app')).toBe('loopback');
    expect(crossedAuthority('ssh+abc', 'loopback|/srv/app')).toBe('loopback');
    expect(crossedAuthority('loopback', 'loopback|c:\\work\\app')).toBeUndefined();
    expect(crossedAuthority('local', 'c:\\work\\app')).toBeUndefined();
  });
});

describe('crossedByMention', () => {
  it('names the authority a file outside every project is on when the chat runs elsewhere, as for a project file', () => {
    expect(crossedByMention('loopback', { path: '/home/me/notes.md', authority: 'loopback' })).toBeUndefined();
    expect(crossedByMention('local', { path: '/home/me/notes.md', authority: 'loopback' })).toBe('loopback');
    expect(crossedByMention('loopback', { path: 'C:\\Users\\me\\notes.md', authority: 'local' })).toBe('local');
    expect(crossedByMention('local', { path: 'C:\\Users\\me\\notes.md', authority: 'local' })).toBeUndefined();
    expect(crossedByMention('ssh+abc', { projectKey: 'loopback|/srv/app', relativePath: 'a.ts' })).toBe('loopback');
    expect(crossedByMention('loopback', { projectKey: 'loopback|/srv/app', relativePath: 'a.ts' })).toBeUndefined();
  });
});

describe('crossedByViewMessage', () => {
  const drop = (projectKey: string, ...relativePaths: string[]) => ({ type: 'mentionDropped', projectKey, relativePaths });

  it('refuses a local file dropped into a remote chat and a remote file dropped into a local one', () => {
    expect(crossedByViewMessage('loopback', drop('c:\\work\\app', 'a.ts'))).toBe('local');
    expect(crossedByViewMessage('local', drop('loopback|c:\\work\\app', 'a.ts'))).toBe('loopback');
  });

  it('names one authority for a drop of several files, so the refusal is one notice', () => {
    expect(crossedByViewMessage('loopback', drop('c:\\work\\app', 'a.ts', 'b.ts', 'src/c.ts'))).toBe('local');
    expect(crossedByViewMessage('local', drop('loopback|c:\\work\\app', 'a.ts', 'b.ts'))).toBe('loopback');
  });

  it('refuses no drop of the chat\'s own host', () => {
    expect(crossedByViewMessage('loopback', drop('loopback|c:\\work\\app', 'a.ts', 'b.ts'))).toBeUndefined();
  });

  it('takes a drop of a remote chat\'s own host for its core\'s client, which strips the prefix the page names it by', () => {
    expect(ownRemoteDrop('loopback', drop('loopback|/srv/app', 'src/a.ts'))).toEqual({ projectKey: 'loopback|/srv/app', relativePaths: ['src/a.ts'] });
    expect(ownRemoteDrop('loopback', drop('loopback|/srv/app', 'src/b.ts', 'a.ts', 'src/c.ts'))).toEqual({ projectKey: 'loopback|/srv/app', relativePaths: ['src/b.ts', 'a.ts', 'src/c.ts'] });
    expect(ownRemoteDrop('loopback', drop('/home/me/app', 'a.ts'))).toBeUndefined();
    expect(ownRemoteDrop('ssh+abc', drop('loopback|/srv/app', 'a.ts'))).toBeUndefined();
    expect(ownRemoteDrop('local', drop('/home/me/app', 'a.ts'))).toBeUndefined();
  });

  it('refuses a remote drop with a bad path anywhere in its list, an empty list, and the one-path form', () => {
    for (const relativePaths of [['../escape'], ['../escape', 'a.ts', 'b.ts'], ['a.ts', '/etc/passwd', 'b.ts'], ['a.ts', 'b.ts', 'C:\\x'], ['a.ts', 'a.ts'], [], ['a.ts', 7]]) {
      expect(ownRemoteDrop('loopback', { type: 'mentionDropped', projectKey: 'loopback|/srv/app', relativePaths }), JSON.stringify(relativePaths)).toBeUndefined();
    }
    expect(ownRemoteDrop('loopback', { type: 'mentionDropped', projectKey: 'loopback|/srv/app', relativePath: 'a.ts' })).toBeUndefined();
    expect(ownRemoteDrop('loopback', { type: 'mentionDropped', projectKey: 'loopback|/srv/app', relativePaths: 'a.ts' })).toBeUndefined();
  });

  it('lets content attachments through: pasted images and attached text name no file', () => {
    expect(ownRemoteDrop('loopback', { type: 'sendMessage', content: [{ type: 'text', text: 'loopback|/srv/app' }] })).toBeUndefined();
    const image = { type: 'sendMessage', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }, { type: 'text', text: 'see this' }] };
    expect(crossedByViewMessage('loopback', image)).toBeUndefined();
    expect(crossedByViewMessage('loopback', { type: 'sendMessage', content: [{ type: 'text', text: 'c:\\work\\app\\a.ts' }] })).toBeUndefined();
  });
});
