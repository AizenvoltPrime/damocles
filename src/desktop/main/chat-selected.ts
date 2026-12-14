export interface SwitchOptions {
  // the chat's saved layout, its own or its project's last-changed, decided whether the editor pane shows
  readonly layoutDecided: boolean;
}

// What a chat switch runs, in the order chatSelected calls them.
export interface ChatSelectedSteps<Chat> {
  // shows the chat's saved layout; true when it had one
  readonly applyLayout: (chat: Chat | undefined) => boolean;
  readonly editor: (chat: Chat | undefined, options: SwitchOptions) => void;
  // each page tab swap runs the next once its own selection moved (ArtifactTabs, DesignPreviews, BrowserTabs)
  readonly artifactTabs: (chat: Chat | undefined, swapPages: () => void, options: SwitchOptions) => void;
  readonly designPreviews: (chat: Chat | undefined, swapPages: () => void, options: SwitchOptions) => void;
  readonly browserTabs: (chat: Chat | undefined, options: SwitchOptions) => void;
}

/** The views' chat switch: the chat's layout first, so the tab swaps leave the editor pane as a saved layout has it. */
export function chatSelected<Chat>(steps: ChatSelectedSteps<Chat>, chat: Chat | undefined): void {
  const options: SwitchOptions = { layoutDecided: steps.applyLayout(chat) };
  steps.editor(chat, options);
  steps.artifactTabs(chat, () => steps.designPreviews(chat, () => steps.browserTabs(chat, options), options), options);
}
