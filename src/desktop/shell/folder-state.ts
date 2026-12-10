import type { ShellProject } from '../preload/shell-channels';

type Translate = (key: string, values?: Record<string, unknown>) => string;

type FolderFacts = Pick<ShellProject, 'presence' | 'relocation'>;

/** A project whose folder is not there, or whose move is under way or was refused: its folder card takes the chat list's place. */
export function folderAbsent(project: FolderFacts): boolean {
  return project.presence !== undefined || project.relocation !== undefined;
}

/** The word the rail avatar's name and tooltip and the project header put before the path; undefined while the folder is there. */
export function folderStateWord(project: FolderFacts, t: Translate): string | undefined {
  if (!folderAbsent(project)) return undefined;
  if (project.relocation?.state === 'running') return t('projects.presence.moving');
  if (project.relocation?.state === 'paused') return t('projects.presence.paused');
  return t(`projects.presence.${project.presence ?? 'missing'}`);
}
