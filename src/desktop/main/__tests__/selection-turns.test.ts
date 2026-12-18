import { describe, expect, it } from 'vitest';
import { SelectionTurns } from '../selection-turns';

describe('SelectionTurns', () => {
  it('drops a project selection a later selection overtook while its presence check ran', async () => {
    const turns = new SelectionTurns();
    const selected: string[] = [];
    const selectProject = async (key: string, presenceCheck: Promise<void>): Promise<void> => {
      const turn = turns.begin();
      await presenceCheck;
      if (turn.current()) selected.push(key);
      turn.settle();
    };
    let answerSlowShare!: () => void;
    const slow = selectProject('A', new Promise<void>((resolve) => { answerSlowShare = resolve; }));
    await selectProject('B', Promise.resolve());
    answerSlowShare();
    await slow;
    expect(selected).toEqual(['B']);
  });

  it('lets a re-check no selection asked for neither run while a selection is in flight nor overtake one that starts after it', async () => {
    const turns = new SelectionTurns();
    const selected: string[] = [];
    const select = async (key: string, presenceCheck: Promise<void>): Promise<void> => {
      const turn = turns.begin();
      await presenceCheck;
      if (turn.current()) selected.push(key);
      turn.settle();
    };
    const recheck = async (key: string, presenceCheck: Promise<void>): Promise<void> => {
      const current = turns.join();
      if (!current) return;
      await presenceCheck;
      if (current()) selected.push(key);
    };
    let answerB!: () => void;
    const userSelectsB = select('B', new Promise<void>((resolve) => { answerB = resolve; }));
    await recheck('A', Promise.resolve());
    answerB();
    await userSelectsB;
    expect(selected).toEqual(['B']);

    let answerLate!: () => void;
    const lateRecheck = recheck('B', new Promise<void>((resolve) => { answerLate = resolve; }));
    await select('C', Promise.resolve());
    answerLate();
    await lateRecheck;
    expect(selected).toEqual(['B', 'C']);
  });

  it('aborts the signal taken during a selection once a later selection begins, and only then', () => {
    const turns = new SelectionTurns();
    turns.begin();
    const overtaken = turns.overtaking();
    expect(turns.overtaking()).toBe(overtaken);
    turns.join();
    expect(overtaken.aborted).toBe(false);
    turns.begin();
    expect(overtaken.aborted).toBe(true);
    expect(turns.overtaking().aborted).toBe(false);
  });

  // a parked chat chosen while its host is offline opens once that host connects, after the close of the transcript shown meanwhile reselected its project
  it('keeps a selection the user started the user\'s latest through a selection that follows another action, until the user starts another', () => {
    const turns = new SelectionTurns();
    const chosen = turns.begin();
    chosen.settle();
    const afterClose = turns.begin(false);
    afterClose.settle();
    expect(chosen.current()).toBe(false);
    expect(chosen.userCurrent()).toBe(true);
    expect(afterClose.userCurrent()).toBe(false);
    turns.begin().settle();
    expect(chosen.userCurrent()).toBe(false);
  });
});
