import { beforeAll, describe, expect, it } from 'vitest';
import { initPiLoader } from '../pi-loader';
import { relayedControlRefusal } from '../relayed-control-check';

beforeAll(async () => {
  await initPiLoader();
});

describe("this computer's control-file check of a relayed call", () => {
  // DesignParityCapture is Damocles' own tool, relayed by the browser relay and named in no catalog
  it("judges a relayed call as Damocles' own tool, never reading its url as a path an extension's tool may walk", async () => {
    expect(await relayedControlRefusal('DesignParityCapture', { url: '~', width: 1280 }, false)).toBeUndefined();
  });
});
