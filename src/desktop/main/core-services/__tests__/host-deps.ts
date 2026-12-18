import * as path from 'node:path';
import type { Disposable } from '../../../../platform/disposable';
import { NO_USER_RELAYS, type HostServicesDeps, type HostUi } from '../host-services';
import { englishText } from '../../../../shared/localized-text';

const none = (): Disposable => ({ dispose: () => undefined });
const refuse = (): never => {
  throw new Error('not in this test');
};

const noRunner = (): Promise<never> => Promise.reject(new Error('No design runner'));

/** What HostServices needs besides main's services that these tests do not exercise: paths, logs, language, power, UI and designs. */
export function hostExtras(overrides: { readonly ui?: Partial<HostUi>; readonly endedCores?: HostServicesDeps['endedCores'] } = {}): Pick<HostServicesDeps, 'paths' | 'logs' | 'endedCores' | 'worktreeRecords' | 'language' | 'render' | 'power' | 'ui' | 'divert' | 'user' | 'refusedPosts' | 'textOnlyPosts' | 'showSession' | 'openDesignPreview' | 'openArtifactTab' | 'openArtifactGallery' | 'designRender'> {
  const dist = (name: string): string => path.resolve('/app/dist', name);
  return {
    render: englishText,
    paths: {
      resourceRoot: path.resolve('/app'),
      unpackedRoot: path.resolve('/app'),
      workers: {
        compass: dist('compass-worker.js'),
        usageStats: dist('usage-stats-worker.js'),
        sentinel: dist('sentinel.js'),
        processLauncher: dist('process-launcher-worker.js'),
        memoryIntegrity: dist('memory-integrity-worker.js'),
        sessionMetaIndex: dist('session-meta-index-worker.js'),
        voiceExtract: dist('voice-extract-worker.js'),
        walkChild: dist('walk-child.js'),
        diff: dist('diff-worker.js'),
      },
      watchWorker: dist('watch-worker.js'),
      askpass: { askpass: dist('askpass/askpass.sh'), sshAskpass: dist('askpass/ssh-askpass.sh'), node: path.resolve('/app/node'), main: dist('askpass-main.js') },
    },
    logs: { dir: path.resolve('/userData/logs'), echo: false },
    endedCores: overrides.endedCores ?? [],
    worktreeRecords: [],
    language: { current: () => 'en', onDidChange: none },
    power: { onSuspend: none, onResume: none },
    ui: {
      showLog: refuse,
      trash: refuse,
      ask: refuse,
      askpass: refuse,
      chooseForgeAccount: refuse,
      worktrees: {
        reviewSetup: refuse,
        runSetup: refuse,
        showSetupTerminal: refuse,
        endTerminals: refuse,
        confirmHandOff: refuse,
        showRefusal: refuse,
        showApplyConflicts: refuse,
      },
      ...overrides.ui,
    },
    divert: () => false,
    user: NO_USER_RELAYS,
    refusedPosts: new Set(),
    textOnlyPosts: new Set(),
    showSession: async () => undefined,
    openDesignPreview: () => undefined,
    openArtifactTab: () => undefined,
    openArtifactGallery: () => undefined,
    designRender: { capture: noRunner, render: noRunner, probe: noRunner, journey: noRunner, replay: noRunner, artifactCheck: noRunner, artifactRender: noRunner },
  };
}
