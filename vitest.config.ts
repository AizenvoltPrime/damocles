import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import * as os from 'os';
import * as path from 'path';

const cpuCount = os.cpus().length;
const testWorkers = Math.max(1, Math.min(6, Math.floor(cpuCount / 2)));

const tests = (dirs: string[]): string[] => dirs.map((dir) => `${dir}/**/*.{test,spec}.ts`);

const sharedTest = {
  globals: true,
  root: '.',
  globalSetup: ['src/__mocks__/test-home.global-setup.ts'],
  // hermetic-home redirects the home through process.env, which a worker thread cannot do.
  pool: 'forks' as const,
  // the slowest plain test takes 2.6 s alone, and up to five times that beside a full run's other workers
  testTimeout: 15_000,
  // A test's markup must not reach the network (src/webview/__tests__/test-dom-network.test.ts).
  environmentOptions: {
    happyDOM: {
      settings: {
        disableIframePageLoading: true,
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
      },
    },
  },
};

// hermetic-home must run first, before any setup that could import paths.ts.
const hermeticHome = 'src/__mocks__/hermetic-home.setup.ts';
const fakePlatform = 'src/__mocks__/fake-platform.setup.ts';

// Main, core and the extension import the stage scripts as text, as esbuild's text loader bundles them (esbuild.config.ts).
const stageScriptText = {
  name: 'stage-script-text',
  enforce: 'pre' as const,
  transform: (code: string, id: string) => (/\.(sh|ps1)$/.test(id) ? { code: `export default ${JSON.stringify(code)};`, map: null } : undefined),
};

const sharedAlias = { '@shared': path.resolve(import.meta.dirname, 'src/shared') };
const webviewAlias = { '@': path.resolve(import.meta.dirname, 'src/webview') };

export default defineConfig({
  test: {
    maxWorkers: testWorkers,
    minWorkers: 1,
    projects: [
      {
        // No `vscode` alias: a core file that imports vscode fails to resolve, since no runtime package exists.
        // `@` is there because parity tests join a core producer to the webview handler that consumes its messages.
        plugins: [stageScriptText],
        resolve: { alias: { ...sharedAlias, ...webviewAlias } },
        test: {
          ...sharedTest,
          name: 'core',
          // scripts/ tests need no host; release-targets.test.ts reports drift between scripts/release-targets.ts and the release workflow matrix.
          include: [...tests(['src/core', 'src/platform', 'src/shared', 'src/remote']), 'scripts/**/*.test.ts'],
          setupFiles: [hermeticHome, fakePlatform],
          // a bench runs once, in the project whose tree it measures; one run beside another doubles its times
          benchmark: { include: ['src/core/**/*.bench.ts'] },
        },
      },
      {
        plugins: [stageScriptText],
        resolve: {
          alias: {
            ...sharedAlias,
            'vscode': path.resolve(import.meta.dirname, 'src/__mocks__/vscode.ts'),
          },
        },
        test: {
          ...sharedTest,
          name: 'vscode',
          include: tests(['src/vscode']),
          benchmark: { include: ['src/vscode/**/*.bench.ts'] },
          setupFiles: [hermeticHome, fakePlatform],
        },
      },
      {
        plugins: [stageScriptText],
        resolve: {
          alias: {
            ...sharedAlias,
            // a core host test feeds what a panel posts to the real chat page stores
            ...webviewAlias,
            'electron': path.resolve(import.meta.dirname, 'src/__mocks__/electron-unmocked.ts'),
          },
        },
        test: {
          ...sharedTest,
          name: 'desktop',
          // Each suite mocks electron with vi.mock; without one, the alias above fails the suite.
          include: ['src/desktop/**/__tests__/**/*.test.ts'],
          benchmark: { include: ['src/desktop/**/*.bench.ts'] },
          // The shell is a Vue app; its tests run in the webview project.
          exclude: ['src/desktop/shell/**'],
          environment: 'node',
          setupFiles: [hermeticHome, fakePlatform],
        },
      },
      {
        plugins: [vue()],
        resolve: { alias: { ...sharedAlias, ...webviewAlias } },
        test: {
          ...sharedTest,
          name: 'webview',
          include: tests(['src/webview', 'src/desktop/shell']),
          // its ES modules import without file extensions, which only a bundler resolves, so Vite transforms it as the build does
          server: { deps: { inline: ['@material/material-color-utilities'] } },
          setupFiles: [hermeticHome, fakePlatform, 'src/webview/__tests__/vitest.setup.ts'],
          benchmark: { include: ['src/webview/**/*.bench.ts'] },
        },
      },
    ],
  },
});
