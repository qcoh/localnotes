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

async function signalBytes(description) {
  const stream = new Blob([JSON.stringify(description)]).stream().pipeThrough(new CompressionStream('deflate'))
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
  const description = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(0, length)))
  const invalid = new Error('Invalid connection request.')
  if (description?.type !== expectedType || typeof description.sdp !== 'string') throw invalid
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

async function connectNearby(session, inputURL) {
  const {signal, status, fail, ready, transfer} = session
  if (!window.isSecureContext) throw new Error('This page is not secure. Open Notes over trusted HTTPS. HTTP on a LAN address cannot use the microphone.')
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access is unavailable in this browser.')
  const missing = ['RTCPeerConnection', 'AudioContext', 'AudioWorkletNode', 'CompressionStream', 'DecompressionStream'].filter(name => !window[name])
  if (missing.length) throw new Error(`Browser support missing: ${missing.join(', ')}. Check browser settings or update your browser.`)
  const context = new AudioContext()
  const stopAudio = () => { if (context.state !== 'closed') context.close() }
  signal.addEventListener('abort', stopAudio, {once:true})
  const sound = await openSound(context, signal, inputURL)
  signal.throwIfAborted()
  const pc = new RTCPeerConnection({iceServers:[]})
  signal.addEventListener('abort', () => pc.close(), {once:true})
  const quiet = $('quiet')
  const send = $('call')
  let caller = false, channel, busy = false, deadline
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
      sound.pause()
      sound.stop()
      stopAudio()
      ready(pc, channel, caller)
    }
    if (channel.readyState === 'open') opened()
    else channel.onopen = opened
  }
  pc.oniceconnectionstatechange = pc.onconnectionstatechange = updateNetwork
  pc.ondatachannel = event => attach(event.channel)
  function lock() {
    busy = true
    quiet.disabled = true
    send.hidden = true
    sound.pause()
    $('micLevel').hidden = true
  }
  async function transmit(description) {
    const bytes = await signalBytes(description)
    signal.throwIfAborted()
    status(`Sending ${caller ? 'request' : 'reply'} · ${bytes.length} bytes · ${frameCount(bytes.length)} packets`)
    const phase = caller ? 'request' : 'reply'
    const update = (bits, total, block, blocks) => {
      transfer(phase, 'Sending', bits, total, false, block, blocks)
      if (blocks) status(`${block >= dataBlocks(bytes.length) ? 'Sending recovery data' : 'Sending ' + phase} · packet ${Math.min(block + 1, blocks)} of ${blocks}`)
    }
    update(0, bytes.length * 8)
    await sound.send(bytes, quiet.checked, update)
    signal.throwIfAborted()
    transfer(phase, 'Sent', bytes.length * 8, bytes.length * 8, true)
  }
  function listen() {
    if (quiet.checked && context.sampleRate < 40000) return fail(new Error('Quiet mode unavailable at this sample rate.'))
    const phase = caller ? 'reply' : 'request'
    $('micLevel').hidden = false
    status(caller ? 'Listening for reply. Allow up to 10 seconds per packet.' : 'Listening. Start on one device only. Allow up to 10 seconds per packet.')
    const timeout = caller && setTimeout(() => fail(new Error('No reply detected. Check the other screen and try again.')), 55000)
    if (timeout) signal.addEventListener('abort', () => clearTimeout(timeout), {once:true})
    sound.listen(quiet.checked, (bits, total, block, blocks, repairing) => {
      if (timeout) clearTimeout(timeout)
      quiet.disabled = true
      send.hidden = true
      transfer(phase, 'Checked', bits, total, false, block, blocks)
      status(`${repairing ? 'Checking recovery data' : 'Receiving ' + phase} · packet ${block} of ${blocks}`)
    }, bytes => {
      lock()
      transfer(phase, 'Verified', bytes.length * 8, bytes.length * 8, true)
      respond(bytes).catch(fail)
    }, fail, level => { $('volume').value = level })
  }
  async function respond(bytes) {
    status(caller ? 'Reply verified. Connecting over the local network…' : 'Request verified. Preparing automatic reply…')
    remote = await remoteSignal(bytes, caller ? 'answer' : 'offer')
    updateNetwork()
    await negotiate(pc, remote, signal, transmit)
    if (signal.aborted || failing || channel?.readyState === 'open') return
    sampleChecks()
    poll = setInterval(sampleChecks, 1000)
    status('Audio complete. Connecting over the local network…')
    updateNetwork()
    deadline = setTimeout(() => {
      updateNetwork()
      networkFailure('WebRTC timed out after the audio exchange.')
    }, 35000)
  }
  send.onclick = async () => {
    if (busy) return
    lock()
    caller = true
    status('Preparing request…')
    try {
      attach(pc.createDataChannel('notes-v1'))
      await publish(pc, await pc.createOffer(), signal, transmit)
      listen()
    } catch (error) { fail(error) }
  }
  quiet.onchange = listen
  send.hidden = false
  quiet.disabled = false
  listen()
}
