import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { FakeHomeserver } from "./test-utils/fakeHomeserver";

// MatrixProvider loads SignedWebrtcProvider with a dynamic import. These tests
// replace it (and the signalling client) with stubs to check the wiring and
// the fallback when the chunk cannot be loaded.

const hoisted = vi.hoisted(() => ({
  constructed: [] as any[],
  tinyClient: {
    createFilter: async () => "filter-id",
    startClient: () => {},
    stopClient: () => {},
    once: (_event: string, cb: (state: string) => void) => {
      setTimeout(() => cb("PREPARED"), 0);
    },
  },
}));

vi.mock("matrix-js-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("matrix-js-sdk")>();
  return { ...actual, createClient: vi.fn(() => hoisted.tinyClient) };
});

vi.mock("./SignedWebrtcProvider", () => {
  return {
    SignedWebrtcProvider: class {
      public destroy = vi.fn();
      constructor(...args: any[]) {
        hoisted.constructed.push({ self: this, args });
      }
    },
  };
});

import { createClient } from "matrix-js-sdk";
import { MatrixProvider } from "./MatrixProvider";

function webrtcCapableClient(hs: FakeHomeserver, userId: string) {
  const client: any = hs.createClient(userId);
  // MatrixMemberReader needs these; the fake homeserver does not model state.
  client.members = async () => ({ chunk: [] });
  const getStateEvent = client.getStateEvent.bind(client);
  client.getStateEvent = async (roomId: string, type: string, key: string) =>
    type === "m.room.power_levels"
      ? { events: {}, events_default: 0, users: {}, users_default: 0 }
      : getStateEvent(roomId, type, key);
  return client;
}

const providers: MatrixProvider[] = [];
afterEach(() => {
  while (providers.length) {
    providers.pop()!.dispose();
  }
  hoisted.constructed.length = 0;
  vi.mocked(createClient).mockClear();
});

describe("MatrixProvider WebRTC loading", () => {
  it("does not load the WebRTC code or the signalling client when the option is off", async () => {
    const hs = new FakeHomeserver();
    const roomId = hs.createRoom("!off:fake");
    const provider = new MatrixProvider(
      new Y.Doc(),
      webrtcCapableClient(hs, "@alice:fake"),
      { type: "id", id: roomId }
    );
    providers.push(provider);
    await provider.initialize();
    expect(createClient).not.toHaveBeenCalled();
    expect(hoisted.constructed).toHaveLength(0);
  });

  it("constructs SignedWebrtcProvider with the signalling client and destroys it on dispose", async () => {
    const hs = new FakeHomeserver();
    const roomId = hs.createRoom("!on:fake");
    const doc = new Y.Doc();
    const provider = new MatrixProvider(
      doc,
      webrtcCapableClient(hs, "@alice:fake"),
      { type: "id", id: roomId },
      { enableExperimentalWebrtcSync: true }
    );
    providers.push(provider);
    await provider.initialize();

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(hoisted.constructed).toHaveLength(1);
    const { self, args } = hoisted.constructed[0];
    expect(args[0]).toBe(doc);
    expect(args[1]).toBe(hoisted.tinyClient);
    expect(args[2]).toBe(roomId);

    providers.pop()!.dispose();
    expect(self.destroy).toHaveBeenCalledTimes(1);
  });

  it("keeps syncing over Matrix when the WebRTC chunk cannot be loaded", async () => {
    vi.resetModules();
    vi.doMock("./SignedWebrtcProvider", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { MatrixProvider: FreshMatrixProvider } = await import(
        "./MatrixProvider"
      );
      const sdk = await import("matrix-js-sdk");
      const hs = new FakeHomeserver();
      const roomId = hs.createRoom("!fail:fake");
      const doc = new Y.Doc();
      const provider = new FreshMatrixProvider(
        doc,
        webrtcCapableClient(hs, "@alice:fake"),
        { type: "id", id: roomId },
        { enableExperimentalWebrtcSync: true }
      );
      providers.push(provider as unknown as MatrixProvider);
      await expect(provider.initialize()).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        "failed to load WebRTC support; continuing with Matrix-only sync",
        expect.any(Error)
      );
      expect(sdk.createClient).not.toHaveBeenCalled();

      doc.getText("body").insert(0, "still syncs");
      await provider.waitForFlush();
      expect(
        hs.eventsOfType(roomId, "matrix-crdt.doc_update").length
      ).toBeGreaterThan(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
