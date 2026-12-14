import { createRequire } from 'node:module';
import * as path from 'node:path';
import { defineConfig } from '@playwright/test';
import { PACKAGED_SPECS, packagedAppPath } from './e2e/desktop/support/packaged-app';
import { devElectronDist } from './scripts/dev-electron-binary.ts';

// Playwright launches require('electron'); on Windows that is the branded copy test:desktop writes, as for dev:desktop.
if (process.platform === 'win32' && packagedAppPath() === undefined) {
  process.env.ELECTRON_OVERRIDE_DIST_PATH = devElectronDist(path.dirname(createRequire(import.meta.url).resolve('electron/package.json')));
}

// A CI leg runs both projects in turn and uploads the parent folders, so neither run's results replace the other's.
const PROJECT = packagedAppPath() === undefined ? 'dev' : 'packaged';

// Desktop end-to-end suite (Electron driver); vitest never runs the e2e specs, and this config never loads src/.
// DAMOCLES_E2E_PACKAGED_APP selects the project: unset runs `dev` against dist/desktop/main.js, set runs `packaged` against that executable.
export default defineConfig({
  testDir: './e2e/desktop',
  globalSetup: './e2e/desktop/global-setup.ts',
  outputDir: `./dist/e2e-results/${PROJECT}`,
  // Each test launches its own Electron app and pi runtime; more workers than this starves the stub's streaming. Linux and
  // macOS give keyboard focus to one app's window and each test's app takes it on launch, so a parallel test there loses
  // native key presses.
  // WINDOWS_TWO_WORKER_RUN_RATIO in release-targets.test.ts holds only at two Windows workers (docs/release.md "Time limits").
  workers: process.platform === 'win32' ? 2 : 1,
  fullyParallel: true,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  // The CI retry only sorts a failure into flaky or broken and keeps the first attempt's trace; either one fails the run.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  // Below the suite steps' timeout-minutes in release.yml, so a hung run still writes its report (docs/release.md "Time limits").
  globalTimeout: process.env.CI ? 45 * 60_000 : 0,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `./dist/e2e-report/${PROJECT}` }]],
  projects: PROJECT === 'dev'
    ? [
        { name: 'dev', testMatch: '**/*.spec.ts' },
        // Review captures, not tests: dev never matches them; select them with --project=screenshots (docs/invariants.md "Tests").
        { name: 'screenshots', testMatch: '**/*.screenshots.ts', outputDir: './dist/e2e-results/screenshots' },
      ]
    : [{ name: 'packaged', testMatch: PACKAGED_SPECS.map((spec) => `**/${spec}`) }],
});
