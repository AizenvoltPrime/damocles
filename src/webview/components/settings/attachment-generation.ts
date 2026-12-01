import { computed, inject, provide, type InjectionKey, type Ref } from 'vue';

const ATTACHMENT_GENERATION: InjectionKey<Readonly<Ref<number>>> = Symbol('attachmentGeneration');

// VS Code's settings view is never re-attached
const NEVER_REATTACHED = computed(() => 0);

/** The desktop settings overlay's attachment: no answer to a request sent under an earlier one arrives, so a page clears the request ids it waits on when this changes. */
export function provideAttachmentGeneration(generation: Readonly<Ref<number>>): void {
  provide(ATTACHMENT_GENERATION, generation);
}

/** The settings view's attachment generation; a constant outside the desktop overlay. */
export function useAttachmentGeneration(): Readonly<Ref<number>> {
  return inject(ATTACHMENT_GENERATION, NEVER_REATTACHED);
}
