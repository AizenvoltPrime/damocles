import { authorityKeyOfProject } from '../../shared/project-location';
import type { StarredChat } from './chat-lists-store';

export interface StarRouteInput {
  readonly star: StarredChat | undefined;
  // the chat is loaded in this window
  readonly loaded: boolean;
  readonly selectedProjectKey: string | undefined;
  // the project is in the sidebar's list
  readonly listed: (projectKey: string) => boolean;
  // the authority has a core to ask
  readonly connected: (authority: string) => boolean;
  // the authority's chats are its session mirror's
  readonly mirrored: (authority: string) => boolean;
}

/**
 * How a shell selectChat opens a chat. select: as the selected project's, for a chat that is not starred, is loaded, is a star of
 * the selected project or of a project main does not list. host: the star's host core opens it. offline: its host has no core to
 * ask, so its project is selected and, where the session mirror lists the host, its transcript opens.
 */
export type StarRoute =
  | { readonly kind: 'select' }
  | { readonly kind: 'host'; readonly projectKey: string; readonly authority: string }
  | { readonly kind: 'offline'; readonly projectKey: string; readonly authority: string; readonly mirrored: boolean };

export function starRoute(input: StarRouteInput): StarRoute {
  const { star } = input;
  if (star === undefined || input.loaded || star.projectKey === input.selectedProjectKey || !input.listed(star.projectKey)) return { kind: 'select' };
  const { projectKey } = star;
  const authority = authorityKeyOfProject(projectKey);
  if (input.connected(authority)) return { kind: 'host', projectKey, authority };
  return { kind: 'offline', projectKey, authority, mirrored: input.mirrored(authority) };
}
