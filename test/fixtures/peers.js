// Peers with identities for tests: a peer ID is a hash of its key (src/peer-identity.js), so tests make
// identities and sign as the peers they play.
import { createPeerIdentity, needsPeerSignature, signEnvelope, signPeerProof } from '../../src/peer-identity.js'

const byLabel = new Map()
const byId = new Map()

/** The identity a label names in this test run (made once). */
export async function peer(label) {
  if (!byLabel.has(label)) {
    const identity = await createPeerIdentity()
    byLabel.set(label, identity)
    byId.set(identity.peerId, identity)
  }
  return byLabel.get(label)
}

/** Two identities, the first's peer ID ordered before the second's (for tests where order decides). */
export async function orderedPair(lowLabel, highLabel) {
  for (;;) {
    const a = await createPeerIdentity()
    const b = await createPeerIdentity()
    const [low, high] = a.peerId < b.peerId ? [a, b] : [b, a]
    byLabel.set(lowLabel, low); byLabel.set(highLabel, high)
    byId.set(low.peerId, low); byId.set(high.peerId, high)
    return [low, high]
  }
}

/** A message as the peer its `from` names would send it: signed when it is a peer-to-peer message. */
export async function asSentBy(message) {
  const identity = byId.get(message?.from)
  if (!identity || !needsPeerSignature(message)) return message
  return signEnvelope(identity, message)
}

/** The announce again with its proof, for a relay's peer_challenge. */
export async function provenAnnounce(announce, challenge) {
  const identity = byId.get(announce.from)
  return { ...announce, body: { ...announce.body, proof: await signPeerProof(identity, challenge.body.nonce) } }
}

/**
 * Open a relay socket as a peer (ws: a connected `ws` WebSocket) and prove its ID: announce, take the
 * relay's nonce, announce again signed. Resolves with every message the socket had before the ack.
 */
export async function announceProven(ws, announce, { timeoutMs = 5000 } = {}) {
  const got = []
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ack for ${announce.from}`)), timeoutMs)
    const onMessage = async (data) => {
      const message = JSON.parse(String(data))
      got.push(message)
      if (message.type === 'ext' && message.body?.action === 'peer_challenge') {
        ws.send(JSON.stringify(await provenAnnounce(announce, message)))
      } else if (message.type === 'ack') {
        clearTimeout(timer)
        ws.off?.('message', onMessage)
        resolve(got)
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify(announce))
  })
}

/**
 * Identities for labels, made so their peer IDs sort as the labels do (tests where the order of two
 * peer IDs decides who is polite keep their meaning). { label: identity }.
 */
export async function testPeers(labels) {
  const sorted = [...new Set(labels)].sort()
  const made = await Promise.all(sorted.map(() => createPeerIdentity()))
  made.sort((a, b) => (a.peerId < b.peerId ? -1 : 1))
  const out = {}
  sorted.forEach((label, i) => {
    out[label] = made[i]
    byLabel.set(label, made[i])
    byId.set(made[i].peerId, made[i])
  })
  return out
}

let deliverSeq = 0
/**
 * Hand a message to a fake socket's onmessage as it would come from the network: signed by the peer its
 * `from` names when it is a peer-to-peer message (with the id and time a sender puts on it).
 */
export function deliverSigned(message, deliver) {
  if (!needsPeerSignature(message) || !byId.has(message?.from)) {
    deliver(message)
    return Promise.resolve()
  }
  const full = { message_id: `t${++deliverSeq}-${Math.random().toString(16).slice(2)}`, timestamp: Date.now(), ...message }
  return asSentBy(full).then(deliver)
}

/** The identity a test peer ID belongs to (made by testPeers or peer). */
export function identityFor(peerId) {
  return byId.get(peerId) ?? null
}

/**
 * Let signing and checking finish (they are asynchronous: a signed message leaves a moment after it is
 * asked for). Waits ~15 ms of real time without timers, so it works under mocked timers too.
 */
export async function settle(ms = 15) {
  const until = performance.now() + ms
  while (performance.now() < until) await new Promise((resolve) => setImmediate(resolve))
}

/** A new identity, known to identityFor and asSentBy. */
export async function newPeer() {
  const identity = await createPeerIdentity()
  byId.set(identity.peerId, identity)
  return identity
}
