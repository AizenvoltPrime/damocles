// The slots every walk of the process lists and reads in (docs/link-index.md "What is indexed").

// Listings and link reads in flight at once across every walk of the process: half of libuv's default pool of four, so the checks' own reads still get threads.
export const WALK_CONCURRENCY = 2;
// Slots the background reads (another computer's folders, the credential folders' tables) hold at most, so this computer's checks keep one.
const BACKGROUND_SLOTS = 1;
let freeSlots = WALK_CONCURRENCY;
let backgroundBusy = 0;
const slotWaiters: Array<() => void> = [];
const backgroundWaiters: Array<() => void> = [];

/** Hands free slots to the waiting reads, this computer's first. */
function grantSlots(): void {
  while (freeSlots > 0) {
    const next = slotWaiters.shift();
    if (next !== undefined) {
      freeSlots--;
      next();
      continue;
    }
    if (backgroundBusy >= BACKGROUND_SLOTS) return;
    const background = backgroundWaiters.shift();
    if (background === undefined) return;
    freeSlots--;
    backgroundBusy++;
    background();
  }
}

/** Runs `read` in one of the process's WALK_CONCURRENCY slots, first come first served, a `background` read only once no other waits. */
export async function inSlot<T>(read: () => Promise<T>, background = false): Promise<T> {
  await new Promise<void>((resolve) => {
    (background ? backgroundWaiters : slotWaiters).push(resolve);
    grantSlots();
  });
  try {
    return await read();
  } finally {
    freeSlots++;
    if (background) backgroundBusy--;
    grantSlots();
  }
}
