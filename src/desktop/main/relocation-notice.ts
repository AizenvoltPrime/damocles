import type { ShellProject, ShellRelocationNotice } from '../preload/shell-channels';

type Watched = Pick<ShellProject, 'key' | 'name' | 'presence' | 'relocation'>;

/**
 * The notices card's word on a Locate… or Retry whose project is not selected, since only the selected project's folder card
 * says why a move was refused or paused (docs/desktop-app.md "Locate"). One notice, the newest; it goes once its project is
 * selected, which never happens on its own (WCAG 3.2.5), or once its move or refusal ends.
 */
export class RelocationNotices {
  // by project key: whether a refusal or pause now answers the action; a retried move must run again first
  private readonly watched = new Map<string, boolean>();
  private shown: ShellRelocationNotice | undefined;
  private lastId = 0;

  started(key: string, action: 'locate' | 'retry'): void {
    this.watched.set(key, action === 'locate');
    if (this.shown?.projectKey === key) this.shown = undefined;
  }

  /** The notice for the projects as main lists them now; the same answer for the same input. */
  notice(projects: readonly Watched[], selected: string | undefined): ShellRelocationNotice | undefined {
    for (const [key, answers] of [...this.watched]) {
      const project = projects.find((candidate) => candidate.key === key);
      const relocation = project?.relocation;
      if (!project || (project.presence === undefined && relocation === undefined)) this.watched.delete(key);
      else if (relocation?.state === 'running') this.watched.set(key, true);
      else if (answers && (relocation?.state === 'refused' || relocation?.state === 'paused')) {
        this.watched.delete(key);
        // the selected project's folder card says it
        if (key !== selected) this.shown = { id: ++this.lastId, projectKey: key, name: project.name, state: relocation.state, reason: relocation.reason };
      }
    }
    const shown = this.shown;
    const project = shown && projects.find((candidate) => candidate.key === shown.projectKey);
    if (!shown || !project || project.key === selected || project.relocation?.state !== shown.state) this.shown = undefined;
    return this.shown;
  }
}
