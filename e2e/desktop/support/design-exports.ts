import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { send } from './artifacts';
import { approveDesign, DESIGN_APP, grounding, startDesignChat } from './design';
import { chatIdOf, expect } from './fixtures';
import { seedStubModel, type HermeticHome } from './hermetic';
import { call, type OpenAIStub } from './openai-stub';
import { openProjectChat, setPageSize } from './screenshots';
import { awaitTurnEnd } from './ui';

// A static design finished over several versions, for the export specs: its screens are plain pages, so no journey gates them.

/** design.md of a static design at the fixture app's base, md and xl widths (390, 768 and 1280 px), xl its main size. */
export const STATIC_DESIGN_MD = ['---', 'app: Laravel 11, Inertia, Vue 3, Tailwind 4', 'viewports:', '  primary: xl', '  checked: [base, md, xl]', '  journey: []', '---', '# Export', '', 'Plain screens for the export specs.', ''].join('\n');

/** A static screen titled `title`, exactly `height` CSS px tall, `heading` its first line. */
export const staticScreen = (id: string, title: string, height: number, heading = title): string => [
  '<!doctype html>',
  `<html lang="en" data-ds-screen="${id}" data-ds-states="default">`,
  `<head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="../tokens.css"><style>html, body, h1 { margin: 0; }</style></head>`,
  `<body><main style="height: ${height}px; background: linear-gradient(var(--color-muted), var(--color-primary))">`,
  `<h1>${heading}</h1>`,
  '</main></body></html>',
  '',
].join('\n');

export interface FinishedDesign {
  readonly parent: Page;
  readonly design: Page;
  readonly folder: string;
  readonly designChatId: string;
}

/**
 * A main chat whose static design chat, titled `title`, finished one version per entry of `versions`: the files that version
 * writes, by path below the design folder. The first version also writes `designMd`.
 */
export async function finishedStaticDesign(app: ElectronApplication, home: HermeticHome, stub: OpenAIStub, title: string, versions: readonly Readonly<Record<string, string>>[], designMd = STATIC_DESIGN_MD): Promise<FinishedDesign> {
  const writes = (dir: string, files: Readonly<Record<string, string>>) => Object.entries(files).map(([file, content]) => call('write', { path: path.join(dir, file), content }));
  const parent = await openProjectChat(app, home.project);
  // tall enough that the virtualized transcripts keep every card of the runs mounted
  await setPageSize(parent, 900, 6000);
  const { design, folder } = await startDesignChat(app, parent, stub, home, {
    fidelity: 'Static mockup',
    title,
    script: (dir) => [...grounding(dir, designMd), ...writes(dir, versions[0]!), call('FinishDesign', { summary: 'The screens.' }), { chunks: ['Read design v1.'] }],
  });
  await setPageSize(design, 900, 6000);
  for (const [index, files] of versions.entries()) {
    const version = index + 1;
    if (version > 1) {
      stub.replies.push(...writes(folder, files), call('FinishDesign', { summary: `Version ${version}.` }), { chunks: [`Read design v${version}.`] });
      await send(design, `Make version ${version}`);
    }
    await approveDesign(design);
    await expect(design.getByTestId('design-header-version')).toHaveText(`v${version}`, { timeout: 60_000 });
    await awaitTurnEnd(design);
    await expect(parent.getByText(`Read design v${version}.`, { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(parent);
  }
  return { parent, design, folder, designChatId: await chatIdOf(app, design) };
}

/** Before a launch: the stub model and the fixture app every design spec copies into its project. */
export function seedDesignProject(home: HermeticHome, stub: OpenAIStub): void {
  seedStubModel(home, stub.baseUrl);
  fs.cpSync(DESIGN_APP, home.project, { recursive: true });
}
