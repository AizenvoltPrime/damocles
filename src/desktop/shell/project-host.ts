import type { ShellHost, ShellProject } from '../preload/shell-channels';

/** A project's saved host (an SSH host, WSL distro or container); none for this computer or the loopback. */
export function projectHost(hosts: readonly ShellHost[], project: Pick<ShellProject, 'authority'> | undefined): ShellHost | undefined {
  return project === undefined ? undefined : hosts.find((host) => host.authorityKey === project.authority.key);
}
