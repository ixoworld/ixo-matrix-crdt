import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Emitter, Event } from "./event";
import { DisposableStore, IDisposable } from "./lifecycle";

describe("Emitter", () => {
  it("delivers fired values to listeners in subscription order", () => {
    const emitter = new Emitter<number>();
    const calls: string[] = [];
    emitter.event((v) => calls.push(`a${v}`));
    emitter.event((v) => calls.push(`b${v}`));
    emitter.fire(1);
    emitter.fire(2);
    expect(calls).toEqual(["a1", "b1", "a2", "b2"]);
  });

  it("returns the same event function every time", () => {
    const emitter = new Emitter<void>();
    expect(emitter.event).toBe(emitter.event);
  });

  it("fire() without listeners is a no-op", () => {
    const emitter = new Emitter<void>();
    expect(() => emitter.fire()).not.toThrow();
  });

  it("binds thisArgs when given, and calls with undefined this otherwise", () => {
    const emitter = new Emitter<void>();
    const ctx = { name: "ctx" };
    const seen: unknown[] = [];
    emitter.event(function (this: unknown) {
      seen.push(this);
    }, ctx);
    emitter.event(function (this: unknown) {
      seen.push(this);
    });
    emitter.fire();
    expect(seen).toEqual([ctx, undefined]);
  });

  it("subscribing the same function twice calls it twice; each subscription is removed separately", () => {
    const emitter = new Emitter<void>();
    const fn = vi.fn();
    const first = emitter.event(fn);
    emitter.event(fn);
    emitter.fire();
    expect(fn).toHaveBeenCalledTimes(2);
    first.dispose();
    first.dispose();
    emitter.fire();
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("pushes the subscription into a disposables array", () => {
    const emitter = new Emitter<void>();
    const fn = vi.fn();
    const disposables: IDisposable[] = [];
    const sub = emitter.event(fn, undefined, disposables);
    expect(disposables).toEqual([sub]);
    disposables.forEach((d) => d.dispose());
    emitter.fire();
    expect(fn).not.toHaveBeenCalled();
  });

  it("adds the subscription to a DisposableStore", () => {
    const emitter = new Emitter<void>();
    const fn = vi.fn();
    const store = new DisposableStore();
    emitter.event(fn, undefined, store);
    store.dispose();
    emitter.fire();
    expect(fn).not.toHaveBeenCalled();
  });

  it("does not call listeners added during a fire for that event", () => {
    const emitter = new Emitter<number>();
    const late = vi.fn();
    emitter.event(() => {
      emitter.event(late);
    });
    emitter.fire(1);
    expect(late).not.toHaveBeenCalled();
    emitter.fire(2);
    expect(late).toHaveBeenCalledWith(2);
  });

  it("still delivers the current event to listeners removed during the fire", () => {
    const emitter = new Emitter<number>();
    const second = vi.fn();
    let secondSub: IDisposable | undefined;
    emitter.event(() => secondSub!.dispose());
    secondSub = emitter.event(second);
    emitter.fire(1);
    expect(second).toHaveBeenCalledTimes(1);
    emitter.fire(2);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("nested fires share one delivery queue (outer deliveries first)", () => {
    const emitter = new Emitter<number>();
    const calls: string[] = [];
    emitter.event((v) => {
      calls.push(`a${v}`);
      if (v === 1) {
        emitter.fire(2);
      }
    });
    emitter.event((v) => calls.push(`b${v}`));
    emitter.fire(1);
    expect(calls).toEqual(["a1", "b1", "a2", "b2"]);
  });

  it("dispose() drops listeners and pending deliveries; subscription dispose afterwards is harmless", () => {
    const emitter = new Emitter<void>();
    const second = vi.fn();
    const sub = emitter.event(() => emitter.dispose());
    emitter.event(second);
    emitter.fire();
    expect(second).not.toHaveBeenCalled();
    expect(() => sub.dispose()).not.toThrow();
    emitter.dispose();
    emitter.fire();
    expect(second).not.toHaveBeenCalled();
  });

  describe("listener errors", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keep delivering to other listeners and rethrow asynchronously", () => {
      const emitter = new Emitter<void>();
      const after = vi.fn();
      emitter.event(() => {
        throw new Error("listener failed");
      });
      emitter.event(after);
      expect(() => emitter.fire()).not.toThrow();
      expect(after).toHaveBeenCalledTimes(1);
      expect(() => vi.runAllTimers()).toThrow(/listener failed/);
    });

    it("ignore VS Code style 'Canceled' errors", () => {
      const emitter = new Emitter<void>();
      emitter.event(() => {
        const e = new Error("Canceled");
        e.name = "Canceled";
        throw e;
      });
      emitter.fire();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("Event.once / Event.toPromise", () => {
  it("once() calls the listener only for the first event and unsubscribes", () => {
    const emitter = new Emitter<number>();
    const fn = vi.fn();
    Event.once(emitter.event)(fn);
    emitter.fire(1);
    emitter.fire(2);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(1);
  });

  it("once() binds thisArgs and registers the subscription in disposables", () => {
    const emitter = new Emitter<void>();
    const ctx = {};
    let seen: unknown;
    const disposables: IDisposable[] = [];
    Event.once(emitter.event)(
      function (this: unknown) {
        seen = this;
      },
      ctx,
      disposables
    );
    expect(disposables).toHaveLength(1);
    emitter.fire();
    expect(seen).toBe(ctx);
  });

  it("toPromise() resolves with the next fired value", async () => {
    const emitter = new Emitter<string>();
    const p = Event.toPromise(emitter.event);
    emitter.fire("first");
    emitter.fire("second");
    await expect(p).resolves.toBe("first");
  });
});
