// Required into a dev launch's main process ahead of the app (LaunchOptions.require): from hold() until release(), main takes
// no chat page's saved state, as when a page hears of a change after main did, so main acts on the state it last took.
const { app } = require('electron');

// PANEL_CHANNELS.setState
const CHANNEL = 'damocles:panel:set-state';
let holding = false;
const held = [];

app.on('web-contents-created', (_event, contents) => {
  const wrapped = new Map();
  const on = contents.ipc.on.bind(contents.ipc);
  const removeListener = contents.ipc.removeListener.bind(contents.ipc);
  contents.ipc.on = (channel, listener) => {
    if (channel !== CHANNEL) return on(channel, listener);
    const wrapper = (event, ...args) => {
      if (holding) held.push(() => listener(event, ...args));
      else listener(event, ...args);
    };
    wrapped.set(listener, wrapper);
    return on(channel, wrapper);
  };
  contents.ipc.removeListener = (channel, listener) => removeListener(channel, wrapped.get(listener) ?? listener);
});

globalThis.__e2eChatStates = {
  hold: () => {
    holding = true;
  },
  held: () => held.length,
  release: () => {
    holding = false;
    for (const take of held.splice(0)) take();
  },
};
