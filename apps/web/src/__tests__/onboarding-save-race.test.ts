import { describe, expect, it } from "vitest";

import { createSaveQueue } from "@/lib/onboarding-save-queue";
import type { SaveQueue } from "@/lib/onboarding-save-queue";

interface Patch {
  confirmed: boolean;
  seq: number;
}
type Step = "inventory" | "profile";
type Save = (step: Step, patch: Partial<Patch>) => Promise<unknown>;

/**
 * Verbatim shape of the sync loop in master's OwnerChecklist
 * (apps/web/src/components/guided-onboarding.tsx). It is a closure inside a
 * React component, so the test copies it rather than importing it.
 */
function masterSyncLoop(save: Save): SaveQueue<Step, Patch> {
  const pending = new Map<Step, Patch>();
  let syncing = false;
  const sync = async () => {
    if (syncing) {
      return;
    }
    syncing = true;
    try {
      for (const [step, patch] of pending) {
        await save(step, patch);
        if (pending.get(step) === patch) {
          pending.delete(step);
        } else {
          const next = pending.get(step);
          pending.delete(step);
          if (next) {
            pending.set(step, next);
          }
        }
      }
    } finally {
      syncing = false;
    }
  };
  return {
    enqueue(step, patch) {
      pending.set(step, { ...pending.get(step), ...patch } as Patch);
    },
    flush: sync,
    get size() {
      return pending.size;
    },
  };
}

/** Server that keeps each write open until the test resolves it. */
function openServer() {
  const stored = new Map<Step, Partial<Patch>>();
  const open: { step: Step; patch: Partial<Patch>; done: () => void }[] = [];
  const save: Save = (step, patch) =>
    // The test resolves this write when it decides, so the promise is held open.
    // eslint-disable-next-line promise/avoid-new
    new Promise<void>((resolve) => {
      open.push({
        done: () => {
          stored.set(step, patch);
          resolve();
        },
        patch,
        step,
      });
    });
  return { open, save, stored };
}

async function settle() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/**
 * The sequence from the review: toggle A (p1) and let it start saving, toggle
 * B while A is in flight, then toggle A again (p2) while A is still in flight.
 * Then finish every write. Returns the step/seq pairs that did not reach the server.
 */
async function runAbaSequence(build: (save: Save) => SaveQueue<Step, Patch>) {
  const server = openServer();
  const queue = build(server.save);
  const p1 = { confirmed: true, seq: 1 };
  const q1 = { confirmed: true, seq: 2 };
  const p2 = { confirmed: false, seq: 3 };
  const wanted = new Map<Step, Patch>([
    ["inventory", p2],
    ["profile", q1],
  ]);

  queue.enqueue("inventory", p1);
  void queue.flush().catch(() => null);
  await settle();
  queue.enqueue("profile", q1);
  void queue.flush().catch(() => null);
  await settle();
  queue.enqueue("inventory", p2);
  void queue.flush().catch(() => null);
  await settle();

  for (let guard = 0; guard < 50; guard += 1) {
    const next = server.open.shift();
    if (next) {
      next.done();
      await settle();
    } else if (queue.size === 0) {
      break;
    } else {
      void queue.flush().catch(() => null);
      await settle();
    }
  }

  const lost: string[] = [];
  for (const [step, patch] of wanted) {
    if (server.stored.get(step)?.seq !== patch.seq) {
      lost.push(
        `${step} wanted seq ${patch.seq}, server has ${server.stored.get(step)?.seq ?? "none"}`
      );
    }
  }
  return lost;
}

describe("autosave race: A, B, A while A is saving", () => {
  it("master's sync loop (old) keeps every change", async () => {
    expect(await runAbaSequence(masterSyncLoop)).toEqual([]);
  });

  it("createSaveQueue (new) keeps every change", async () => {
    expect(
      await runAbaSequence((save) => createSaveQueue<Step, Patch>(save))
    ).toEqual([]);
  });
});
