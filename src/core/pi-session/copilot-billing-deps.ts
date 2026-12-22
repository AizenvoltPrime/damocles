// Imports nothing, so a test setup file can install deps without loading the modules a test mocks.
export interface CopilotBillingDeps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
}

let installed: CopilotBillingDeps = { fetch: (input, init) => fetch(input, init), now: () => Date.now() };

/** Replaces the process-wide deps every request with a Copilot sign-in uses unless given its own, and returns the ones it replaces. */
export function installCopilotBillingDeps(deps: CopilotBillingDeps): CopilotBillingDeps {
  const previous = installed;
  installed = deps;
  return previous;
}

export function copilotBillingDeps(): CopilotBillingDeps {
  return installed;
}
