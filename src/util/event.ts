/*
 * Minimal typed event emitter.
 *
 * Replaces the `event` namespace of `vscode-lib` (a re-export of VS Code's
 * `vs/base/common/event.ts`, MIT, Copyright (c) Microsoft Corporation). Only
 * what this package uses is kept (`Event<T>`, `Event.once`, `Event.toPromise`,
 * `Emitter<T>` without options), with the same runtime semantics:
 *
 * - Subscribing returns an `IDisposable`; disposing it removes that one
 *   subscription (idempotent). The same function may be subscribed twice and
 *   is then called twice.
 * - `thisArgs` (when truthy) is the `this` of the listener call.
 * - `disposables` receives the subscription: `DisposableStore#add` or
 *   `Array#push`.
 * - `fire` snapshots the current listeners into a delivery queue shared by
 *   nested `fire` calls, then drains it: listeners added during a fire are not
 *   called for that event, listeners removed during a fire still receive it.
 * - A throwing listener does not stop delivery; the error is rethrown
 *   asynchronously (`setTimeout`), except VS Code "Canceled" errors, which are
 *   ignored.
 * - `Emitter#dispose` drops all listeners and pending deliveries (idempotent).
 *
 * VS Code's listener-leak monitor and profiling (both off by default in
 * vscode-lib) are not included.
 */
import { DisposableStore, IDisposable, toDisposable } from './lifecycle';

/**
 * To an event a function with one or zero parameters
 * can be subscribed. The event is the subscriber function itself.
 */
export interface Event<T> {
	(listener: (e: T) => any, thisArgs?: any, disposables?: IDisposable[] | DisposableStore): IDisposable;
}

/**
 * Given an event, returns another event which only fires once.
 */
function once<T>(event: Event<T>): Event<T> {
	return (listener, thisArgs = null, disposables?) => {
		// we need this, in case the event fires during the listener call
		let didFire = false;
		let result: IDisposable | undefined = undefined;
		result = event(
			e => {
				if (didFire) {
					return;
				} else if (result) {
					result.dispose();
				} else {
					didFire = true;
				}

				return listener.call(thisArgs, e);
			},
			null,
			disposables,
		);

		if (didFire) {
			result.dispose();
		}

		return result;
	};
}

/** Resolves with the next value the event fires. */
function toPromise<T>(event: Event<T>): Promise<T> {
	return new Promise(resolve => once(event)(resolve));
}

export const Event = {
	once,
	toPromise,
};

function isCanceledError(error: any): boolean {
	return error instanceof Error && error.name === 'Canceled' && error.message === 'Canceled';
}

function onUnexpectedError(e: any): void {
	if (isCanceledError(e)) {
		return;
	}
	setTimeout(() => {
		if (e.stack) {
			throw new Error(e.message + '\n\n' + e.stack);
		}
		throw e;
	}, 0);
}

interface ListenerEntry<T> {
	readonly fn: (e: T) => any;
	readonly thisArgs: any;
}

/**
 * The Emitter exposes an Event to the public and fires it from the inside.
 *
 *   private readonly _onDidChange = new Emitter<string>();
 *   public readonly onDidChange = this._onDidChange.event;
 *   ...
 *   this._onDidChange.fire(value);
 */
export class Emitter<T> {
	private _disposed = false;
	private _event?: Event<T>;
	private _deliveryQueue?: Array<[ListenerEntry<T>, T]>;
	// Set iteration order is insertion order; each subscription gets its own entry.
	private _listeners?: Set<ListenerEntry<T>>;

	/**
	 * For the public to allow to subscribe
	 * to events from this Emitter
	 */
	get event(): Event<T> {
		if (!this._event) {
			this._event = (listener: (e: T) => any, thisArgs?: any, disposables?: IDisposable[] | DisposableStore) => {
				if (!this._listeners) {
					this._listeners = new Set();
				}
				const entry: ListenerEntry<T> = { fn: listener, thisArgs: thisArgs || undefined };
				this._listeners.add(entry);

				const result = toDisposable(() => {
					if (!this._disposed) {
						this._listeners?.delete(entry);
					}
				});

				if (disposables instanceof DisposableStore) {
					disposables.add(result);
				} else if (Array.isArray(disposables)) {
					disposables.push(result);
				}

				return result;
			};
		}
		return this._event;
	}

	/**
	 * To be kept private to fire an event to
	 * subscribers
	 */
	fire(event: T): void {
		if (this._listeners) {
			// put all [listener,event]-pairs into the delivery queue,
			// then emit all of them. An inner/nested fire might be
			// the driver of this.
			if (!this._deliveryQueue) {
				this._deliveryQueue = [];
			}

			for (const listener of this._listeners) {
				this._deliveryQueue.push([listener, event]);
			}

			while (this._deliveryQueue.length > 0) {
				const [listener, e] = this._deliveryQueue.shift()!;
				try {
					listener.fn.call(listener.thisArgs, e);
				} catch (err) {
					onUnexpectedError(err);
				}
			}
		}
	}

	dispose(): void {
		if (!this._disposed) {
			this._disposed = true;
			this._listeners?.clear();
			if (this._deliveryQueue) {
				this._deliveryQueue.length = 0;
			}
		}
	}
}
