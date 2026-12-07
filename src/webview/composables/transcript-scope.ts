import type { InjectionKey } from 'vue';

/** Provided as true by a row of the main transcript: a tool card is a theme scope root only under one, never in a dialog. */
export const IN_TRANSCRIPT: InjectionKey<boolean> = Symbol('inTranscript');

// A notice's data-notice and data-notice-tone hook values: CSS_HOOKS and docs/themes.md "Hooks" list each member.
export type TranscriptNoticeKind = 'cache-miss' | 'compaction-aborted' | 'thinking-dropped' | 'cache-warming' | 'forge-refused' | 'error' | 'auth-failure' | 'refusal' | 'design-brief';
export type TranscriptNoticeTone = 'info' | 'warning' | 'danger' | 'design';
