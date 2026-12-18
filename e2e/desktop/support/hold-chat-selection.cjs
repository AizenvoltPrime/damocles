// Required into a dev launch's main process ahead of the app (LaunchOptions.require): from hold() until release(), the shell's
// chat selections wait before main runs them, as behind a busy core, so a selection can land after what the test does meanwhile.
const { ipcMain } = require('electron');

// SHELL_CHANNELS.chatsSelect
const CHANNEL = 'damocles:shell:chats:select';
let holding = false;
const held = [];

const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => handle(channel, channel !== CHANNEL ? handler : async (event, ...args) => {
  if (holding) await new Promise((resolve) => held.push(resolve));
  return handler(event, ...args);
});

globalThis.__e2eChatSelection = {
  hold: () => {
    holding = true;
  },
  held: () => held.length,
  release: () => {
    holding = false;
    for (const go of held.splice(0)) go();
  },
};
