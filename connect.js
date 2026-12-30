async function publish(pc, description, signal, transmit) {
  await pc.setLocalDescription(description)
  signal.throwIfAborted()
  if (pc.iceGatheringState !== 'complete') {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('Local network discovery timed out.')), 20000)
      function finish(error) {
        clearTimeout(timeout)
        pc.removeEventListener('icegatheringstatechange', check)
        signal.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve()
      }
      function abort() { finish(signal.reason) }
      function check() {
        if (pc.iceGatheringState === 'complete') finish()
      }
      signal.addEventListener('abort', abort, {once:true})
      pc.addEventListener('icegatheringstatechange', check)
      check()
    })
  }
  signal.throwIfAborted()
  if (!pc.localDescription.sdp.includes(' typ host')) throw new Error('WebRTC found no local address. Check VPN, proxy and WebRTC privacy settings.')
  await transmit(pc.localDescription)
}

const signalTerms = [
  'v=0\r\no=- ', ' 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE ',
  'a=msid-semantic: WMS', 'm=application ', ' UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 ', 'a=candidate:', ' 1 udp ', ' 1 tcp ', ' typ host', ' tcptype active',
  ' generation 0', ' network-id ', ' network-cost ', 'a=end-of-candidates',
  'a=ice-ufrag:', 'a=ice-pwd:', 'a=ice-options:trickle', 'a=fingerprint:sha-256 ',
  'a=setup:actpass', 'a=setup:active', 'a=setup:passive', 'a=mid:', 'a=sctp-port:5000',
  'a=max-message-size:262144', 'a=max-message-size:', '.local', '\r\n'
]

function expandSignal(text) {
  return text.replace(/[\x00-\x1b]/g, token => signalTerms[token.charCodeAt(0)])
}

async function signalBytes(description) {
  const {type, sdp} = description
  let packed = sdp
  for (const [i, term] of signalTerms.entries()) packed = packed.replaceAll(term, String.fromCharCode(i))
  const compact = expandSignal(packed) === sdp
  const data = new TextEncoder().encode(compact ? packed : sdp)
  const header = (type === 'offer' ? 1 : 2) + (compact ? 0 : 2)
  const stream = new Blob([Uint8Array.of(header), data]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function remoteSignal(bytes, expectedType) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
  const buffer = new Uint8Array(16384)
  let length = 0
  while (true) {
    const {value, done} = await reader.read()
    if (done) break
    if (length + value.length > buffer.length) { reader.cancel(); throw new Error('Signal too large.') }
    buffer.set(value, length)
    length += value.length
  }
  const invalid = new Error('Invalid connection request.')
  const header = buffer[0]
  if (header < 1 || header > 4 || (header % 2 ? 'offer' : 'answer') !== expectedType) throw invalid
  const text = new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(1, length))
  const sdp = header <= 2 ? expandSignal(text) : text
  if (sdp.length > 16384) throw invalid
  const description = {type:expectedType, sdp}
  const lines = description.sdp.split(/\r?\n/)
  const media = lines.filter(line => line.startsWith('m='))
  const candidates = lines.filter(line => line.startsWith('a=candidate:'))
  if (media.length !== 1 || !media[0].startsWith('m=application ') || !media[0].includes('webrtc-datachannel') ||
      !candidates.length || candidates.some(line => !/ typ host(?: |$)/.test(line))) throw invalid
  return description
}

function candidateSummary(description) {
  const lines = description?.sdp.match(/^a=candidate:.*$/gm) || []
  const counts = new Map()
  for (const line of lines) {
    const fields = line.split(/\s+/)
    const host = fields[4] || ''
    const family = host.endsWith('.local') ? 'mDNS' : host.includes(':') ? 'IPv6' : 'IPv4'
    const label = `${family}/${fields[2]?.toLowerCase() === 'udp' ? 'UDP' : 'TCP'}`
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  return Array.from(counts, ([name, count]) => `${count} ${name}`).join(', ') || 'none'
}

function iceSummary(stats) {
  const pairs = []
  stats.forEach(report => {
    if (report.type === 'candidate-pair') pairs.push(report)
  })
  if (!pairs.length) return 'No candidate pairs reported'
  function total(field) {
    if (pairs.some(pair => !Number.isFinite(pair[field]))) return '–'
    return pairs.reduce((sum, pair) => sum + pair[field], 0)
  }
  return `Pairs: ${pairs.length} · Checks sent: ${total('requestsSent')} · Received: ${total('requestsReceived')} · Replies received: ${total('responsesReceived')}`
}

async function negotiate(pc, description, signal, transmit) {
  await pc.setRemoteDescription(description)
  if (description.type === 'offer') await publish(pc, await pc.createAnswer(), signal, transmit)
}

async function connectNearby(session) {
  const {signal, status, fail, ready} = session
  if (!window.isSecureContext) throw new Error('Open Notes over trusted HTTPS or localhost to pair devices.')
  const missing = ['RTCPeerConnection', 'CompressionStream', 'DecompressionStream'].filter(name => !window[name])
  if (missing.length) throw new Error(`Browser support missing: ${missing.join(', ')}`)
  const pc = new RTCPeerConnection({iceServers:[]})
  signal.addEventListener('abort', () => pc.close(), {once:true})
  let caller = false, channel, busy = false, deadline, audio
  const network = $('network')
  let remote, poll, failing = false, lastChecks = ''
  async function sampleChecks() {
    try {
      const summary = iceSummary(await pc.getStats())
      if (signal.aborted) return
      if (!lastChecks || summary.startsWith('Pairs:')) lastChecks = summary
      $('checks').textContent = lastChecks
    } catch {
      if (!signal.aborted && !lastChecks) $('checks').textContent = 'ICE statistics unavailable'
    }
  }
  function stopChecks() {
    clearInterval(poll)
    clearTimeout(deadline)
  }
  async function networkFailure(message) {
    if (failing || signal.aborted) return
    failing = true
    stopChecks()
    await Promise.race([sampleChecks(), new Promise(resolve => setTimeout(resolve, 500))])
    fail(new Error(message))
  }
  function updateNetwork() {
    if (signal.aborted) return
    const dtls = pc.sctp?.transport?.state || 'pending'
    network.textContent = `ICE: ${pc.iceConnectionState} · DTLS: ${dtls} · Channel: ${channel?.readyState || 'pending'} · Local: ${candidateSummary(pc.localDescription)} · Peer: ${candidateSummary(remote)}`
    if (pc.iceConnectionState === 'failed') networkFailure('ICE failed. No direct network path was established.')
    else if (pc.connectionState === 'failed') networkFailure('WebRTC transport failed. Check the connection stages below.')
  }
  signal.addEventListener('abort', stopChecks, {once:true})
  function attach(data) {
    if (channel || data.label !== 'notes-v1') return fail(new Error('Unexpected channel.'))
    channel = data
    channel.onclose = () => networkFailure('Device disconnected.')
    channel.onerror = () => networkFailure('WebRTC data channel error.')
    function opened() {
      if (signal.aborted) return
      stopChecks()
      updateNetwork()
      audio?.stop()
      clearCodes()
      ready(pc, channel, caller)
    }
    if (channel.readyState === 'open') opened()
    else channel.onopen = opened
  }
  pc.oniceconnectionstatechange = pc.onconnectionstatechange = updateNetwork
  pc.ondatachannel = event => attach(event.channel)
  const outgoing = $('outgoing')
  const call = $('call')
  const receive = $('receive')
  function clearCodes() {
    $('inCode').value = $('outCode').value = ''
    outgoing.hidden = true
  }
  clearCodes()
  call.hidden = receive.hidden = $('manual').open = false
  signal.addEventListener('abort', clearCodes, {once:true})
  async function transmit(description) {
    const bytes = await signalBytes(description)
    signal.throwIfAborted()
    if (audio) return audio.transmit(bytes, caller)
    const text = 'notes:2:' + base64(bytes)
    if (text.length > 8192) throw new Error('Connection code too large.')
    $('outCode').value = text
    outgoing.hidden = false
    status(caller ? 'Copy the request to the other device, then paste its reply here.' : 'Copy this reply to the first device.')
    receive.hidden = !caller
    busy = false
  }
  $('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('outCode').value)
      status('Code copied. Paste it on the other device.')
    } catch {
      $('outCode').select()
      status('Copy the selected code manually.')
    }
  }
  async function accept(text) {
    if (busy || signal.aborted) return
    busy = true
    try {
      if (text.length > 8192 || !text.startsWith('notes:2:')) throw new Error()
      remote = await remoteSignal(unbase64(text.slice(8)), caller ? 'answer' : 'offer')
    } catch {
      busy = false
      status(`Invalid code. Paste a Notes ${caller ? 'reply' : 'request'}.`)
      return
    }
    if (signal.aborted) return
    await establish()
  }
  async function establish() {
    clearCodes()
    $('audioMode').hidden = call.hidden = receive.hidden = true
    status(caller ? 'Connecting over the local network…' : 'Preparing reply…')
    try {
      await negotiate(pc, remote, signal, transmit)
      if (signal.aborted || failing || channel?.readyState === 'open') return
      if (audio) status('Connecting over the local network…')
      sampleChecks()
      poll = setInterval(sampleChecks, 1000)
      updateNetwork()
      deadline = setTimeout(() => networkFailure('WebRTC timed out. Start a new connection.'), 60000)
    } catch (error) { fail(error) }
  }
  $('useCode').onclick = () => accept($('inCode').value.trim())
  $('audioMode').onclick = async () => {
    if (busy) return
    busy = true
    $('exchange').hidden = true
    $('acoustic').hidden = false
    $('sendAudio').disabled = $('profile').disabled = true
    $('airtime').value = 0
    $('audioInfo').textContent = ''
    status('Preparing microphone…')
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) throw new Error('Microphone or audio processing unavailable.')
      const context = new AudioContext()
      signal.addEventListener('abort', () => { if (context.state !== 'closed') context.close() }, {once:true})
      await context.resume()
      const {openChirp} = await import('./acoustic.js')
      signal.throwIfAborted()
      audio = await openChirp(context, session, async bytes => {
        busy = true
        if (caller) audio.stop()
        remote = await remoteSignal(bytes, caller ? 'answer' : 'offer')
        signal.throwIfAborted()
        await establish()
      })
      signal.throwIfAborted()
      busy = false
      $('profile').disabled = false
    } catch (error) { fail(error) }
  }
  $('sendAudio').onclick = call.onclick = async () => {
    if (busy) return
    busy = caller = true
    audio?.pause()
    $('audioMode').hidden = true
    call.hidden = receive.hidden = true
    status('Preparing request…')
    try {
      attach(pc.createDataChannel('notes-v1'))
      await publish(pc, await pc.createOffer(), signal, transmit)
    } catch (error) { fail(error) }
  }
}
