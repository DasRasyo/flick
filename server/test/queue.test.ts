import { describe, expect, it } from "vitest";
import { BusyError, PRIORITY, PriorityQueue } from "../src/util/queue.js";

function holder() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { gate, release };
}

describe("PriorityQueue.run", () => {
  it("refuses capped work at maxWaiting, uncapped work never", async () => {
    const q = new PriorityQueue(2);
    const h = holder();
    const jobs = [q.run(PRIORITY.normal, () => h.gate)];
    jobs.push(q.run(PRIORITY.normal, async () => {}, { capped: true }));
    jobs.push(q.run(PRIORITY.normal, async () => {}, { capped: true }));
    await expect(q.run(PRIORITY.normal, async () => {}, { capped: true })).rejects.toBeInstanceOf(BusyError);
    jobs.push(q.run(PRIORITY.high, async () => {})); // uncapped
    expect(q.waitingCount).toBe(3);
    h.release();
    await Promise.all(jobs);
    expect(q.waitingCount).toBe(0);
  });

  it("takes an aborted job out of the queue at once: rejected, never run, no longer counted against the cap", async () => {
    const q = new PriorityQueue(2);
    const h = holder();
    const head = q.run(PRIORITY.normal, () => h.gate);
    const ctl = new AbortController();
    let ran = 0;
    const dropped = [0, 1].map(() =>
      q.run(PRIORITY.normal, async () => void ran++, { capped: true, signal: ctl.signal, abortError: () => new Error("late") }).catch((e: Error) => e.message),
    );
    await expect(q.run(PRIORITY.normal, async () => {}, { capped: true })).rejects.toBeInstanceOf(BusyError);
    ctl.abort();
    expect(await Promise.all(dropped)).toEqual(["late", "late"]);
    expect(q.waitingCount).toBe(0);
    // Room again while the head job still runs.
    const fresh = q.run(PRIORITY.normal, async () => "ok", { capped: true });
    expect(q.waitingCount).toBe(1);
    // Already aborted: refused without queueing.
    await expect(q.run(PRIORITY.normal, async () => {}, { signal: ctl.signal })).rejects.toThrow("aborted");
    h.release();
    await head;
    expect(await fresh).toBe("ok");
    expect(ran).toBe(0);
  });

  it("an abort after the job started changes nothing", async () => {
    const q = new PriorityQueue(2);
    const h = holder();
    const ctl = new AbortController();
    const job = q.run(PRIORITY.normal, async () => {
      await h.gate;
      return 1;
    }, { signal: ctl.signal });
    ctl.abort();
    h.release();
    expect(await job).toBe(1);
  });

  it("applies a per-call `max` instead of maxWaiting", async () => {
    const q = new PriorityQueue(2);
    const h = holder();
    const jobs = [q.run(PRIORITY.normal, () => h.gate)];
    for (let i = 0; i < 2; i++) jobs.push(q.run(PRIORITY.normal, async () => {}, { capped: true }));
    // Default cap reached, but a call with max 4 still gets in (twice).
    jobs.push(q.run(PRIORITY.high, async () => {}, { capped: true, max: 4 }));
    jobs.push(q.run(PRIORITY.high, async () => {}, { capped: true, max: 4 }));
    expect(q.waitingCount).toBe(4);
    await expect(q.run(PRIORITY.high, async () => {}, { capped: true, max: 4 })).rejects.toBeInstanceOf(BusyError);
    await expect(q.run(PRIORITY.normal, async () => {}, { capped: true })).rejects.toBeInstanceOf(BusyError);
    // A smaller per-call max is honored too.
    await expect(q.run(PRIORITY.high, async () => {}, { capped: true, max: 1 })).rejects.toBeInstanceOf(BusyError);
    h.release();
    await Promise.all(jobs);
  });

  it("never refuses when idle, even with max 0", async () => {
    const q = new PriorityQueue(0);
    await expect(q.run(PRIORITY.normal, async () => 7, { capped: true, max: 0 })).resolves.toBe(7);
  });

  it("runs a simulated claim's send ahead of later simulations (slow-chain fairness)", async () => {
    const q = new PriorityQueue(100);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const busy = q.run(PRIORITY.normal, async () => { await gate; order.push("running"); });
    const sims = [1, 2, 3].map((n) => q.run(PRIORITY.normal, async () => { order.push(`sim${n}`); }));
    const send = q.run(PRIORITY.send, async () => { order.push("send1"); });
    release();
    await Promise.all([busy, send, ...sims]);
    expect(order).toEqual(["running", "send1", "sim1", "sim2", "sim3"]);
    expect(PRIORITY.high).toBeLessThan(PRIORITY.send);
    expect(PRIORITY.send).toBeLessThan(PRIORITY.normal);
  });

  it("an uncapped send still runs when capped simulations filled the queue", async () => {
    const q = new PriorityQueue(2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const running = q.run(PRIORITY.normal, async () => { await gate; }, { capped: true });
    const sims = [1, 2].map(() => q.run(PRIORITY.normal, async () => {}, { capped: true }));
    await expect(q.run(PRIORITY.normal, async () => {}, { capped: true })).rejects.toBeInstanceOf(BusyError);
    const send = q.run(PRIORITY.send, async () => "sent");
    release();
    await expect(send).resolves.toBe("sent");
    await Promise.all([running, ...sims]);
  });
});
