import { describe, expect, it } from 'vitest';
import { STAGE_MARKER, stageLineReader } from '../stage-lines';

describe('a fixed stage\'s status lines', () => {
  // remove-server.ts refuses a parameter holding a control character, and every stage's json_str writes one as DEL
  it('show a control character of a name, which the stage writes as DEL, as U+FFFD', () => {
    const arrived: string[] = [];
    const { lines, push } = stageLineReader({ log: () => undefined, onLine: (line) => arrived.push(line) });
    push(Buffer.from(`${STAGE_MARKER}{"kind":"notice","code":"deleteFailed","params":{"entry":"/home/a\x7fb"}}\n`));
    expect(lines).toEqual(['{"kind":"notice","code":"deleteFailed","params":{"entry":"/home/a\uFFFDb"}}']);
    expect(arrived).toEqual(lines);
  });
});
