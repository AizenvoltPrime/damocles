import { activeChat, expect, test } from './support/fixtures';
import { seedStubModel, writeUserSettings } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { browserTabs, chromeEnv, clickPageCanvas, openPage, pageFramesShown, startSite, systemChrome } from './support/browser';
import { pressKeys, PRIMARY } from './support/shell';
import { chatInput } from './support/ui';

// Field a selects all on click; field b selects "cut me", so a second cut would also delete the "|" before it.
const FORM = `<!doctype html><title>form</title>
<style>body{margin:0}input{position:absolute;left:0;width:100%;height:40vh;font:24px sans-serif;box-sizing:border-box}</style>
<input id="a" value="keep this" style="top:0" onclick="this.select()">
<input id="b" value="stay|cut me" style="top:50vh" onclick="this.setSelectionRange(5, 11)">
<script>
const a = document.getElementById('a');
const b = document.getElementById('b');
let at = '-';
const show = () => { document.title = at + ' a:[' + a.value + '] b:[' + b.value + ']'; };
for (const field of [a, b]) {
  field.addEventListener('input', show);
  field.addEventListener('click', () => { at = field.id + ':' + field.selectionStart + '-' + field.selectionEnd; show(); });
}
show();
</script>`;

test('a page field takes pasted text once, copy reaches the system clipboard, and cut removes the selection once, through the native key path', async ({ clipboard, home, launch }) => {
  const chrome = systemChrome();
  test.skip(chrome === undefined, 'No system-wide Chrome or Edge is installed on this runner, and the browser feature launches the installed browser by channel.');
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  const site = await startSite(() => 'unused', {
    '/form': (res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(FORM);
    },
  });
  try {
    seedStubModel(home, stub.baseUrl);
    writeUserSettings(home, { 'damocles.browser.enabled': true });
    const { app } = await launch({ env: chromeEnv() });
    const chat = await activeChat(app);
    await expect(chatInput(chat)).toBeVisible();
    await openPage(app, chat, `${site.url}/form`);
    await pageFramesShown(app);
    const [page] = await browserTabs(app);
    const urlPart = `/panel/${page!.id}/`;
    const title = async (): Promise<string> => (await browserTabs(app))[0]!.title;

    // On macOS pressKeys posts real key events, which reach the Edit menu that runs Cmd+V, C and X there.
    await clickPageCanvas(app, urlPart, 0.5, 0.2);
    await expect.poll(title).toBe('a:0-9 a:[keep this] b:[stay|cut me]');
    await clipboard.writeText(app, 'pasted Ω 123');
    await pressKeys(app, urlPart, 'V', [PRIMARY]);
    await expect.poll(title).toBe('a:0-9 a:[pasted Ω 123] b:[stay|cut me]');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await title()).toBe('a:0-9 a:[pasted Ω 123] b:[stay|cut me]');

    await clickPageCanvas(app, urlPart, 0.5, 0.2);
    await expect.poll(title).toBe('a:0-12 a:[pasted Ω 123] b:[stay|cut me]');
    await clipboard.writeText(app, 'before copy');
    await pressKeys(app, urlPart, 'C', [PRIMARY]);
    await expect.poll(() => clipboard.readText(app)).toBe('pasted Ω 123');

    await clickPageCanvas(app, urlPart, 0.5, 0.7);
    await expect.poll(title).toBe('b:5-11 a:[pasted Ω 123] b:[stay|cut me]');
    await pressKeys(app, urlPart, 'X', [PRIMARY]);
    await expect.poll(() => clipboard.readText(app)).toBe('cut me');
    await expect.poll(title).toBe('b:5-11 a:[pasted Ω 123] b:[stay|]');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await title()).toBe('b:5-11 a:[pasted Ω 123] b:[stay|]');

    if (process.platform === 'darwin') return;
    // Windows and Linux also copy on Ctrl+Insert, paste on Shift+Insert and cut on Shift+Delete
    await clickPageCanvas(app, urlPart, 0.5, 0.2);
    await expect.poll(title).toBe('a:0-12 a:[pasted Ω 123] b:[stay|]');
    await clipboard.writeText(app, 'before copy');
    await pressKeys(app, urlPart, 'Insert', ['control']);
    await expect.poll(() => clipboard.readText(app)).toBe('pasted Ω 123');
    await clipboard.writeText(app, 'inserted');
    await pressKeys(app, urlPart, 'Insert', ['shift']);
    await expect.poll(title).toBe('a:0-12 a:[inserted] b:[stay|]');
    await clickPageCanvas(app, urlPart, 0.5, 0.2);
    await expect.poll(title).toBe('a:0-8 a:[inserted] b:[stay|]');
    await pressKeys(app, urlPart, 'Delete', ['shift']);
    await expect.poll(() => clipboard.readText(app)).toBe('inserted');
    await expect.poll(title).toBe('a:0-8 a:[] b:[stay|]');
  } finally {
    await site.close();
    await stub.close();
  }
});
