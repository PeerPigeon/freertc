import assert from "node:assert/strict";
import test from "node:test";
import { claimFederationAnnounce, sharedFederatedPeerQuery } from "../src/index.js";
import { openSqliteD1 } from "../src/node/d1-sqlite.js";

test("a relay announces itself when something changed, not on a clock", async () => {
  const db = await openSqliteD1({ filename: ":memory:", migrationsDir: new URL("../migrations", import.meta.url).pathname });
  const t0 = 10_000_000;
  const day = 24 * 60 * 60_000;
  // The first time, at this address and version: two isolates check at once, one announces.
  const first = await Promise.all([claimFederationAnnounce(db, t0, "v1|wss://a/ws"), claimFederationAnnounce(db, t0, "v1|wss://a/ws")]);
  assert.deepEqual(first.sort(), [false, true]);
  // Nothing changed: no announcement, an hour or three days later.
  assert.equal(await claimFederationAnnounce(db, t0 + 60 * 60_000, "v1|wss://a/ws"), false);
  assert.equal(await claimFederationAnnounce(db, t0 + 3 * day, "v1|wss://a/ws"), false);
  // A new version (or address): announced at once.
  assert.equal(await claimFederationAnnounce(db, t0 + 3 * day + 1, "v2|wss://a/ws"), true);
  assert.equal(await claimFederationAnnounce(db, t0 + 3 * day + 2, "v2|wss://a/ws"), false);
  // Unchanged for half a record's life (a week): once more, so other relays keep it.
  assert.equal(await claimFederationAnnounce(db, t0 + 7 * day, "v2|wss://a/ws"), true);
});

test("a room's discovers share one round of federated peer queries", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ peers: [{ peer_id: "remote-1" }] }), { headers: { "Content-Type": "application/json" } });
  };
  try {
    const relays = ["wss://a.example/ws", "wss://b.example/ws"];
    const lists = await Promise.all([1, 2, 3].map(() => sharedFederatedPeerQuery("wss://self.example/ws", "net", "room-share", relays, new Map())));
    assert.equal(asked.length, 2, "one query per relay for three discovers");
    for (const list of lists) assert.equal(list.length, 2);
    assert.ok(asked.every((url) => !url.includes("exclude=")), "the shared list is not filtered for one requester");
    await sharedFederatedPeerQuery("wss://self.example/ws", "net", "other-room", relays, new Map());
    assert.equal(asked.length, 4, "another room asks for itself");
  } finally {
    globalThis.fetch = original;
  }
});
