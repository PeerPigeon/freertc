// spec/freertc.md §11: a discover is answered by its deadline, and federated peers found later are sent
// in a further peer_list, not dropped.
import assert from "node:assert/strict";
import test from "node:test";
import { answerDiscover } from "../src/index.js";

const wait = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value));

test("§11.1 a federated lookup in time is the one answer", async () => {
  const sent = [];
  await answerDiscover({ federated: () => wait(5, [{ peer_id: "server" }]), localOnly: async () => [], send: (p) => sent.push(p), deadlineMs: 100 });
  assert.deepEqual(sent, [[{ peer_id: "server" }]]);
});

test("§11.1, §11.2 a slow lookup: local peers at the deadline, then what the federation found", async () => {
  const sent = [];
  const started = Date.now();
  await answerDiscover({ federated: () => wait(150, [{ peer_id: "server" }]), localOnly: async () => [], send: (p) => sent.push({ at: Date.now() - started, p }), deadlineMs: 40 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].p, []);
  assert.ok(sent[0].at < 120, "the first answer by the deadline");
  assert.deepEqual(sent[1].p, [{ peer_id: "server" }]);
});

test("§11.2 a late lookup that finds nothing new sends nothing more", async () => {
  const sent = [];
  await answerDiscover({ federated: () => wait(80, [{ peer_id: "a" }]), localOnly: async () => [{ peer_id: "a" }], send: (p) => sent.push(p), deadlineMs: 20 });
  assert.deepEqual(sent, [[{ peer_id: "a" }]]);
});

test("§11.1 a failed lookup still answers with the local peers", async () => {
  const sent = [];
  await answerDiscover({ federated: async () => { throw new Error("down"); }, localOnly: async () => [{ peer_id: "b" }], send: (p) => sent.push(p), deadlineMs: 50 });
  assert.deepEqual(sent, [[{ peer_id: "b" }]]);
});
