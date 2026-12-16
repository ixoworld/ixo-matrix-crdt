import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { MatrixProvider } from "./MatrixProvider";
import { FakeHomeserver } from "./test-utils/fakeHomeserver";
import { Event } from "./util/event";

// End-to-end check of MatrixProvider's events, throttled writer and disposal
// against the in-memory homeserver (MatrixProvider.test.ts needs Docker).

const UPDATE_EVENT_TYPE = "matrix-crdt.doc_update";

const providers: MatrixProvider[] = [];

afterEach(() => {
  while (providers.length) {
    providers.pop()!.dispose();
  }
});

function newProvider(
  hs: FakeHomeserver,
  userId: string,
  room: { type: "id"; id: string } | { type: "alias"; alias: string },
  doc = new Y.Doc()
) {
  const client = hs.createClient(userId);
  const provider = new MatrixProvider(doc, client as any, room);
  providers.push(provider);
  return { doc, provider, client };
}

describe("MatrixProvider against the fake homeserver", () => {
  it("fires onDocumentAvailable, writes local edits and syncs them to a second provider", async () => {
    const hs = new FakeHomeserver();
    const roomId = hs.createRoom("!doc:fake");

    const alice = newProvider(hs, "@alice:fake", { type: "id", id: roomId });
    const aliceAvailable = vi.fn();
    alice.provider.onDocumentAvailable(aliceAvailable);
    await alice.provider.initialize();
    expect(aliceAvailable).toHaveBeenCalledTimes(1);
    expect(alice.provider.canWrite).toBe(true);

    alice.doc.getText("body").insert(0, "hello");
    alice.doc.getText("body").insert(5, " world");
    await alice.provider.waitForFlush();
    expect(hs.eventsOfType(roomId, UPDATE_EVENT_TYPE).length).toBeGreaterThan(0);

    const bob = newProvider(hs, "@bob:fake", { type: "id", id: roomId });
    await bob.provider.initialize();
    expect(bob.doc.getText("body").toString()).toBe("hello world");

    // live update from alice reaches bob through MatrixReader polling
    const bobReceived = Event.toPromise(bob.provider.onReceivedEvents);
    alice.doc.getText("body").insert(11, "!");
    await alice.provider.waitForFlush();
    await bobReceived;
    expect(bob.doc.getText("body").toString()).toBe("hello world!");
  });

  it("fires onDocumentUnavailable for an unknown room alias", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hs = new FakeHomeserver();
      const { provider } = newProvider(hs, "@alice:fake", {
        type: "alias",
        alias: "#missing:fake",
      });
      const unavailable = vi.fn();
      const available = vi.fn();
      const unavailableFired = Event.toPromise(provider.onDocumentUnavailable);
      provider.onDocumentUnavailable(unavailable);
      provider.onDocumentAvailable(available);
      // initialize() keeps waiting for the room (it retries on a timer), so
      // it is not awaited here.
      void provider.initialize();
      await unavailableFired;
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(available).not.toHaveBeenCalled();
      provider.dispose(); // clears the retry timer
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops delivering events after dispose", async () => {
    const hs = new FakeHomeserver();
    const roomId = hs.createRoom("!dispose:fake");
    const { provider } = newProvider(hs, "@alice:fake", {
      type: "id",
      id: roomId,
    });
    const listener = vi.fn();
    provider.onReceivedEvents(listener);
    await provider.initialize();
    provider.dispose();
    provider.dispose(); // second dispose is harmless

    const writer = newProvider(hs, "@bob:fake", { type: "id", id: roomId });
    await writer.provider.initialize();
    writer.doc.getText("body").insert(0, "after dispose");
    await writer.provider.waitForFlush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(listener).not.toHaveBeenCalled();
  });
});
