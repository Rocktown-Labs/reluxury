import { describe, expect, it } from "vitest";

import { createSaveQueue } from "@/lib/onboarding-save-queue";
import type { SaveQueue } from "@/lib/onboarding-save-queue";

interface Patch {
  confirmed: boolean;
  seq: number;
}
type Step = "profile" | "taxes" | "inventory";

interface Request {
  step: Step;
  patch: Partial<Patch>;
  resolve: () => void;
}

/** A fake server: each request stays open until the test resolves it. */
function fakeServer() {
  const stored = new Map<Step, Partial<Patch>>();
  const open: Request[] = [];
  const save = (step: Step, patch: Partial<Patch>) =>
    // eslint-disable-next-line promise/avoid-new -- a deferred write the test resolves later
    new Promise<void>((resolve) => {
      open.push({
        patch,
        resolve: () => {
          stored.set(step, patch);
          resolve();
        },
        step,
      });
    });
  return { open, save, stored };
}

async function tick() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

// Seeded PRNG (mulberry32). Bitwise ops are the algorithm, not a bug.
/* eslint-disable no-bitwise, unicorn/prefer-math-trunc, operator-assignment */
function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
/* eslint-enable no-bitwise, unicorn/prefer-math-trunc, operator-assignment */

/**
 * Runs random toggles and server responses in a seeded order. Returns the
 * first step whose last local change never reached the server, or null.
 */
async function runInterleaving(
  seed: number,
  build: (
    save: (s: Step, p: Partial<Patch>) => Promise<unknown>
  ) => SaveQueue<Step, Patch>
): Promise<string | null> {
  const random = mulberry32(seed);
  const server = fakeServer();
  const queue = build(server.save);
  const steps: Step[] = ["profile", "taxes", "inventory"];
  const desired = new Map<Step, Patch>();
  let seq = 0;

  for (let op = 0; op < 60; op += 1) {
    const roll = random();
    if (roll < 0.5 || server.open.length === 0) {
      const step = steps[Math.floor(random() * steps.length)];
      seq += 1;
      const patch = { confirmed: random() < 0.5, seq };
      desired.set(step, patch);
      queue.enqueue(step, patch);
      void queue.flush().catch(() => null);
    } else {
      const index = Math.floor(random() * server.open.length);
      const [request] = server.open.splice(index, 1);
      request.resolve();
    }
    await tick();
  }

  // Let every open write finish, in order, until the queue goes quiet.
  for (let guard = 0; guard < 500; guard += 1) {
    await tick();
    const next = server.open.shift();
    if (next) {
      next.resolve();
    } else if (queue.size === 0) {
      break;
    } else {
      void queue.flush().catch(() => null);
    }
  }

  for (const [step, patch] of desired) {
    if (server.stored.get(step)?.seq !== patch.seq) {
      return `${step} (wanted seq ${patch.seq}, server has ${server.stored.get(step)?.seq ?? "none"})`;
    }
  }
  return null;
}

describe("onboarding save queue", () => {
  it("saves the last change to each step under random interleavings", async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const lost = await runInterleaving(seed, (save) =>
        createSaveQueue<Step, Patch>(save)
      );
      expect(lost, `seed ${seed}`).toBeNull();
    }
  });

  it("saves a change to a step that was already written while another write was in flight", async () => {
    const server = fakeServer();
    const queue = createSaveQueue<Step, Patch>(server.save);

    queue.enqueue("profile", { confirmed: true, seq: 1 });
    void queue.flush();
    // profile is in flight; toggle taxes, then toggle profile back.
    queue.enqueue("taxes", { confirmed: true, seq: 2 });
    queue.enqueue("profile", { confirmed: false, seq: 3 });
    void queue.flush();

    server.open.shift()?.resolve(); // profile seq 1 finishes
    await tick();
    server.open.shift()?.resolve(); // the next write, whichever step it is
    await tick();
    server.open.shift()?.resolve();
    await tick();

    expect(server.stored.get("profile")?.seq).toBe(3);
    expect(server.stored.get("taxes")?.seq).toBe(2);
    expect(queue.size).toBe(0);
  });

  it("starts a new drain for a change made just after the queue emptied", async () => {
    const server = fakeServer();
    const queue = createSaveQueue<Step, Patch>(server.save);

    queue.enqueue("profile", { confirmed: true, seq: 1 });
    const first = queue.flush();
    server.open.shift()?.resolve();
    await first;

    // The previous drain has finished; this change must still be saved.
    queue.enqueue("taxes", { confirmed: true, seq: 2 });
    const second = queue.flush();
    await tick();
    server.open.shift()?.resolve();
    await second;

    expect(server.stored.get("taxes")?.seq).toBe(2);
    expect(queue.size).toBe(0);
  });

  it("keeps the change queued after a failed write so a retry saves it", async () => {
    const attempts: Partial<Patch>[] = [];
    let fail = true;
    const queue = createSaveQueue<Step, Patch>(async (_step, patch) => {
      attempts.push(patch);
      if (fail) {
        throw new Error("network");
      }
    });

    queue.enqueue("inventory", { confirmed: true, seq: 7 });
    await expect(queue.flush()).rejects.toThrow("network");
    expect(queue.size).toBe(1);

    fail = false;
    await queue.flush();
    expect(queue.size).toBe(0);
    expect(attempts.at(-1)?.seq).toBe(7);
  });
});
