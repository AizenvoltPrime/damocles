# Security policy

## Supported versions

Security fixes go into the latest release of the desktop app and the VS Code extension. Older versions get no fixes; the desktop app updates itself unless you turned automatic update checks off.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the [Security tab](https://github.com/AizenvoltPrime/damocles/security) and choose **Report a vulnerability**. Do not open a public issue for a vulnerability.

Include the Damocles version, your operating system, the steps to reproduce, and what an attacker gains.

## What happens next

- The maintainer acknowledges the report within 14 days.
- The fix ships in a new release, and the advisory is published on GitHub with credit to the reporter unless they ask otherwise.
- If the report is not a vulnerability, the maintainer explains why in the report thread.

## Scope

In scope: the Damocles desktop app, the VS Code extension, the remote server packages and the `damocles` CLI built from this repository.

Out of scope: vulnerabilities in model providers, MCP servers, or other third-party services Damocles connects to. Report those to their owners. A vulnerability in a dependency that affects Damocles is in scope.
