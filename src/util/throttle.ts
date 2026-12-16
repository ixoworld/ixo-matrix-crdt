/*
 * `throttle` / `debounce`, ported line for line from lodash 4.17.21
 * (https://github.com/lodash/lodash/blob/4.17.21/lodash.js, MIT,
 * Copyright OpenJS Foundation and other contributors).
 *
 * Replaces the full `lodash` dependency, of which this package only used
 * `throttle`. The algorithm is kept verbatim, including the 4.17.x fix that
 * clears the pending timer before re-arming it in a tight `maxWait` loop. The
 * standalone `lodash.throttle@4.1.1` package predates that fix, which is why
 * it is not used here.
 *
 * Differences from lodash, none reachable from this package: `wait` and
 * `maxWait` are converted with `Number(x) || 0` instead of lodash's
 * `toNumber(x) || 0` (identical for numbers), and `func` must be a function.
 */

export interface DebounceSettings {
	leading?: boolean;
	maxWait?: number;
	trailing?: boolean;
}

export interface ThrottleSettings {
	leading?: boolean;
	trailing?: boolean;
}

/** Same shape as lodash's `DebouncedFunc<T>`. */
export interface DebouncedFunc<T extends (...args: any[]) => any> {
	(...args: Parameters<T>): ReturnType<T> | undefined;
	cancel(): void;
	flush(): ReturnType<T> | undefined;
}

const FUNC_ERROR_TEXT = 'Expected a function';

function isObject(value: unknown): value is object {
	const type = typeof value;
	return value != null && (type == 'object' || type == 'function');
}

// lodash resolves `now` as `root.Date.now()` at call time, so mocked clocks apply.
const now = () => Date.now();

export function debounce<T extends (...args: any[]) => any>(func: T, wait?: number, options?: DebounceSettings): DebouncedFunc<T> {
	let lastArgs: any;
	let lastThis: any;
	let maxWait: number | undefined;
	let result: ReturnType<T> | undefined;
	let timerId: ReturnType<typeof setTimeout> | undefined;
	let lastCallTime: number | undefined;
	let lastInvokeTime = 0;
	let leading = false;
	let maxing = false;
	let trailing = true;

	if (typeof func != 'function') {
		throw new TypeError(FUNC_ERROR_TEXT);
	}
	const waitMs = Number(wait) || 0;
	if (isObject(options)) {
		leading = !!options.leading;
		maxing = 'maxWait' in options;
		maxWait = maxing ? Math.max(Number(options.maxWait) || 0, waitMs) : maxWait;
		trailing = 'trailing' in options ? !!options.trailing : trailing;
	}

	function invokeFunc(time: number) {
		const args = lastArgs;
		const thisArg = lastThis;

		lastArgs = lastThis = undefined;
		lastInvokeTime = time;
		result = func.apply(thisArg, args);
		return result;
	}

	function leadingEdge(time: number) {
		// Reset any `maxWait` timer.
		lastInvokeTime = time;
		// Start the timer for the trailing edge.
		timerId = setTimeout(timerExpired, waitMs);
		// Invoke the leading edge.
		return leading ? invokeFunc(time) : result;
	}

	function remainingWait(time: number) {
		const timeSinceLastCall = time - lastCallTime!;
		const timeSinceLastInvoke = time - lastInvokeTime;
		const timeWaiting = waitMs - timeSinceLastCall;

		return maxing ? Math.min(timeWaiting, maxWait! - timeSinceLastInvoke) : timeWaiting;
	}

	function shouldInvoke(time: number) {
		const timeSinceLastCall = time - lastCallTime!;
		const timeSinceLastInvoke = time - lastInvokeTime;

		// Either this is the first call, activity has stopped and we're at the
		// trailing edge, the system time has gone backwards and we're treating
		// it as the trailing edge, or we've hit the `maxWait` limit.
		return (
			lastCallTime === undefined ||
			timeSinceLastCall >= waitMs ||
			timeSinceLastCall < 0 ||
			(maxing && timeSinceLastInvoke >= maxWait!)
		);
	}

	function timerExpired() {
		const time = now();
		if (shouldInvoke(time)) {
			return trailingEdge(time);
		}
		// Restart the timer.
		timerId = setTimeout(timerExpired, remainingWait(time));
	}

	function trailingEdge(time: number) {
		timerId = undefined;

		// Only invoke if we have `lastArgs` which means `func` has been
		// debounced at least once.
		if (trailing && lastArgs) {
			return invokeFunc(time);
		}
		lastArgs = lastThis = undefined;
		return result;
	}

	function cancel() {
		if (timerId !== undefined) {
			clearTimeout(timerId);
		}
		lastInvokeTime = 0;
		lastArgs = lastCallTime = lastThis = timerId = undefined;
	}

	function flush() {
		return timerId === undefined ? result : trailingEdge(now());
	}

	function debounced(this: any, ...args: Parameters<T>) {
		const time = now();
		const isInvoking = shouldInvoke(time);

		lastArgs = args;
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		lastThis = this;
		lastCallTime = time;

		if (isInvoking) {
			if (timerId === undefined) {
				return leadingEdge(lastCallTime);
			}
			if (maxing) {
				// Handle invocations in a tight loop.
				clearTimeout(timerId);
				timerId = setTimeout(timerExpired, waitMs);
				return invokeFunc(lastCallTime);
			}
		}
		if (timerId === undefined) {
			timerId = setTimeout(timerExpired, waitMs);
		}
		return result;
	}
	debounced.cancel = cancel;
	debounced.flush = flush;
	return debounced;
}

export function throttle<T extends (...args: any[]) => any>(func: T, wait?: number, options?: ThrottleSettings): DebouncedFunc<T> {
	let leading = true;
	let trailing = true;

	if (typeof func != 'function') {
		throw new TypeError(FUNC_ERROR_TEXT);
	}
	if (isObject(options)) {
		leading = 'leading' in options ? !!options.leading : leading;
		trailing = 'trailing' in options ? !!options.trailing : trailing;
	}
	return debounce(func, wait, {
		leading: leading,
		maxWait: wait,
		trailing: trailing,
	});
}
