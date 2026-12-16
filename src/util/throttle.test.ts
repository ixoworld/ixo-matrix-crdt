import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { debounce, throttle } from "./throttle";

// Expected behaviour follows lodash 4.17.21 (`_.throttle` / `_.debounce`).
describe("throttle (lodash 4.17.21 semantics)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("invokes on the leading edge and once more on the trailing edge", () => {
    const fn = vi.fn((x: number) => x * 2);
    const t = throttle(fn, 100);

    expect(t(1)).toBe(2); // leading call runs synchronously
    expect(t(2)).toBe(2); // throttled: returns last result
    expect(t(3)).toBe(2);
    expect(fn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith(3); // trailing call uses latest args

    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("invokes at most once per wait under continuous calls", () => {
    const start = Date.now();
    const at: number[] = [];
    const t = throttle(() => at.push(Date.now() - start), 100);
    for (let i = 0; i < 50; i++) {
      t();
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(1000);
    // Calls every 10 ms for 500 ms: leading call, then one per 100 ms window,
    // the last one being the trailing call. Same timestamps as lodash 4.17.21.
    expect(at).toEqual([0, 100, 200, 300, 400, 500]);
  });

  it("a single call does not produce a trailing call", () => {
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t();
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("calls again on the leading edge after the wait has passed", () => {
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t();
    vi.advanceTimersByTime(150);
    t();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("preserves `this` and arguments", () => {
    const seen: unknown[] = [];
    const obj = {
      t: throttle(function (this: unknown, a: number, b: string) {
        seen.push(this, a, b);
      }, 100),
    };
    obj.t(1, "x");
    expect(seen).toEqual([obj, 1, "x"]);
  });

  it("cancel() drops the pending trailing call and resets the leading edge", () => {
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t();
    t();
    t.cancel();
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
    t();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("flush() runs the pending trailing call immediately", () => {
    const fn = vi.fn((x: number) => x);
    const t = throttle(fn, 100);
    t(1);
    t(2);
    expect(t.flush()).toBe(2);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("honours leading: false and trailing: false", () => {
    const noLeading = vi.fn();
    const a = throttle(noLeading, 100, { leading: false });
    a();
    expect(noLeading).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(noLeading).toHaveBeenCalledTimes(1);

    const noTrailing = vi.fn();
    const b = throttle(noTrailing, 100, { trailing: false });
    b();
    b();
    vi.advanceTimersByTime(500);
    expect(noTrailing).toHaveBeenCalledTimes(1);
  });

  it("treats a clock that went backwards as the trailing edge", () => {
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t();
    vi.setSystemTime(1_000_000 - 50);
    t();
    // isInvoking and maxing -> invoked immediately (lodash tight-loop branch)
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws for a non-function", () => {
    expect(() => throttle(undefined as unknown as () => void, 1)).toThrow(
      TypeError
    );
  });
});

describe("debounce (lodash 4.17.21 semantics)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("invokes once after calls stop for `wait` ms (trailing only by default)", () => {
    const fn = vi.fn();
    const d = debounce(fn, 100);
    d(1);
    vi.advanceTimersByTime(50);
    d(2);
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenLastCalledWith(2);
  });

  it("maxWait forces an invocation during continuous calls", () => {
    const fn = vi.fn();
    const d = debounce(fn, 100, { maxWait: 200 });
    for (let i = 0; i < 25; i++) {
      d();
      vi.advanceTimersByTime(10);
    }
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
