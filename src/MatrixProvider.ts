// createClient: tiny client for WebRTC signalling
import { createClient, Filter, MatrixClient } from 'matrix-js-sdk';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import * as event from './util/event';
import * as lifecycle from './util/lifecycle';
import { signObject, verifyObject } from './util/authUtil';
import { MatrixMemberReader } from './memberReader/MatrixMemberReader';
import { MatrixReader, MatrixReaderOptions } from './reader/MatrixReader';
// Type-only: the WebRTC code (SignedWebrtcProvider / MatrixWebrtcProvider) is
// loaded on demand in initializeWebrtc(), so it is not in the static import
// graph of MatrixProvider. (simple-peer is only used by the separately
// exported DocWebrtcProvider stack, never by MatrixProvider.)
import type { SignedWebrtcProvider } from './SignedWebrtcProvider';
import { BlockNoteAwareness } from './awareness/BlockNoteAwareness';

import { ThrottledMatrixWriter, ThrottledMatrixWriterOptions } from './writer/ThrottledMatrixWriter';
import { arrayBuffersAreEqual } from './util/binary';
import { MatrixCRDTEventTranslator, MatrixCRDTEventTranslatorOptions } from './MatrixCRDTEventTranslator';
import { detectRoomEncryption, MediaTransport } from './snapshots/mediaTransport';
import { SnapshotDegradation } from './reader/MatrixReader';

/**
 * Apply catch-up updates collected from a backwards timeline walk
 * (newest-first) to a doc in chronological (oldest-first) order.
 *
 * Chronological order keeps `Y.applyUpdate` linear: each update's causal
 * predecessors are already integrated, so nothing lands in Yjs's
 * pending-structs buffer. Applying newest-first instead re-encodes that
 * buffer on every call — quadratic in history length.
 *
 * Consumes the input array: each entry is released as soon as it has been
 * applied, so peak memory decays as the doc compacts.
 *
 * Exported for regression tests only — not part of the public API.
 */
export function applyUpdatesChronologically(doc: Y.Doc, updatesNewestFirst: (Uint8Array | undefined)[]): void {
	for (let i = updatesNewestFirst.length - 1; i >= 0; i--) {
		const bytes = updatesNewestFirst[i];
		updatesNewestFirst[i] = undefined;
		if (bytes) {
			Y.applyUpdate(doc, bytes);
		}
	}
}

const DEFAULT_OPTIONS = {
	enableExperimentalWebrtcSync: false,
	enableAwareness: false,
	reader: {} as MatrixReaderOptions,
	writer: {} as ThrottledMatrixWriterOptions,
	translator: {} as MatrixCRDTEventTranslatorOptions,
	/**
	 * Override how snapshot blobs are uploaded to / downloaded from the Matrix
	 * media repository. Defaults to `defaultMediaTransport`.
	 */
	mediaTransport: undefined as MediaTransport | undefined,
};

/**
 * {
 *  // Options for `ThrottledMatrixWriter`
 *  writer: {
 *    // throttle flushing write events to matrix by 500ms
 *    flushInterval: number = 500,
 *    // if writing to the room fails, wait 30 seconds before retrying
 *    retryIfForbiddenInterval: number = 30000,
 *    // maximum number of retry attempts after M_FORBIDDEN (0 = unlimited retries)
 *    maxForbiddenRetries: number = 3
 *  },
 *  // Options for `MatrixCRDTEventTranslator`
 *  translator: {
 *    // set to true to send everything encapsulated in a m.room.message,
 *    // so you can view and debug messages easily in element or other matrix clients
 *    updatesAsRegularMessages: false,
 *    // The event type to use for updates
 *    updateEventType: "matrix-crdt.doc_update",
 *    // The event type to use for snapshots
 *    snapshotEventType: "matrix-crdt.doc_snapshot",
 *    // The event type to use for media-backed snapshots
 *    snapshotV2EventType: "matrix-crdt.doc_snapshot_v2",
 *    // WRITE media-backed snapshots. Default false ("readers before writers"):
 *    // reading v2 must be deployed everywhere before anything writes it.
 *    enableMediaSnapshots: false,
 *    // also publish legacy inline snapshots while the doc still fits
 *    keepLegacyInlineSnapshots: true,
 *  }
 *  // Experimental; we can use WebRTC to sync updates instantly over WebRTC.
 *  // See SignedWebrtcProvider.ts for more details + motivation
 *  enableExperimentalWebrtcSync: boolean = false
 *  // Enable real-time awareness (cursors, selections, user presence)
 *  enableAwareness: boolean = false
 *  // Options for MatrixReader
 *  reader: {
 *    // How often to send a summary snapshot (defaults to once every 30 events)
 *    snapshotInterval: number = 30,
 *  },
 * }
 */
export type MatrixProviderOptions = Partial<typeof DEFAULT_OPTIONS>;

/**
 * Syncs a Matrix room with a Yjs document.
 */
export class MatrixProvider extends lifecycle.Disposable {
	private disposed = false;
	private _roomId: string | undefined;
	private initializeTimeoutHandler: any;

	private initializedResolve: any;

	// TODO: rewrite to remove initializedPromise and use async / await instead
	private readonly initializedPromise = new Promise<void>(resolve => {
		this.initializedResolve = resolve;
	});

	private webrtcProvider: SignedWebrtcProvider | undefined;
	private reader: MatrixReader | undefined;
	private readonly throttledWriter: ThrottledMatrixWriter;
	private readonly translator: MatrixCRDTEventTranslator;
	private awareness?: BlockNoteAwareness;

	private readonly _onDocumentAvailable: event.Emitter<void> = this._register(new event.Emitter<void>());

	private readonly _onDocumentUnavailable: event.Emitter<void> = this._register(new event.Emitter<void>());

	private readonly _onReceivedEvents: event.Emitter<void> = this._register(new event.Emitter<void>());

	private readonly _onSnapshotDegraded: event.Emitter<SnapshotDegradation> = this._register(new event.Emitter<SnapshotDegradation>());

	/**
	 * Fires when a snapshot was found but could not be used (bad pointer, media
	 * fetch failure, corrupt blob). Catch-up falls back to an older readable
	 * snapshot or to replaying updates; this is the hook to surface that
	 * degradation to the user.
	 */
	public readonly onSnapshotDegraded: event.Event<SnapshotDegradation> = this._onSnapshotDegraded.event;

	private _roomIsEncrypted: boolean | undefined;

	private roomEncryptionRequested = false;

	private readonly opts: typeof DEFAULT_OPTIONS;

	public readonly onDocumentAvailable: event.Event<void> = this._onDocumentAvailable.event;

	public readonly onReceivedEvents: event.Event<void> = this._onReceivedEvents.event;

	public readonly onDocumentUnavailable: event.Event<void> = this._onDocumentUnavailable.event;

	public get onCanWriteChanged() {
		return this.throttledWriter.onCanWriteChanged;
	}

	public get canWrite() {
		return this.throttledWriter.canWrite;
	}

	public get roomId() {
		return this._roomId;
	}

	public get matrixReader() {
		return this.reader;
	}

	public get awarenessInstance() {
		return this.awareness;
	}

	/** Snapshots that could not be read during the last catch-up (see onSnapshotDegraded). */
	public get snapshotDegradations(): readonly SnapshotDegradation[] {
		return this.reader?.snapshotDegradations ?? [];
	}

	public totalEventsReceived = 0;

	/**
	 * Creates an instance of MatrixProvider.
	 * @param {Y.Doc} doc The `Y.Doc` to sync over the Matrix Room
	 * @param {MatrixClient} matrixClient A `matrix-js-sdk` client with
	 * permissions to read (and/or write) from the room
	 * @param {{
	 *           type: "id";
	 *           id: string;
	 *         }
	 *       | { type: "alias"; alias: string }}
	 *          A room alias (e.g.: #room_alias:domain) or
	 *          room id (e.g.: !qporfwt:matrix.org)
	 *          to sync the document with.
	 * @param {MatrixProviderOptions} [opts={}] Additional configuration, all optional. See {@link MatrixProviderOptions}
	 * @memberof MatrixProvider
	 */
	public constructor(
		private doc: Y.Doc,
		private matrixClient: MatrixClient,

		private room:
			| {
					type: 'id';
					id: string;
			  }
			| { type: 'alias'; alias: string },
		opts: MatrixProviderOptions = {},
	) {
		super();
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
		console.log('INITIALIZING MATRIX PROVIDER WITH OPTIONS:', this.opts);

		this.translator = new MatrixCRDTEventTranslator(this.opts.translator, this.opts.mediaTransport);

		this.throttledWriter = new ThrottledMatrixWriter(this.matrixClient, this.translator, this.opts.writer);

		// Initialize awareness if enabled
		if (this.opts.enableAwareness) {
			this.awareness = new BlockNoteAwareness(doc);
		}

		doc.on('update', this.documentUpdateListener);
	}

	/**
	 * Listener for changes to the Yjs document.
	 * Forwards changes to the Matrix Room if applicable
	 */
	private documentUpdateListener = async (update: Uint8Array, origin: any) => {
		if (origin === this || (this.webrtcProvider && origin === this.webrtcProvider)) {
			// these are updates that came in from MatrixProvider
			return;
		}
		if (origin?.provider) {
			// update from peer (e.g.: webrtc / websockets). Peer is responsible for sending to Matrix
			return;
		}
		this.throttledWriter.writeUpdate(update);
	};

	/**
	 * Handles incoming events from MatrixReader
	 */
	private processIncomingEvents = (events: any[], shouldSendSnapshot = false) => {
		// Filter only relevant events.
		// Note: a v2 (media-backed) snapshot event only carries a pointer. It is
		// relevant here exclusively when MatrixReader already fetched and attached
		// the blob (i.e. during catch-up); live v2 pointers carry no bytes and are
		// dropped, because we're already up to date via update events.
		const updatesByEvent = new Map<any, Uint8Array>();
		events = events.filter(e => {
			if (!this.translator.isUpdateEvent(e) && !this.translator.isAnySnapshotEvent(e)) {
				return false; // only use messages / snapshots
			}
			const bytes = this.translator.getUpdateBytes(e);
			if (!bytes) {
				return false;
			}
			updatesByEvent.set(e, bytes);
			return true;
		});

		this.totalEventsReceived += events.length;

		// Create a yjs update from the events
		const updates = events.map(e => updatesByEvent.get(e)!);

		const update = Y.mergeUpdates(updates);

		if (!updates.length) {
			// We still return an empty "update" here, because this is
			// used to compare the initial document state in initialization.
			// (maybe we can rewrite to a clearer code-path)
			return update;
		}

		// Apply latest state from server
		Y.applyUpdate(this.doc, update, this);

		// Create and send a snapsnot if necessary
		if (shouldSendSnapshot) {
			const lastEvent = events[events.length - 1];
			const update = Y.encodeStateAsUpdate(this.doc);

			// Note: a snapshot is a representation of the document
			// which is guarantueed to contain all events in the room
			// up to and including last_event_id.
			// A snapshot _could_ also contain events after last_event_id,
			// for example if the local document contains changes that haven't been flushed to Matrix yet.

			this.ensureRoomEncryptionKnown();
			this.translator
				.sendSnapshots(this.matrixClient, this._roomId!, update, lastEvent.event_id, {
					roomIsEncrypted: this._roomIsEncrypted,
				})
				.catch(e => {
					console.error('failed to send snapshot', e);
				});
		}

		// fire _onReceivedEvents if applicable
		const remoteMessages = events.filter(e => e.user_id !== this.matrixClient.credentials.userId);
		if (remoteMessages.length) {
			this._onReceivedEvents.fire();
		}
		return update;
	};

	/**
	 * Room encryption only affects which inline-snapshot ceiling applies (megolm
	 * ciphertext is base64, so the 4/3 expansion is paid a second time). It is
	 * resolved lazily and cached: doing it during initialize() would add an HTTP
	 * round trip to every document open, while snapshots are sent rarely and by
	 * one elected client. The first snapshot in a process therefore uses the
	 * plaintext ceiling, exactly as before this option existed.
	 */
	private ensureRoomEncryptionKnown() {
		if (this._roomIsEncrypted !== undefined || !this._roomId || this.roomEncryptionRequested) {
			return;
		}
		this.roomEncryptionRequested = true;
		detectRoomEncryption(this.matrixClient, this._roomId)
			.then(result => {
				this._roomIsEncrypted = result !== 'unencrypted';
			})
			.catch(() => {
				this.roomEncryptionRequested = false;
			});
	}

	/**
	 * Experimental; we can use WebRTC to sync updates instantly over WebRTC.
	 *
	 * The default Matrix-writer only flushes events every 500ms.
	 * WebRTC can also sync awareness updates which is not available via Matrix yet.
	 * See SignedWebrtcProvider.ts for more details + motivation
	 *
	 * TODO: we should probably extract this from MatrixProvider so that
	 * API consumers can instantiate / configure this seperately
	 */
	private async initializeWebrtc() {
		if (!this._roomId) {
			throw new Error('not initialized');
		}
		/*
    TODO:
    - implement password
    - allow options to be passed to WebRtcprovider (e.g.: signalling servers which now default to those supplied by yjs)
    */
		if (!this.reader) {
			throw new Error('needs reader to initialize webrtc');
		}
		// Load the WebRTC code on demand (a separate chunk for code-splitting
		// bundlers), in parallel with the member setup below. The no-op catch
		// avoids an unhandled rejection if memberReader.initialize() throws first.
		const webrtcModule = import('./SignedWebrtcProvider');
		webrtcModule.catch(() => undefined);
		const memberReader = this._register(new MatrixMemberReader(this.matrixClient, this.reader));
		await memberReader.initialize();

		let SignedWebrtcProvider: typeof import('./SignedWebrtcProvider').SignedWebrtcProvider;
		try {
			({ SignedWebrtcProvider } = await webrtcModule);
		} catch (e) {
			// Loading a chunk is a failure mode the statically imported code never
			// had (offline, stale deployment). WebRTC only speeds up sync on top of
			// Matrix, so keep the provider working over Matrix instead of failing
			// initialize().
			console.error('failed to load WebRTC support; continuing with Matrix-only sync', e);
			return;
		}

		// ────────────────────────────────────────────────────────────────
		// ▶ Option A: create a tiny, dedicated Matrix client **only** for
		//             WebRTC signalling so we do not enable the heavy
		//             /sync loop on the main client.
		// ────────────────────────────────────────────────────────────────

		const webrtcClient = createClient({
			baseUrl: (this.matrixClient as any).baseUrl || (this.matrixClient as any).clientOpts?.baseUrl,
			accessToken: (this.matrixClient as any).getAccessToken ? (this.matrixClient as any).getAccessToken() : (this.matrixClient as any).credentials?.accessToken,
			userId: this.matrixClient.getUserId() || undefined,
			timelineSupport: true, // we need Room.timeline events
		});

		// Ask the homeserver to send us only signalling events
		let filterId: Filter | undefined;
		try {
			const filter = {
				room: {
					timeline: {
						limit: 10,
						types: ['com.yjs.webrtc.*'],
					},
				},
				presence: { types: [] },
				account_data: { types: [] },
			};
			filterId = await webrtcClient.createFilter(filter);
		} catch (_) {
			// filter creation can fail on some homeservers – continue without
		}

		webrtcClient.startClient({
			filter: filterId,
			initialSyncLimit: 10,
		});

		await new Promise<void>(resolve => webrtcClient.once('sync' as any, (state: string) => state === 'PREPARED' && resolve()));

		// Stop the tiny client when this provider is disposed
		this._register({ dispose: () => webrtcClient.stopClient() });

		// Security:
		// - We should validate whether the use of Matrix keys and signatures here is considered secure
		this.webrtcProvider = new SignedWebrtcProvider(
			this.doc,
			webrtcClient, // <- use the tiny client for signalling
			this._roomId,
			async obj => {
				await signObject(this.matrixClient, obj); // sign with main client
			},
			async obj => {
				await verifyObject(this.matrixClient, memberReader, obj, this.translator.WrappedEventType);
			},
			this.awareness,
		);
	}

	private async initializeNoCatch() {
		const roomLogName: string = this.room.type === 'id' ? this.room.id : this.room.alias;
		try {
			if (this.room.type === 'id') {
				this._roomId = this.room.id;
			} else if (this.room.type === 'alias') {
				const ret = await this.matrixClient.getRoomIdForAlias(this.room.alias);
				this._roomId = ret.room_id;
			}

			if (!this._roomId) {
				throw new Error('error receiving room id');
			}
			console.log('room resolved', this._roomId);
			await this.throttledWriter.initialize(this._roomId);
		} catch (e: any) {
			let timeout = 5 * 1000;
			if (e.errcode === 'M_NOT_FOUND') {
				console.log('room not found', roomLogName);
				this._onDocumentUnavailable.fire();
			} else if (e.name === 'ConnectionError') {
				console.log('room not found (offline)', roomLogName);
			} else {
				console.error('error retrieving room', roomLogName, e);
				timeout = 30 * 1000;
				this._onDocumentUnavailable.fire();
			}

			// TODO: current implementation uses polling to get room availability, but should be possible to get a real-time solution
			this.initializeTimeoutHandler = setTimeout(() => {
				this.initialize();
			}, timeout);
			return;
		}

		// We have resolved the roomAlias (if necessary)
		// Now fetch all relevant events for the room to initialize the YDoc

		let initialLocalState = Y.encodeStateAsUpdate(this.doc);
		const initialLocalStateVector = Y.encodeStateVectorFromUpdate(initialLocalState);
		const deleteSetOnlyUpdate = Y.diffUpdate(initialLocalState, initialLocalStateVector);

		let oldSnapshot = Y.snapshot(this.doc);
		// This can fail because of no access to room. Because the room history should always be available,
		// we don't catch this event here
		const update = await this.initializeReader();

		this._onDocumentAvailable.fire();

		// Next, find if there are local changes that haven't been synced to the server
		const remoteStateVector = Y.encodeStateVectorFromUpdate(update);

		const missingOnServer = Y.diffUpdate(initialLocalState, remoteStateVector);

		// missingOnServer will always contain the entire deleteSet on startup.
		// Unfortunately diffUpdate doesn't work well with deletes. In the if-statement
		// below, we try to detect when missingOnServer only contains the deleteSet, with
		// deletes that already exist on the server

		if (arrayBuffersAreEqual(deleteSetOnlyUpdate.buffer, missingOnServer.buffer)) {
			// TODO: instead of next 3 lines, we can probably get deleteSet directly from "update"
			let serverDoc = new Y.Doc();
			Y.applyUpdate(serverDoc, update);
			let serverSnapshot = Y.snapshot(serverDoc);
			// TODO: could also compare whether snapshot equal? instead of snapshotContainsAllDeletes?
			if (snapshotContainsAllDeletes(serverSnapshot, oldSnapshot)) {
				// missingOnServer only contains a deleteSet with items that are already in the deleteSet on server
				this.initializedResolve();
				return;
			}
		}

		if (missingOnServer.length > 2) {
			this.throttledWriter.writeUpdate(missingOnServer);
		}

		this.initializedResolve();
	}

	/**
	 * Get all initial events from the room + start polling
	 *
	 * Catch-up streams each page of history, keeps only the decoded update
	 * bytes, and drops the raw events immediately. Once the walk completes,
	 * the updates are applied to a scratch Y.Doc in CHRONOLOGICAL order (the
	 * walk paginates backwards, so the collected list is reversed first).
	 *
	 * The order matters more than it looks: applying updates newest-first
	 * parks every update in Yjs's pending-structs buffer (its causal
	 * predecessors haven't been applied yet), and Yjs re-encodes that entire
	 * buffer on every subsequent applyUpdate call — quadratic time and
	 * allocation churn in the length of the post-snapshot history. For a
	 * long-history room that wedges the event loop and can OOM the process,
	 * which is exactly what streaming was introduced to prevent. Oldest-first
	 * application integrates every update on arrival and stays linear.
	 *
	 * Peak memory is the decoded update payloads plus the compacted scratch
	 * doc — still far below the old accumulating path, which held the raw
	 * event list, a decoded copy of every update, one merged mega-update and
	 * the live doc simultaneously.
	 */
	private async initializeReader() {
		if (this.reader) {
			throw new Error('Reader already initialized');
		}
		if (!this._roomId) {
			throw new Error('no roomId');
		}

		this.reader = this._register(new MatrixReader(this.matrixClient, this._roomId, this.translator, this.opts.reader));

		this._register(this.reader.onEvents((e: any) => this.processIncomingEvents(e.events, e.shouldSendSnapshot)));
		this._register(this.reader.onSnapshotDegraded((d: SnapshotDegradation) => this._onSnapshotDegraded.fire(d)));

		const updatesNewestFirst: (Uint8Array | undefined)[] = [];
		let sawRemoteEvent = false;
		await this.reader.streamInitialDocumentUpdateEvents(events => {
			for (const event of events) {
				if (!this.translator.isUpdateEvent(event) && !this.translator.isAnySnapshotEvent(event)) {
					continue;
				}
				const bytes = this.translator.getUpdateBytes(event);
				if (!bytes) {
					continue;
				}
				this.totalEventsReceived++;
				if (event.user_id !== this.matrixClient.credentials.userId) {
					sawRemoteEvent = true;
				}
				updatesNewestFirst.push(bytes);
			}
		});

		const serverDoc = new Y.Doc();
		try {
			applyUpdatesChronologically(serverDoc, updatesNewestFirst);
			this.reader.startPolling();

			const update = Y.encodeStateAsUpdate(serverDoc);
			// Apply latest state from server
			Y.applyUpdate(this.doc, update, this);
			if (sawRemoteEvent) {
				this._onReceivedEvents.fire();
			}
			return update;
		} finally {
			serverDoc.destroy();
		}
	}

	/**
	 * For testing purposes; make sure pending events have been flushed to Matrix
	 */
	public async waitForFlush() {
		await this.initializedPromise;
		await this.throttledWriter.waitForFlush();
	}

	public async initialize() {
		try {
			await this.initializeNoCatch();
			await this.initializedPromise;
			if (!this.disposed && this.opts.enableExperimentalWebrtcSync) {
				await this.initializeWebrtc();
			}
		} catch (e) {
			console.error(e);
			throw e;
		}
	}

	public dispose() {
		super.dispose();
		this.disposed = true;
		this.webrtcProvider?.destroy();
		this.reader?.dispose();
		this.awareness?.destroy();
		clearTimeout(this.initializeTimeoutHandler);
		this.doc.off('update', this.documentUpdateListener);
	}
}

// adapted from yjs snapshot equals function
function snapshotContainsAllDeletes(newSnapshot: Y.Snapshot, oldSnapshot: Y.Snapshot) {
	// only contains deleteSet
	for (const [client, dsitems1] of oldSnapshot.ds.clients.entries()) {
		const dsitems2 = newSnapshot.ds.clients.get(client) || [];
		if (dsitems1.length > dsitems2.length) {
			return false;
		}
		for (let i = 0; i < dsitems1.length; i++) {
			const dsitem1 = dsitems1[i];
			const dsitem2 = dsitems2[i];
			if (dsitem1.clock !== dsitem2.clock || dsitem1.len !== dsitem2.len) {
				return false;
			}
		}
	}
	return true;
}
