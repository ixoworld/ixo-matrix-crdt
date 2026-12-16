import { describe, expect, it, vi } from "vitest";
import {
  Disposable,
  DisposableStore,
  dispose,
  IDisposable,
  MultiDisposeError,
  toDisposable,
} from "./lifecycle";

class Owner extends Disposable {
  public register<T extends IDisposable>(o: T): T {
    return this._register(o);
  }
}

describe("toDisposable", () => {
  it("runs the callback at most once", () => {
    const fn = vi.fn();
    const d = toDisposable(fn);
    d.dispose();
    d.dispose();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("dispose()", () => {
  it("disposes every entry of an array and returns a new empty array", () => {
    const calls: number[] = [];
    const arr = [1, 2, 3].map((n) => toDisposable(() => calls.push(n)));
    const ret = dispose(arr);
    expect(calls).toEqual([1, 2, 3]);
    expect(ret).toEqual([]);
    expect(ret).not.toBe(arr);
  });

  it("disposes a single disposable and returns it", () => {
    const d = { dispose: vi.fn() };
    expect(dispose(d)).toBe(d);
    expect(d.dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes all entries, rethrows a single error as-is", () => {
    const err = new Error("boom");
    const after = vi.fn();
    expect(() =>
      dispose([
        {
          dispose() {
            throw err;
          },
        },
        { dispose: after },
      ])
    ).toThrow(err);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("wraps several errors in a MultiDisposeError", () => {
    const e1 = new Error("one");
    const e2 = new Error("two");
    let caught: unknown;
    try {
      dispose([
        {
          dispose() {
            throw e1;
          },
        },
        {
          dispose() {
            throw e2;
          },
        },
      ]);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(MultiDisposeError);
    expect((caught as MultiDisposeError).errors).toEqual([e1, e2]);
  });
});

describe("DisposableStore", () => {
  it("disposes children once, in registration order", () => {
    const calls: string[] = [];
    const store = new DisposableStore();
    store.add(toDisposable(() => calls.push("a")));
    const b = { dispose: vi.fn(() => calls.push("b")) };
    store.add(b);
    store.add(b); // same object twice is tracked once
    store.add(toDisposable(() => calls.push("c")));

    store.dispose();
    store.dispose();

    expect(calls).toEqual(["a", "b", "c"]);
    expect(b.dispose).toHaveBeenCalledTimes(1);
  });

  it("returns the added object and ignores falsy values", () => {
    const store = new DisposableStore();
    const d = { dispose() {} };
    expect(store.add(d)).toBe(d);
    expect(store.add(undefined as unknown as IDisposable)).toBeUndefined();
  });

  it("does not dispose or track objects added after dispose, and warns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = new DisposableStore();
      store.dispose();
      const late = { dispose: vi.fn() };
      expect(store.add(late)).toBe(late);
      store.dispose();
      expect(late.dispose).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects registering itself", () => {
    const store = new DisposableStore();
    expect(() => store.add(store)).toThrow(
      "Cannot register a disposable on itself!"
    );
  });

  it("clear() disposes children but keeps the store usable", () => {
    const store = new DisposableStore();
    const first = { dispose: vi.fn() };
    store.add(first);
    store.clear();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    const second = { dispose: vi.fn() };
    store.add(second);
    store.dispose();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("Disposable", () => {
  it("disposes registered children once, in order, even if dispose is called twice", () => {
    const calls: number[] = [];
    const owner = new Owner();
    owner.register(toDisposable(() => calls.push(1)));
    owner.register({ dispose: () => calls.push(2) });
    owner.dispose();
    owner.dispose();
    expect(calls).toEqual([1, 2]);
  });

  it("_register returns its argument and rejects itself", () => {
    const owner = new Owner();
    const d = { dispose() {} };
    expect(owner.register(d)).toBe(d);
    expect(() => owner.register(owner)).toThrow(
      "Cannot register a disposable on itself!"
    );
  });

  it("subclass field initializers can _register (store exists before them)", () => {
    const child = { dispose: vi.fn() };
    class WithField extends Disposable {
      public readonly field = this._register(child);
    }
    const w = new WithField();
    expect(w.field).toBe(child);
    w.dispose();
    expect(child.dispose).toHaveBeenCalledTimes(1);
  });
});
