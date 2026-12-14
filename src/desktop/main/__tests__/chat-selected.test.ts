import { describe, expect, it } from 'vitest';
import { chatSelected, type ChatSelectedSteps } from '../chat-selected';

describe('chatSelected', () => {
  it('the chat\'s layout applies before the tab swaps', () => {
    const calls: string[] = [];
    const steps = (decided: boolean): ChatSelectedSteps<string> => ({
      applyLayout: (chat) => {
        calls.push(`layout:${chat}`);
        return decided;
      },
      editor: (chat, { layoutDecided }) => calls.push(`editor:${chat}:${layoutDecided}`),
      artifactTabs: (chat, swapPages, { layoutDecided }) => {
        calls.push(`artifacts:${chat}:${layoutDecided}`);
        swapPages();
      },
      designPreviews: (chat, swapPages, { layoutDecided }) => {
        calls.push(`designs:${chat}:${layoutDecided}`);
        swapPages();
      },
      browserTabs: (chat, { layoutDecided }) => calls.push(`pages:${chat}:${layoutDecided}`),
    });
    chatSelected(steps(true), 'a');
    chatSelected(steps(false), undefined);
    expect(calls).toEqual([
      'layout:a', 'editor:a:true', 'artifacts:a:true', 'designs:a:true', 'pages:a:true',
      'layout:undefined', 'editor:undefined:false', 'artifacts:undefined:false', 'designs:undefined:false', 'pages:undefined:false',
    ]);
  });
});
