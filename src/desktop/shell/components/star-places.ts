import type { ShellProject } from '../../preload/shell-channels';

export interface StarPlace {
  readonly project: string;
  // absent for a project on this computer
  readonly host?: string;
}

/** Each listed project's name and, for a project not on this computer, its host's name, by project key. */
export function starPlaces(projects: readonly ShellProject[]): ReadonlyMap<string, StarPlace> {
  return new Map(projects.map((project) => [project.key, project.authority.kind === 'local' ? { project: project.name } : { project: project.name, host: project.authority.name }]));
}
