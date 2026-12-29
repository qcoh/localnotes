async function signalBytes(pc, candidates) {
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 12000)
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve() }
    }
    pc.onicegatheringstatechange()
  })
  let sdp = pc.localDescription.sdp
  if (!sdp.includes(' typ host') && candidates.size) {
    sdp = sdp.replace(/^a=end-of-candidates\r?\n/gm, '').trimEnd() + '\r\n'
    for (const candidate of candidates) sdp += `a=${candidate}\r\n`
  }
  if (!sdp.includes(' typ host')) {
    if (pc.iceGatheringState !== 'complete') throw new Error('Local network discovery timed out. Check your network connection and retry.')
    throw new Error('WebRTC found no local address. Check VPN, proxy and WebRTC privacy settings. No relay is configured.')
  }
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function remoteSignal(bytes, type) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
  const decoder = new TextDecoder('utf-8', {fatal:true})
  let sdp = ''
  while (true) {
    const {value, done} = await reader.read()
    if (done) break
    if (sdp.length + value.length > 16384) { reader.cancel(); throw new Error('Signal too large.') }
    sdp += decoder.decode(value)
  }
  const lines = sdp.split(/\r?\n/)
  const media = lines.filter(line => line.startsWith('m='))
  if (media.length !== 1 || !media[0].startsWith('m=application ') || !sdp.includes('webrtc-datachannel') ||
      lines.some(line => line.startsWith('a=candidate:') && !/ typ host(?: |$)/.test(line))) throw new Error('Invalid connection request.')
  return {type, sdp}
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
  const candidates = new Set()
  pc.onicecandidate = ({candidate}) => {
    if (candidate?.type === 'host') candidates.add(candidate.candidate)
  }
  const quiet = $('quiet')
  const send = $('call')
  let caller = false, channel, busy = false
  function attach(data) {
    if (channel || data.label !== 'notes-v1') return fail(new Error('Unexpected channel.'))
    channel = data
    channel.onclose = () => fail(new Error('Device disconnected.'))
    function opened() {
      if (signal.aborted) return
      sound.pause()
      sound.stop()
      stopAudio()
      ready(pc, channel, caller)
    }
    if (channel.readyState === 'open') opened()
    else channel.onopen = opened
  }
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') fail(new Error('Could not connect. Check both devices are on the same local network.'))
  }
  pc.ondatachannel = event => attach(event.channel)
  function lock() {
    busy = true
    quiet.disabled = true
    send.hidden = true
    sound.pause()
    $('micLevel').hidden = true
  }
  async function transmit() {
    const bytes = await signalBytes(pc, candidates)
    signal.throwIfAborted()
    status(`Sending ${caller ? 'request' : 'reply'} · ${frameCount(bytes.length)} packets, about 9 seconds each`)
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
    status(caller ? 'Listening for reply. First packet takes about 9 seconds.' : 'Listening. Start on one device only. Allow 9 seconds per packet.')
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
    await pc.setRemoteDescription(await remoteSignal(bytes, caller ? 'answer' : 'offer'))
    if (!caller) {
      await pc.setLocalDescription(await pc.createAnswer())
      await transmit()
      if (channel?.readyState !== 'open') status('Reply sent. Waiting for the local network connection…')
    }
  }
  send.onclick = async () => {
    if (busy) return
    lock()
    caller = true
    status('Preparing request…')
    try {
      attach(pc.createDataChannel('notes-v1'))
      await pc.setLocalDescription(await pc.createOffer())
      await transmit()
      listen()
    } catch (error) { fail(error) }
  }
  quiet.onchange = listen
  send.hidden = false
  quiet.disabled = false
  listen()
}
