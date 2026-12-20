import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ref } from 'vue';
import { setActivePinia, createPinia } from 'pinia';
import { createUIHandlers } from '../ui-handlers';
import type { HandlerContext, StoreContext } from '../../types';
import { useUIStore } from '@/stores/useUIStore';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { defined } from '@/__tests__/helpers';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';

const toastMock = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('vue-sonner', () => ({ toast: toastMock }));
const { chatHost, hostAction } = vi.hoisted(() => ({ chatHost: { value: undefined as unknown }, hostAction: vi.fn() }));
vi.mock('@/composables/useChatHost', () => ({ useChatHost: () => chatHost, chatHostAction: hostAction, chatOffline: () => undefined }));

const CONTENT = [{ type: 'text' as const, text: 'go' }];

type PromptReturned = Extract<ExtensionToWebviewMessage, { type: 'promptReturned' }>;

function returned(msg: Omit<PromptReturned, 'type' | 'content'> & Partial<Pick<PromptReturned, 'content'>>, restoreQueued = vi.fn()): void {
  const ctx = { stores: { uiStore: useUIStore(), streamingStore: useStreamingStore() } as unknown as StoreContext, refs: { chatInputRef: ref({ restoreQueued }) } } as unknown as HandlerContext;
  defined(createUIHandlers().promptReturned, 'promptReturned handler')({ type: 'promptReturned', content: CONTENT, ...msg }, ctx);
}

describe('promptReturned for a prompt pi refused before storing it', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastMock.info.mockClear();
  });

  it('takes its echo out of the transcript and puts it back in the composer', () => {
    const store = useStreamingStore();
    store.addUserMessage('earlier', false, undefined, undefined, 'c0', 0);
    store.addUserMessage(CONTENT, false, undefined, undefined, 'c1', 1);
    const restoreQueued = vi.fn();

    returned({ reason: 'promptRejected', correlationId: 'c1' }, restoreQueued);

    expect(store.messages.map((m) => m.correlationId)).toEqual(['c0']);
    expect(restoreQueued).toHaveBeenCalledWith(CONTENT);
    expect(toastMock.info).toHaveBeenCalledWith('Your message could not be sent, so it is back in the input. The chat says why.');
  });

  it('takes the echo out even when nothing comes back to the composer', () => {
    const store = useStreamingStore();
    store.addUserMessage('earlier', false, undefined, undefined, 'c0', 0);
    store.addUserMessage(CONTENT, false, undefined, undefined, 'c1', 1);
    const restoreQueued = vi.fn();

    returned({ reason: 'promptRejected', correlationId: 'c1', content: [] }, restoreQueued);

    expect(store.messages.map((m) => m.correlationId)).toEqual(['c0']);
    expect(restoreQueued).not.toHaveBeenCalled();
    expect(toastMock.info).not.toHaveBeenCalled();
  });

  it('names the provider to sign in to when the card names its account', () => {
    returned({ reason: 'promptRejected', correlationId: 'c1', account: 'xai' });

    expect(toastMock.info).toHaveBeenCalledWith("Sign in to xAI to send messages with this chat's model. Your message is back in the input.");
  });

  it('asks for an API key, never a sign-in, when the account takes only a key', () => {
    returned({ reason: 'promptRejected', correlationId: 'c1', account: 'deepseek' });

    expect(toastMock.info).toHaveBeenCalledWith("Add an API key for DeepSeek to send messages with this chat's model. Your message is back in the input.");
  });

  // this computer keeps the key from a host that would send it past its route, so a key the user adds would change nothing
  it('names the host\'s update, with Update, for an account whose key this computer withholds from the chat\'s host', () => {
    chatHost.value = { name: 'prod-1', computer: 'ALEXIOS-PC', keysWithheld: ['stepfun'], update: { phase: 'offer' } };
    try {
      returned({ reason: 'promptRejected', correlationId: 'c1', account: 'stepfun' });
      expect(toastMock.info).toHaveBeenCalledWith(
        "Needs a newer Damocles on prod-1 to send messages with this chat's model. Your message is back in the input.",
        { action: { label: 'Update', onClick: expect.any(Function) } },
      );
      (toastMock.info.mock.calls[0]![1] as { action: { onClick: () => void } }).action.onClick();
      expect(hostAction).toHaveBeenCalledWith('switchNow');
      toastMock.info.mockClear();
      // no switch to start: the words stay, with no action
      chatHost.value = { name: 'prod-1', computer: 'ALEXIOS-PC', keysWithheld: ['stepfun'] };
      returned({ reason: 'promptRejected', correlationId: 'c1', account: 'stepfun' });
      expect(toastMock.info).toHaveBeenCalledWith("Needs a newer Damocles on prod-1 to send messages with this chat's model. Your message is back in the input.");
    } finally {
      chatHost.value = undefined;
    }
  });
});

describe('promptReturned toast for a model the chat cannot run', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastMock.info.mockClear();
  });

  it('tells the user to set up the provider whose row settings open at, with the reason below', () => {
    returned({ reason: 'modelUnavailable', detail: { message: 'Add an API key for DeepSeek to use DeepSeek V4 Pro' }, account: 'deepseek' });

    expect(toastMock.info).toHaveBeenCalledWith(
      "Add an API key for DeepSeek to send messages with this chat's model. Your message is back in the input.",
      { description: 'Add an API key for DeepSeek to use DeepSeek V4 Pro' },
    );
  });

  it("names the key or sign-in core says a provider with no Accounts row takes, as its page opens", () => {
    returned({ reason: 'modelUnavailable', detail: { message: 'Add an API key for Lab to use Qwen3 32B' }, credential: { providerName: 'Lab', needs: 'apiKey' } });
    returned({ reason: 'modelUnavailable', detail: { message: 'Sign in to Radius to use R1' }, credential: { providerName: 'Radius', needs: 'signIn' } });

    expect(toastMock.info.mock.calls).toEqual([
      ["Add an API key for Lab to send messages with this chat's model. Your message is back in the input.", { description: 'Add an API key for Lab to use Qwen3 32B' }],
      ["Sign in to Radius to send messages with this chat's model. Your message is back in the input.", { description: 'Sign in to Radius to use R1' }],
    ]);
  });

  it('names the provider when nothing can run but one sign-in would let the chat run its model', () => {
    returned({ reason: 'modelSignInRequired', account: 'anthropic' });

    expect(toastMock.info).toHaveBeenCalledWith("Sign in to Anthropic to send messages with this chat's model. Your message is back in the input.");
  });

  it('asks for a pick in This chat only when no sign-in fixes it', () => {
    returned({ reason: 'modelUnavailable', detail: { message: 'Your GitHub Copilot plan does not include Opus 5.5 (GitHub Copilot)' } });

    expect(toastMock.info).toHaveBeenCalledWith('Pick a model this chat can run. Your message is back in the input.', {
      description: 'Your GitHub Copilot plan does not include Opus 5.5 (GitHub Copilot)',
    });
  });

  it('keeps the general sign-in title when no provider is named', () => {
    returned({ reason: 'modelSignInRequired' });

    expect(toastMock.info).toHaveBeenCalledWith('Sign in to a model provider in Models & accounts to send messages. Your message is back in the input.');
  });
});
