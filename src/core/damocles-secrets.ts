// The secret-holding entries of a Damocles home, relative to the home with '/'; a test holds them against control-files.ts's
// registry.

// How Make private reads an entry: sshKeys, a folder of Damocles' key files, one item per private key; piAuth, pi's sign-in
// file, one item per provider; mcpOAuth, a folder of MCP authorizations, one generic item; browserProfile, one profile folder;
// browserProfiles, a folder of profiles, one item per profile; configFile, a file the user may have typed tokens into, which
// is named and never deleted.
export type SecretEntryKind = 'sshKeys' | 'piAuth' | 'mcpOAuth' | 'browserProfile' | 'browserProfiles' | 'configFile';

export interface SecretEntry {
  readonly kind: SecretEntryKind;
  readonly path: string;
}

export function damoclesSecretEntries(): readonly SecretEntry[] {
  return [
    { kind: 'sshKeys', path: 'ssh' },
    { kind: 'piAuth', path: 'pi/agent/auth.json' },
    { kind: 'mcpOAuth', path: 'mcp/oauth' },
    { kind: 'browserProfile', path: 'browser-profile' },
    { kind: 'browserProfiles', path: 'browser-profiles' },
    { kind: 'configFile', path: 'mcp.json' },
    { kind: 'configFile', path: 'pi/agent/models.json' },
  ];
}
