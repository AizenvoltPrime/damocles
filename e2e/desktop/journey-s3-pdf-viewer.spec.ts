import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, test } from './support/fixtures';
import { fitViewport, JOURNEY_VIEWPORTS, seedViewport } from './support/journeys';
import { viewerPage } from './support/media';
import { LEASE_MAIL_SHOWN, LEASE_WEB_URL, leaseAgreement, LINKS_PAGE, TENANT_FIELD } from './support/pdf-fixtures';
import { annotationsShown, clickInView, openPdf, questionClosed, untilPdf } from './support/pdf-view';
import { openProjectChat } from './support/screenshots';
import { overlayPage, shellPage } from './support/shell';
import { answerSaveDialog } from './support/ui';

// Journey S3 of the PDF viewer design on a generated lease-agreement.pdf: the toolbar and the filled strip in the window, the
// "Tenant name" field and the links by role and name in the isolated view, and the link question in the overlay. A link is
// clicked with input main sees, as a user's click is; Save a Copy… answers main's Save dialog with a stub. docs/development.md,
// Journey specs, names the specs that cover its other items.

const NAME = 'lease-agreement.pdf';
const QUESTION = `Open this address from ${NAME}?`;
const FILLED = 'Filled fields are kept only in a copy.';

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S3 journey at ${viewport.name}: filling Tenant name shows the strip, the page field and Next, the zoom menu, each link asking with its address before Cancel, and Save a Copy… clearing the strip`, async ({ home, launch }) => {
    test.setTimeout(240_000);
    const file = path.join(home.project, 'Lettings', 'contracts', '2025', NAME);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await leaseAgreement());
    seedViewport(home, viewport);
    const { app } = await launch();
    await fitViewport(app, viewport);
    await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    await openPdf(app, `Lettings/contracts/2025/${NAME}`);
    await untilPdf(app, { status: 'ready', page: 1 });

    // The design's journey starts on page 4, where the form and the links are.
    const pageField = shell.getByLabel('Page number', { exact: true });
    await pageField.fill(String(LINKS_PAGE));
    await pageField.press('Enter');
    await untilPdf(app, { page: LINKS_PAGE });
    await annotationsShown(app, LINKS_PAGE);
    const view = await viewerPage(app);
    await view.getByLabel(TENANT_FIELD, { exact: true }).fill('Maria Papadopoulou');
    await expect(shell.getByText(FILLED, { exact: true })).toBeVisible();

    await shell.getByRole('button', { name: 'Next page', exact: true }).click();
    await expect(pageField).toHaveValue('5');

    await shell.getByRole('button', { name: /^Zoom: Fit width, \d+%$/ }).click();
    const overlay = await overlayPage(app);
    await overlay.getByRole('menu', { name: 'Zoom', exact: true }).getByRole('menuitemradio', { name: '125%', exact: true }).click();
    await expect(shell.getByRole('button', { name: 'Zoom: 125%', exact: true })).toBeVisible();

    // The links are on page 4, the page the design's view showed them on.
    await shell.getByRole('button', { name: 'Previous page', exact: true }).click();
    await expect(pageField).toHaveValue(String(LINKS_PAGE));
    await annotationsShown(app, LINKS_PAGE);
    const dialog = overlay.getByRole('alertdialog', { name: QUESTION, exact: true });

    await expect(view.getByRole('link', { name: 'example.com/lease/terms', exact: true })).toHaveCount(1);
    await clickInView(app, 'a[aria-label="example.com/lease/terms"]');
    await expect(dialog).toBeVisible();
    await expect(overlay.getByText(LEASE_WEB_URL, { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden();
    await questionClosed(app, overlay);

    await expect(view.getByRole('link', { name: 'lettings@example.com', exact: true })).toHaveCount(1);
    await clickInView(app, 'a[aria-label="lettings@example.com"]');
    await expect(overlay.getByText(LEASE_MAIL_SHOWN, { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).press('Escape');
    await expect(dialog).toBeHidden();

    // Save a Copy… beside the original, as main's Save dialog offers it.
    await answerSaveDialog(app, path.join(path.dirname(file), 'lease-agreement (filled).pdf'));
    await shell.getByRole('button', { name: 'Save a Copy…', exact: true }).click();
    await expect(shell.getByText(FILLED, { exact: true })).toBeHidden();
  });
}
