// The one publisher of a chat's `artifactList`: the change broadcast, the webview's request and a failed delete all post
// through it, to every view of the chat, so a listing that a later one overtook never replaces the newer list.
import type { PanelHost } from '../../platform/window-service';
import type { ArtifactList } from '../../shared/types/artifacts';
import type { PostMessageFn } from './message-router/types';

// keyed by the panel's host, which the router's handlers and the provider share
const generations = new WeakMap<PanelHost, { started: number; posted: number }>();

/** Lists the chat's artifacts with `list` and posts the listing to `host` unless a listing started after it was posted first. */
export async function publishArtifactList(host: PanelHost, list: () => Promise<ArtifactList>, post: PostMessageFn): Promise<void> {
  const state = generations.get(host) ?? { started: 0, posted: 0 };
  generations.set(host, state);
  const generation = ++state.started;
  const listed = await list();
  if (generation < state.posted) return;
  state.posted = generation;
  post(host, { type: 'artifactList', list: listed });
}
