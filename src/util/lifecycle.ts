/*
 * Minimal disposable primitives.
 *
 * Replaces the `lifecycle` namespace of `vscode-lib` (a re-export of VS Code's
 * `vs/base/common/lifecycle.ts`, MIT, Copyright (c) Microsoft Corporation),
 * which pulled ~160 KB of unrelated VS Code utilities into every consumer
 * bundle. Only the parts this package uses are kept, and they keep the same
 * runtime semantics:
 *
 * - `DisposableStore.dispose()` is guarded: a second call is a no-op.
 * - Children are disposed in registration order (Set insertion order). Every
 *   child is disposed even if an earlier one throws; one error is rethrown
 *   as-is, several are wrapped in a `MultiDisposeError`.
 * - Registering on an already disposed store does NOT dispose the object; it
 *   logs a warning and the object is not tracked (same as VS Code).
 * - `Disposable.dispose()` itself is not guarded, but delegates to its store,
 *   which is.
 * - `toDisposable(fn)` runs `fn` at most once.
 *
 * VS Code's disposable-leak tracking (disabled in vscode-lib) is not included.
 */

export interface IDisposable {
	dispose(): void;
}

export class MultiDisposeError extends Error {
	constructor(public readonly errors: any[]) {
		super(`Encountered errors while disposing of store. Errors: [${errors.join(', ')}]`);
	}
}

function isIterable<T = any>(thing: any): thing is Iterable<T> {
	return !!thing && typeof thing === 'object' && typeof thing[Symbol.iterator] === 'function';
}

/**
 * Dispose one disposable, or every disposable of an iterable (see the module
 * comment for the error semantics). Returns `[]` for arrays, the iterable for
 * other iterables, and the disposable itself otherwise.
 */
export function dispose<T extends IDisposable>(disposable: T): T;
export function dispose<T extends IDisposable>(disposable: T | undefined): T | undefined;
export function dispose<T extends IDisposable>(disposables: Array<T>): Array<T>;
export function dispose<T extends IDisposable>(disposables: ReadonlyArray<T>): ReadonlyArray<T>;
export function dispose<T extends IDisposable>(disposables: Iterable<T>): Iterable<T>;
export function dispose<T extends IDisposable>(arg: T | Iterable<T> | undefined): any {
	if (isIterable<T>(arg)) {
		const errors: any[] = [];

		for (const d of arg) {
			if (d) {
				try {
					d.dispose();
				} catch (e) {
					errors.push(e);
				}
			}
		}

		if (errors.length === 1) {
			throw errors[0];
		} else if (errors.length > 1) {
			throw new MultiDisposeError(errors);
		}

		return Array.isArray(arg) ? [] : arg;
	} else if (arg) {
		arg.dispose();
		return arg;
	}
}

/** Wrap a function as an `IDisposable` whose `dispose` runs `fn` at most once. */
export function toDisposable(fn: () => void): IDisposable {
	let didCall = false;
	return {
		dispose() {
			if (didCall) {
				return;
			}
			didCall = true;
			fn();
		},
	};
}

export class DisposableStore implements IDisposable {
	static DISABLE_DISPOSED_WARNING = false;

	private readonly _toDispose = new Set<IDisposable>();
	private _isDisposed = false;

	/**
	 * Dispose of all registered disposables and mark this object as disposed.
	 *
	 * Disposables added after this are not tracked (a warning is logged).
	 */
	public dispose(): void {
		if (this._isDisposed) {
			return;
		}
		this._isDisposed = true;
		this.clear();
	}

	/**
	 * Dispose of all registered disposables but do not mark this object as disposed.
	 */
	public clear(): void {
		try {
			dispose(this._toDispose.values());
		} finally {
			this._toDispose.clear();
		}
	}

	public add<T extends IDisposable>(o: T): T {
		if (!o) {
			return o;
		}
		if ((o as unknown as DisposableStore) === this) {
			throw new Error('Cannot register a disposable on itself!');
		}

		if (this._isDisposed) {
			if (!DisposableStore.DISABLE_DISPOSED_WARNING) {
				console.warn(
					new Error(
						'Trying to add a disposable to a DisposableStore that has already been disposed of. The added object will be leaked!',
					).stack,
				);
			}
		} else {
			this._toDispose.add(o);
		}

		return o;
	}
}

export abstract class Disposable implements IDisposable {
	private readonly _store = new DisposableStore();

	public dispose(): void {
		this._store.dispose();
	}

	protected _register<T extends IDisposable>(o: T): T {
		if ((o as unknown as Disposable) === this) {
			throw new Error('Cannot register a disposable on itself!');
		}
		return this._store.add(o);
	}
}
