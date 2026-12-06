// A peer's identity: a P-256 key pair whose public key names it. Its peer ID is a hash of that key,
// so nobody can take another peer's ID without its private key:
//
//   - to a relay, a peer proves its ID once per socket by signing the relay's nonce for that socket
//     (the relay sends one when an unproven peer speaks: an ext message, action 'peer_challenge'), and
//     the relay then takes messages on that socket only from the IDs it proved;
//   - to another peer, every signaling message it sends is signed (from_key, sig), so no relay or mesh
//     neighbour on the way can make one up or change one, whoever carries it.
//
// Nothing is registered anywhere: the key is made by the peer, kept by the peer, and the ID is checked
// against it each time. Relays still keep no accounts.
import { generateRandomPair, sha256, signMessage, verifyMessage } from 'unsea'
import { canonicalJson } from './canonical-json.js'

const PEER_ID = /^[0-9a-f]{64}$/

/** The peer ID a public key names. */
export function peerIdOf(publicKey) {
  if (typeof publicKey !== 'string' || !publicKey) throw new TypeError('A peer public key is required')
  return sha256(canonicalJson(['freertc-peer', 1, publicKey]))
}

/** A new peer identity, or one for a P-256 pair the host keeps ({ pub, priv }): { peerId, publicKey, privateKey }. */
export async function createPeerIdentity(pair = null) {
  const keys = pair ?? await generateRandomPair({ postQuantum: false })
  if (typeof keys?.pub !== 'string' || typeof keys?.priv !== 'string') throw new TypeError('A peer identity needs { pub, priv }')
  return { peerId: await peerIdOf(keys.pub), publicKey: keys.pub, privateKey: keys.priv }
}

/** Whether a value is a usable identity whose peer ID is its key's. */
export async function isPeerIdentity(identity) {
  try {
    return typeof identity?.privateKey === 'string' && PEER_ID.test(String(identity.peerId))
      && await peerIdOf(identity.publicKey) === identity.peerId
  } catch {
    return false
  }
}

// ---- to a relay -------------------------------------------------------------------------------------

const proofText = (nonce, peerId) => canonicalJson(['freertc-peer-proof', 1, String(nonce), String(peerId)])

/** What an announce or withdraw carries to prove its ID on this socket: { key, sig }. */
export async function signPeerProof(identity, nonce) {
  return { key: identity.publicKey, sig: await signMessage(proofText(nonce, identity.peerId), identity.privateKey) }
}

/** Whether `proof` shows that whoever sent it holds the key `peerId` is named by, for this socket's nonce. */
export async function verifyPeerProof(proof, nonce, peerId) {
  try {
    if (!nonce || !proof || typeof proof.key !== 'string' || typeof proof.sig !== 'string') return false
    if (!PEER_ID.test(String(peerId)) || await peerIdOf(proof.key) !== peerId) return false
    return await verifyMessage(proofText(nonce, peerId), proof.sig, proof.key)
  } catch {
    return false
  }
}

// ---- to another peer --------------------------------------------------------------------------------

/** The messages one peer sends another, signed end to end (and checked by the peer that gets them). */
export const PEER_SIGNED_TYPES = new Set([
  'offer', 'answer', 'ice_candidate', 'ice_end', 'renegotiate', 'bye',
  'connect_request', 'connect_accept', 'connect_reject',
])
/** An ext message between peers (not to the relay): a relayed data link's frames. */
export const isPeerExt = (message) => message?.type === 'ext' && typeof message.to === 'string' && message.to !== ''
  && String(message.body?.action ?? '').startsWith('link-')
export const needsPeerSignature = (message) => PEER_SIGNED_TYPES.has(message?.type) || isPeerExt(message)

// What is signed: everything a relay or neighbour passes on unchanged. ttl_ms is left out (it only says
// how long a relay may hold it), and the room as relays read it (trimmed). The body as JSON carries it
// (a field left undefined is not sent, so it is not signed either).
const signedPart = (m) => canonicalJson(['freertc-signal', 1, {
  type: m.type ?? null, network: m.network ?? null, session_id: String(m.session_id ?? '').trim(), from: m.from ?? null,
  to: m.to ?? null, message_id: m.message_id ?? null, timestamp: m.timestamp ?? null, reply_to: m.reply_to ?? null,
  body: JSON.parse(JSON.stringify(m.body ?? {})),
}])

/** The envelope with from_key and sig added. */
export async function signEnvelope(identity, envelope) {
  return { ...envelope, from_key: identity.publicKey, sig: await signMessage(signedPart(envelope), identity.privateKey) }
}

// How far a signed message's own timestamp may be from this peer's clock: messages are held by relays for
// two minutes at most, and clocks differ.
const MAX_SIGNAL_AGE_MS = 5 * 60_000

/**
 * How strictly peers and relays hold each other to their identities while the network moves over:
 *   'transition' (the default for now): a peer or socket that proves its ID or signs is held to it from
 *     then on (no one else may then speak for that ID), and one that does not (an older client) is still
 *     taken, as before;
 *   'required': nothing unproven or unsigned is taken.
 * Once every client signs, the default becomes 'required'.
 */
export const IDENTITY_MODES = new Set(['transition', 'required'])
export const DEFAULT_IDENTITY_MODE = 'transition'
export const identityModeOf = (value) => (IDENTITY_MODES.has(String(value ?? '').trim().toLowerCase())
  ? String(value).trim().toLowerCase() : DEFAULT_IDENTITY_MODE)

/**
 * A checker for messages from other peers: 'new' when one really comes from the peer its `from` names
 * (its key names that peer, its signature covers it, it is recent) and has not come before; 'repeat'
 * for such a message seen already (the same one can come by the relay and by the mesh, or be played
 * again by someone who saw it); false otherwise. In 'transition' mode an unsigned message (an older
 * client's) is 'new', unless its `from` has signed before: a peer that signs is never spoken for unsigned.
 */
export function createEnvelopeChecker({ now = () => Date.now(), mode = DEFAULT_IDENTITY_MODE } = {}) {
  const keys = new Map() // public key -> the peer ID it names, so the hash is worked out once per key
  const seen = new Map() // `${from}|${message_id}` -> until
  const signers = new Set() // peers that have signed: unsigned messages "from" them are not taken
  const MAX_SEEN = 5_000
  const strict = identityModeOf(mode) === 'required'
  return async function checkEnvelope(message) {
    try {
      if (!message) return false
      if (typeof message.from_key !== 'string' || typeof message.sig !== 'string') {
        if (strict || message.from_key !== undefined || message.sig !== undefined) return false
        return signers.has(message.from) ? false : 'new'
      }
      if (!PEER_ID.test(String(message.from)) || typeof message.message_id !== 'string') return false
      const at = Number(message.timestamp)
      const t = now()
      if (!Number.isFinite(at) || Math.abs(t - at) > MAX_SIGNAL_AGE_MS) return false
      let named = keys.get(message.from_key)
      if (!named) {
        named = await peerIdOf(message.from_key)
        if (keys.size > 1_000) keys.clear()
        keys.set(message.from_key, named)
      }
      if (named !== message.from) return false
      if (!await verifyMessage(signedPart(message), message.sig, message.from_key)) return false
      if (signers.size > 10_000) signers.clear()
      signers.add(message.from)
      const id = `${message.from}|${message.message_id}`
      if ((seen.get(id) ?? 0) > t) return 'repeat'
      if (seen.size >= MAX_SEEN) for (const [k, until] of seen) { if (until <= t || seen.size >= MAX_SEEN) seen.delete(k); else break }
      seen.set(id, t + MAX_SIGNAL_AGE_MS * 2)
      return 'new'
    } catch {
      return false
    }
  }
}

// ---- presence, as a neighbour reports it --------------------------------------------------------------

// A peer that lets go of its relay (relay on demand) is still in its room: a neighbour still on the relay
// names it there (an ext 'members' message), so the network's watchers see it. Each peer it names must
// have given it a presence token, signed by that peer for that network and room (and the role it says it
// has), recently, so a peer can only name peers that are really its neighbours now.
const presenceText = (network, room, peerId, role, at) =>
  canonicalJson(['freertc-presence', 1, String(network), String(room).trim(), String(peerId), role ?? null, Number(at)])
const ROLE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const MAX_PRESENCE_AGE_MS = 5 * 60_000

/** This peer's presence token for a network and room: { key, at, sig, role? }. */
export async function signPresence(identity, network, room, role = null, at = Date.now()) {
  const named = typeof role === 'string' && ROLE.test(role) ? role : null
  return {
    key: identity.publicKey, at,
    sig: await signMessage(presenceText(network, room, identity.peerId, named, at), identity.privateKey),
    ...(named ? { role: named } : {}),
  }
}

/** { role } when `token` is `peerId`'s own, for this network and room, and recent; else null. */
export async function verifyPresence(token, network, room, peerId, now = Date.now()) {
  try {
    if (!token || typeof token.key !== 'string' || typeof token.sig !== 'string' || !Number.isFinite(token.at)) return null
    if (token.at > now + 60_000 || now - token.at > MAX_PRESENCE_AGE_MS) return null
    const role = token.role === undefined ? null : token.role
    if (role !== null && !(typeof role === 'string' && ROLE.test(role))) return null
    if (!PEER_ID.test(String(peerId)) || await peerIdOf(token.key) !== peerId) return null
    if (!await verifyMessage(presenceText(network, room, peerId, role, token.at), token.sig, token.key)) return null
    return { role }
  } catch {
    return null
  }
}
