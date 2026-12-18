// The data-* attributes theme CSS may select on, per region (docs/themes.md "Hooks"): names and values kept across versions,
// a value set that may only grow. Each sits strictly inside its region's scope root. A leaf module: it imports nothing.

export interface CssHook {
  // an attribute selector without a value, as a theme writes it before adding one
  readonly selector: string;
  // the values it takes; empty: only present or absent; null: it holds a name
  readonly values: readonly string[] | null;
  readonly meaning: string;
}

const AVATAR_HOOKS: readonly CssHook[] = [
  { selector: '[data-avatar]', values: ['letter', 'character'], meaning: 'On a project\'s avatar: `letter` for the project\'s initial on its color, `character` for the theme\'s character.' },
  { selector: '[data-character]', values: null, meaning: 'On a character avatar: the character\'s name.' },
  { selector: '[data-character-state]', values: ['idle', 'running', 'waiting'], meaning: 'On a character avatar: the state it shows.' },
  { selector: '[data-character-moving]', values: ['true', 'false'], meaning: 'On a character avatar: whether it moves now.' },
  { selector: '[data-selection]', values: ['outline', 'none'], meaning: 'On a character avatar: the character set\'s `selection`, how the selected project\'s character is marked.' },
];

// Must match CSS_REGIONS in schema.ts (css-hooks.test.ts).
export type CssHookRegion = 'transcript' | 'sidebar' | 'titlebar' | 'editorChrome' | 'terminalChrome' | 'composerStatus' | 'chatChrome';

// ComposerStatusStrip.vue's context ring bands, from the auto-compact trigger (contextWarningBands).
export const CONTEXT_BANDS = ['ok', 'warning', 'soft', 'critical'] as const;
export type ContextBand = (typeof CONTEXT_BANDS)[number];

export const CSS_HOOKS: Readonly<Record<CssHookRegion, readonly CssHook[]>> = {
  transcript: [
    { selector: '[data-tool-card]', values: [], meaning: 'On every tool card.' },
    { selector: '[data-tool]', values: null, meaning: 'On a tool card: the tool\'s own name, such as `Bash`, `Read`, `Edit`, `Agent`, `ThemeSet` or an MCP tool\'s full name.' },
    {
      selector: '[data-tool-status]',
      values: ['running', 'done', 'error', 'stopped', 'blocked'],
      meaning: 'On a tool card: `running` (started or about to), `done`, `error` (failed or denied), `stopped` (cancelled, never ran, or its outcome was not recorded) or `blocked` (waiting for your answer, or blocked by a rule). An agent or team card has the status of its agent or its run, not of the call that started it: a background agent\'s card is `running` until the agent ends, and a team\'s is `blocked` while a member waits for your answer.',
    },
    {
      selector: '[data-part]',
      values: ['header', 'tile', 'summary', 'body'],
      meaning: 'Inside a tool card: `header` (the card\'s top row), `tile` (the icon tile in it), `summary` (the call\'s one-line argument in it) and `body` (what the card shows below its header; a card with nothing there has none, and a folded detail still counts). Agent and team cards have `header` and `tile`.',
    },
    { selector: '[data-thinking]', values: ['streaming', 'done'], meaning: 'On every thinking block: `streaming` while the model thinks, else `done`.' },
    {
      selector: '[data-thinking-part]',
      values: ['header', 'text'],
      meaning: 'Inside a thinking block: `header` (its top row: the Thinking or Thought button with its seconds and arrow, and the effort badge) and `text` (the thought itself, shown while the block is open).',
    },
    {
      selector: '[data-effort]',
      values: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      meaning: 'On an effort badge, in a thinking block\'s header or above a reply\'s text: the thinking level the reply ran at.',
    },
    {
      selector: '[data-block]',
      values: ['user', 'reply', 'compaction', 'notice', 'design-result', 'artifact-check', 'artifact-access', 'background', 'empty'],
      meaning: 'On every other block of the transcript: `user` (your message\'s bubble, also pinned above the transcript), `reply` (a block of the reply\'s text, with its effort badge), `compaction` (the compaction marker: its divider and its card), `notice` (a notice card, named by `[data-notice]`), `design-result` (a design\'s result card), `artifact-check` (the check of the run\'s artifact pages), `artifact-access` (the line that records your answer to a page\'s access request), `background` (a background task result\'s label) and `empty` (the empty chat\'s welcome).',
    },
    { selector: '[data-reply]', values: ['streaming', 'done'], meaning: 'On a `reply` block: `streaming` while the model writes it, else `done`.' },
    {
      selector: '[data-notice]',
      values: ['cache-miss', 'compaction-aborted', 'thinking-dropped', 'cache-warming', 'forge-refused', 'error', 'auth-failure', 'refusal', 'design-brief'],
      meaning: 'On a `notice` block: `cache-miss` (the prompt cache missed), `compaction-aborted` (a compaction stopped before it finished), `thinking-dropped` (the provider dropped thinking blocks), `cache-warming` (a call kept the prompt cache alive), `forge-refused` (a git or forge tool was refused an account, under its tool card), `error` (a run\'s error), `auth-failure` (a call failed on an account\'s credential), `refusal` (the model declined to answer) and `design-brief` (a request the main chat relayed to a design chat).',
    },
    { selector: '[data-notice-tone]', values: ['info', 'warning', 'danger', 'design'], meaning: 'On a `notice` block: the tone its border and icon take.' },
  ],
  sidebar: [
    { selector: '[data-project-row]', values: [], meaning: 'On each project avatar of the project rail.' },
    { selector: '[data-project-state]', values: ['idle', 'running', 'waiting'], meaning: 'On a project avatar: `waiting` while one of its chats waits on you, else `running` while one runs, else `idle`.' },
    { selector: '[data-chat-row]', values: [], meaning: 'On each chat row of the Chats section.' },
    { selector: '[data-chat-state]', values: ['idle', 'running', 'waiting'], meaning: 'On a chat row: `waiting` while the chat waits on you, `running` while it runs, else `idle`.' },
    { selector: '[data-selected]', values: [], meaning: 'On the selected project avatar and its character or letter, and on the selected chat row.' },
    ...AVATAR_HOOKS,
  ],
  titlebar: [
    { selector: '[data-part]', values: ['brand', 'project', 'chat'], meaning: '`brand` (the Damocles button), `project` (the breadcrumb\'s project, its avatar and name) and `chat` (the breadcrumb\'s chat title, once the chat has one).' },
    ...AVATAR_HOOKS,
  ],
  editorChrome: [
    { selector: '[data-editor-tab]', values: [], meaning: 'On each editor tab.' },
    { selector: '[data-active]', values: [], meaning: 'On the active editor tab.' },
    { selector: '[data-dirty]', values: [], meaning: 'On a tab with unsaved changes.' },
    { selector: '[data-breadcrumb-item]', values: ['place', 'path', 'current'], meaning: 'On each shown item of the breadcrumbs: `place` (the project folder or worktree the file is in), `path` (each item before the last: the project or host, then the folders) and `current` (the last item: the file, or a page\'s host).' },
  ],
  terminalChrome: [
    { selector: '[data-terminal-row]', values: [], meaning: 'On each row of the terminal list.' },
    { selector: '[data-terminal-tab]', values: [], meaning: 'On the terminal header\'s tab, shown while the panel holds one terminal.' },
    { selector: '[data-active]', values: [], meaning: 'On the active terminal\'s row, and on the header\'s tab.' },
    { selector: '[data-status]', values: ['starting', 'running', 'exited', 'reconnecting', 'notResponding'], meaning: 'On a terminal row and the header\'s tab: the terminal\'s state.' },
    { selector: '[data-part]', values: ['title', 'summary'], meaning: 'In the terminal header: `title` (the Terminal heading) and `summary` (the active terminal\'s name and the terminal count, shown in place of the tab while the panel holds several).' },
  ],
  composerStatus: [
    {
      selector: '[data-part]',
      values: ['context', 'tokens', 'cache', 'turns', 'cost', 'log', 'indicator', 'activity', 'interrupt', 'elapsed'],
      meaning: 'In the strip: `context` (the context ring and its count, a button that opens the context menu), `tokens` (the tokens sent and received), `cache` (the cache hit rate, shown once there is one and the strip is wide enough), `turns` (the turn count, after the first turn), `cost` (the chat\'s cost) and `log` (the button that opens the chat\'s log). In the run status row: `indicator` (the spinner, or the dot while the run waits for you), `activity` (what the run is doing: its phrase or running tool with any hook, the wait for your answer, or a stop\'s wind-down), `interrupt` (the Esc to interrupt hint) and `elapsed` (the run\'s time).',
    },
    { selector: '[data-context-band]', values: [...CONTEXT_BANDS], meaning: 'On the `context` part: `ok`, then `warning`, `soft` and `critical` as the context fills toward the auto-compact point.' },
    {
      selector: '[data-run-status]',
      values: ['working', 'waiting', 'stopping'],
      meaning: 'On the run status row above the strip, shown while a run is on: `working`, `waiting` (the run waits for your answer) or `stopping` (a stopped run still winding down).',
    },
  ],
  chatChrome: [
    {
      selector: '[data-part]',
      values: ['title', 'status', 'action', 'mention', 'attach'],
      meaning: 'In the chat header: `title` (the chat\'s title), `status` (the dot beside it while the chat runs or waits for you) and `action` (each button of the header\'s toolbar). In the message box: `mention` (the @ button) and `attach` (the attach image button).',
    },
    {
      selector: '[data-chat-state]',
      values: ['idle', 'running', 'waiting'],
      meaning: 'In the chat header, on the row of the `title` and `status` parts, and on each starred tab: `waiting` while the chat waits on you, `running` while it runs, else `idle`. A starred tab whose chat\'s state is not known has none.',
    },
    { selector: '[data-starred-tab]', values: [], meaning: 'On each tab of the starred chats strip above the chat.' },
    { selector: '[data-current]', values: [], meaning: 'On the starred tab of the open chat.' },
    { selector: '[data-offline]', values: [], meaning: 'On a starred tab whose host is not connected.' },
    { selector: '[data-starred-group]', values: [], meaning: 'On each group of the starred chats strip, around its chip and its shown tabs.' },
    { selector: '[data-collapsed]', values: [], meaning: 'On a collapsed starred group, which shows its chip and, when it holds the open chat, that chat\'s tab.' },
  ],
};
