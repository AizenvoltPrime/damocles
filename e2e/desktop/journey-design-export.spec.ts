import * as fs from 'node:fs';
import * as path from 'node:path';
import { finishedStaticDesign, seedDesignProject, staticScreen } from './support/design-exports';
import { expect, test } from './support/fixtures';
import { fitViewport, JOURNEY_VIEWPORTS, seedViewport } from './support/journeys';
import { startOpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { shellPage } from './support/shell';
import { clickRowAction } from './support/shell-ui';
import { answerSaveDialog } from './support/ui';

// Journey S1 of the design export dialog's Image format; docs/development.md, Journey specs, names the specs that cover its
// other items.

const SCREENS = ['Home', 'Product', 'Cart', 'Checkout', 'Search', 'Account'] as const;
// tall enough that each image takes four capture slices, so the twelve renders still run when Cancel is pressed
const SCREEN_HEIGHT = 16_000;
const files = (heading: string): Record<string, string> => Object.fromEntries(SCREENS.map((title, index) => [
  `screens/S${index + 1}-${title.toLowerCase()}.html`,
  staticScreen(`S${index + 1}`, title, SCREEN_HEIGHT, index === 0 ? heading : title),
]));

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S1 journey at ${viewport.name}: Image counts screens and sizes, a single image says so, and Cancel stops a running export with nothing saved`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(600_000);
    const stub = await startOpenAIStub();
    try {
      seedDesignProject(home, stub);
      seedViewport(home, viewport);
      const { app } = await launch();
      const shell = await shellPage(app);
      const made = await finishedStaticDesign(app, home, stub, 'Shop', [files('Welcome'), files('Welcome back'), files('Hello again')]);
      await fitViewport(app, viewport);
      const overlay = await readyOverlay(app);
      await clickRowAction(shell, made.designChatId, 'menu');
      await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
      const dialog = overlay.getByRole('dialog', { name: 'Export Shop', exact: true });
      await expect(dialog).toBeVisible({ timeout: 30_000 });

      await dialog.getByRole('radio', { name: 'Image', exact: true }).click();
      await expect(dialog.getByText('6 images: 6 screens × 1 size, saved as a .zip', { exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'None', exact: true }).click();
      await expect(dialog.getByText('Tick at least one screen to export.', { exact: true })).toBeVisible();
      await dialog.getByRole('checkbox', { name: 'Home', exact: true }).click();
      await expect(dialog.getByText('1 image, saved as a PNG', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Export image…', exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'Select all', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'Export images…', exact: true })).toBeVisible();
      await dialog.getByRole('checkbox', { name: 'Tablet 768', exact: true }).click();
      await expect(dialog.getByText('12 images: 6 screens × 2 sizes, saved as a .zip', { exact: true })).toBeVisible();

      const zip = path.join(home.root, 'shop-v3-png.zip');
      await answerSaveDialog(app, zip);
      await dialog.getByRole('button', { name: 'Export images…', exact: true }).click();
      const running = overlay.getByRole('dialog', { name: 'Exporting Shop v3 as PNG', exact: true });
      await expect(running.getByTestId('design-export-build')).toHaveText(/^Building pages \d+ of 6$/, { timeout: 60_000 });
      // the render line shows from Go; Cancel must land once a render runs, not during the build
      await expect(running.getByTestId('design-export-render-step')).toHaveAttribute('data-at', 'now', { timeout: 60_000 });
      await running.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(running).toBeHidden();
      // the temp file the images streamed into goes once the cancel reaches the write
      await expect.poll(() => fs.readdirSync(home.root).filter((name) => name.startsWith('.shop-v3-png.zip') || name === 'shop-v3-png.zip')).toEqual([]);
    } finally {
      await stub.close();
    }
  });
}
