import assert from 'node:assert/strict'
import test from 'node:test'

import { createSignalingClient } from 'freertc/client'
import { asSentBy, deliverSigned, identityFor, peer, settle } from './fixtures/peers.js'

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 25))

function installFakes() {
  const originalWebSocket = globalThis.WebSocket
  const originalRTCPeerConnection = globalThis.RTCPeerConnection
  const sockets = []
  const peerConnections = []

  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 3

    constructor(url) {
      this.url = url
      this.readyState = FakeWebSocket.CONNECTING
      this.sent = []
      sockets.push(this)
    }

    send(value) { this.sent.push(JSON.parse(value)) }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.() }
    receive(message) { return deliverSigned(message, (m) => this.onmessage?.({ data: JSON.stringify(m) })) }
    close(code = 1000) { this.readyState = FakeWebSocket.CLOSED; this.onclose?.({ code }) }
  }

  class FakeDataChannel {
    constructor() { this.readyState = 'connecting' }
    send() {}
    close() { this.readyState = 'closed'; this.onclose?.() }
  }

  class FakeRTCPeerConnection {
    constructor() {
      this.signalingState = 'stable'
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = null
      this.remoteDescription = null
      this.candidates = []
      peerConnections.push(this)
    }

    addTransceiver() {}
    createDataChannel() { return new FakeDataChannel() }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:local\r\n' } }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:answer\r\n' } }
    async setLocalDescription(description) {
      this.localDescription = description
      this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(description) {
      this.remoteDescription = description
      this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable'
    }
    async addIceCandidate(candidate) { this.candidates.push(candidate) }
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.signalingState = 'closed'
      this.connectionState = 'closed'
      this.onconnectionstatechange?.()
    }
  }

  globalThis.WebSocket = FakeWebSocket
  globalThis.RTCPeerConnection = FakeRTCPeerConnection
  return {
    sockets,
    peerConnections,
    restore() {
      globalThis.WebSocket = originalWebSocket
      globalThis.RTCPeerConnection = originalRTCPeerConnection
    },
  }
}

const LOCAL = (await peer('mesh-local')).peerId
const REMOTE = (await peer('mesh-remote')).peerId

// As the remote peer sends it: signed (src/peer-identity.js).
function meshEnvelope(type, body, overrides = {}) {
  return asSentBy({
    psp_version: '1.0',
    type,
    network: 'test-network',
    from: REMOTE,
    to: LOCAL,
    session_id: 'test-room',
    message_id: `mesh-${type}-${Math.random().toString(36).slice(2)}`,
    timestamp: Date.now(),
    ttl_ms: 10000,
    reply_to: null,
    body,
    ...overrides,
  })
}

test('an offer to a mesh-reachable peer travels over the mesh, and its answer comes back the same way', async () => {
  const fakes = installFakes()
  const meshFrames = []
  const logs = []
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
      onLog: (message) => logs.push(message),
      signalTransport: (envelope) => {
        if (envelope.to !== REMOTE) return false
        meshFrames.push(envelope)
        return true
      },
    })

    // Not even registered on a relay yet: the mesh path does not need it.
    await client.initiateConnection(REMOTE)
    await nextTurn()

    const offers = meshFrames.filter((frame) => frame.type === 'offer')
    assert.equal(offers.length, 1, 'the offer went to the mesh transport')
    assert.equal(offers[0].from, LOCAL)
    assert.equal(offers[0].to, REMOTE)
    assert.equal(offers[0].session_id, 'test-room')
    assert.equal(offers[0].ttl_ms, 10000)
    assert.equal(fakes.sockets.length, 0, 'no relay socket was opened for it')
    assert.ok(logs.some((line) => line.includes(`sending offer to ${REMOTE} via mesh`)))

    const pc = fakes.peerConnections[0]
    assert.equal(pc.signalingState, 'have-local-offer')

    // The answer arrives through the mesh and is applied like a relayed one.
    assert.equal(client.injectSignal(await meshEnvelope('answer', { sdp: 'v=0\r\na=ice-ufrag:answer\r\n' })), true)
    await settle()
    await nextTurn()
    assert.equal(pc.remoteDescription?.type, 'answer')
    assert.equal(pc.signalingState, 'stable')

    assert.equal(client.injectSignal(await meshEnvelope('ice_candidate', { candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host' } })), true)
    await settle()
    await nextTurn()
    assert.equal(pc.candidates.length, 1)
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})

test('a peer that has not yet answered over the mesh gets the relay copy too; after it does, mesh only', async () => {
  const fakes = installFakes()
  const meshFrames = []
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
      signalTransport: (envelope) => { meshFrames.push(envelope); return true },
    })
    client.connect()
    const socket = fakes.sockets[0]
    socket.open()
    socket.receive({ type: 'ack', body: { status: 'ok' } })

    // First contact: the peer may be on a build that cannot hear the mesh.
    await client.initiateConnection(REMOTE)
    await nextTurn()
    assert.equal(meshFrames.filter((f) => f.type === 'offer').length, 1, 'offer went over the mesh')
    assert.equal(socket.sent.filter((f) => f.type === 'offer' && f.to === REMOTE).length, 1, 'and over the relay')

    // The peer answers over the mesh: from now on the relay copy stops.
    assert.equal(client.injectSignal(await meshEnvelope('answer', { sdp: 'v=0\r\na=ice-ufrag:answer\r\n' })), true)
    await settle()
    await nextTurn()
    const relayBefore = socket.sent.length
    client.closePeerConnection(REMOTE, 'test_close')
    await nextTurn()
    assert.ok(meshFrames.some((f) => f.type === 'bye'), 'the goodbye went over the mesh')
    assert.equal(socket.sent.slice(relayBefore).filter((f) => f.to === REMOTE).length, 0, 'nothing more for that peer on the relay')
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})

test('the relay carries a frame the mesh cannot route, so nothing is lost while the mesh is thin', async () => {
  const fakes = installFakes()
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
      signalTransport: () => false,
    })
    client.connect()
    const socket = fakes.sockets[0]
    socket.open()
    socket.receive({ type: 'ack', body: { status: 'ok' } })

    await client.initiateConnection(REMOTE)
    await nextTurn()

    const offers = socket.sent.filter((frame) => frame.type === 'offer' && frame.to === REMOTE)
    assert.equal(offers.length, 1, 'the offer fell back to the relay socket')
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})

test('a mesh-delivered frame is only accepted when it is genuinely for this peer', async () => {
  const fakes = installFakes()
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
    })
    const answer = { sdp: 'v=0\r\n' }
    assert.equal(client.injectSignal(await meshEnvelope('answer', answer, { to: 'c'.repeat(64) })), false, 'addressed elsewhere')
    assert.equal(client.injectSignal(await meshEnvelope('answer', answer, { from: LOCAL })), false, 'from ourselves')
    assert.equal(client.injectSignal(await meshEnvelope('answer', answer, { session_id: 'other-room' })), false, 'another room')
    assert.equal(client.injectSignal(await meshEnvelope('answer', answer, { network: 'other-network' })), false, 'another network')
    assert.equal(client.injectSignal(await meshEnvelope('announce', {})), false, 'not a negotiation frame')
    assert.equal(client.injectSignal(null), false)
    assert.equal(fakes.peerConnections.length, 0)
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})

test('a mesh frame that its sender did not sign, or that was changed on the way, is dropped', async () => {
  const fakes = installFakes()
  const logs = []
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      identityMode: 'required',
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
      onLog: (message) => logs.push(message),
      signalTransport: (envelope) => envelope.to === REMOTE,
    })
    await client.initiateConnection(REMOTE)
    await nextTurn()
    const pc = fakes.peerConnections[0]
    const genuine = await meshEnvelope('answer', { sdp: 'v=0\r\na=ice-ufrag:answer\r\n' })

    // A neighbour passing it on makes up an answer "from" the remote: no signature.
    const { from_key: _k, sig: _s, ...unsigned } = genuine
    client.injectSignal({ ...unsigned, message_id: 'forged-1' })
    // Or changes the SDP of a real one.
    client.injectSignal({ ...genuine, body: { sdp: 'v=0\r\na=ice-ufrag:evil\r\n' } })
    // Or signs one with its own key under the remote's ID.
    const other = await peer('mesh-other')
    const { from_key: _k2, sig: _s2, ...mine } = await asSentBy({ ...unsigned, from: other.peerId, message_id: 'forged-2' })
    client.injectSignal({ ...mine, from: REMOTE, from_key: other.publicKey, sig: _s2 })
    await settle()
    await nextTurn()
    assert.equal(pc.remoteDescription, null, 'none of them was applied')
    assert.equal(logs.filter((l) => l.includes('not signed by that peer')).length, 3)

    // The real one is; played again, it counts once.
    client.injectSignal(genuine)
    client.injectSignal(genuine)
    await settle()
    await nextTurn()
    assert.equal(pc.remoteDescription?.sdp, 'v=0\r\na=ice-ufrag:answer\r\n')
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})

test('transition: an older peer\'s unsigned frames are taken, but a peer that has signed is never spoken for unsigned', async () => {
  const fakes = installFakes()
  let client
  try {
    client = createSignalingClient({
      identity: identityFor(LOCAL),
      peerId: LOCAL,
      networkId: 'test-network',
      roomId: 'test-room',
      signalUrl: 'wss://signal.example/ws',
      autoConnect: false,
      signalTransport: (envelope) => envelope.to === REMOTE,
    })
    await client.initiateConnection(REMOTE)
    await nextTurn()
    const pc = fakes.peerConnections[0]
    // The remote has signed one candidate: from then on, unsigned frames "from" it are not taken.
    client.injectSignal(await meshEnvelope('ice_candidate', { candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host' } }))
    await settle()
    const genuine = await meshEnvelope('answer', { sdp: 'v=0\r\na=ice-ufrag:answer\r\n' })
    const { from_key: _k, sig: _s, ...unsigned } = genuine
    client.injectSignal({ ...unsigned, message_id: 'forged', body: { sdp: 'v=0\r\na=ice-ufrag:evil\r\n' } })
    await settle()
    await nextTurn()
    assert.equal(pc.remoteDescription, null, 'an unsigned answer from a peer that signs is dropped')
    client.injectSignal(genuine)
    await settle()
    await nextTurn()
    assert.equal(pc.remoteDescription?.sdp, 'v=0\r\na=ice-ufrag:answer\r\n')
  } finally {
    client?.disconnect()
    fakes.restore()
  }
})
