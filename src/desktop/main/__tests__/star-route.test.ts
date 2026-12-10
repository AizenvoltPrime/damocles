import { describe, expect, it } from 'vitest';
import { starRoute, type StarRouteInput } from '../star-route';

const REMOTE = 'ssh+h1|/srv/app';

function input(overrides: Partial<StarRouteInput> = {}): StarRouteInput {
  return {
    star: { projectKey: REMOTE, chatId: 's1' },
    loaded: false,
    selectedProjectKey: 'p1',
    listed: () => true,
    connected: () => false,
    mirrored: () => false,
    ...overrides,
  };
}

describe('starRoute', () => {
  it('opens a chat that is not starred as the selected project\'s', () => {
    expect(starRoute(input({ star: undefined }))).toEqual({ kind: 'select' });
  });

  it('shows a loaded starred chat as any loaded chat', () => {
    expect(starRoute(input({ loaded: true }))).toEqual({ kind: 'select' });
  });

  it('opens a star of the selected project as any of its rows, never selecting its project again', () => {
    expect(starRoute(input({ selectedProjectKey: REMOTE, mirrored: () => true }))).toEqual({ kind: 'select' });
  });

  it('takes no star route for a project main does not list', () => {
    expect(starRoute(input({ listed: (key) => key !== REMOTE }))).toEqual({ kind: 'select' });
  });

  it('asks the core of a host with a core to ask', () => {
    expect(starRoute(input({ connected: (authority) => authority === 'ssh+h1' }))).toEqual({ kind: 'host', projectKey: REMOTE, authority: 'ssh+h1' });
    expect(starRoute(input({ star: { projectKey: 'p2', chatId: 's1' }, connected: (authority) => authority === 'local' }))).toEqual({ kind: 'host', projectKey: 'p2', authority: 'local' });
  });

  it('selects the project of a host with no core, opening the mirrored transcript only where the session mirror lists the host', () => {
    expect(starRoute(input({ mirrored: (authority) => authority === 'ssh+h1' }))).toEqual({ kind: 'offline', projectKey: REMOTE, authority: 'ssh+h1', mirrored: true });
    expect(starRoute(input())).toEqual({ kind: 'offline', projectKey: REMOTE, authority: 'ssh+h1', mirrored: false });
  });
});
