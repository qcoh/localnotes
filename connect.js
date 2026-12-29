const compactVersion = 1
const hexBytes = text => text.match(/../g).map(pair => parseInt(pair, 16))
const hexString = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

function packDescription(sdp) {
  const lines = sdp.trim().split(/\r?\n/)
  const field = name => lines.find(line => line.startsWith(name))?.slice(name.length)
  const media = lines.filter(line => line.startsWith('m='))
  const mid = field('a=mid:')
  const role = ['actpass', 'active', 'passive'].indexOf(field('a=setup:'))
  const fingerprint = field('a=fingerprint:sha-256 ')
  const port = Number(field('a=sctp-port:'))
  const maximum = Number(field('a=max-message-size:') ?? 65536)
  if (media.length !== 1 || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0]) ||
      role < 0 || !/^(?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(fingerprint) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(maximum) || maximum < 0 || maximum > 0xffffffff ||
      field('a=group:') !== `BUNDLE ${mid}` || lines.includes('a=ice-lite')) return null
  const bytes = [compactVersion, role, port >> 8, port, maximum >>> 24, maximum >>> 16, maximum >>> 8, maximum]
  bytes.push(...hexBytes(fingerprint.replaceAll(':', '')))
  for (const text of [mid, field('a=ice-ufrag:'), field('a=ice-pwd:')]) {
    if (!text || !/^[\w+/-]{1,255}$/.test(text)) return null
    bytes.push(text.length, ...new TextEncoder().encode(text))
  }
  const addresses = []
  for (const line of lines.filter(line => line.startsWith('a=candidate:'))) {
    const [, component, protocol, priority, host, candidatePort, typ, kind] = line.split(' ')
    const transport = protocol?.toLowerCase() === 'udp' ? 0 : ['tcp', 'TCP'].includes(protocol) ? ['','active','passive','so'].indexOf(line.match(/ tcptype (\w+)/)?.[1]) : -1
    if (component !== '1' || transport < 0 || typ !== 'typ' || kind !== 'host' || !/^\d{1,10}$/.test(priority) || +priority > 0xffffffff ||
        !/^\d{1,5}$/.test(candidatePort) || +candidatePort > 65535 || !/^[\w.:-]{1,255}$/.test(host)) return null
    bytes.push(transport, priority >>> 24, priority >>> 16, priority >>> 8, +priority, candidatePort >> 8, +candidatePort)
    const ref = addresses.indexOf(host)
    if (ref >= 0) bytes.push(0, ref)
    else {
      addresses.push(host)
      if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) && host.split('.').every(n => +n <= 255)) bytes.push(1, ...host.split('.').map(Number))
      else if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.local$/i.test(host)) bytes.push(2, ...hexBytes(host.slice(0, 36).replaceAll('-', '')))
      else bytes.push(3, host.length, ...new TextEncoder().encode(host))
    }
  }
  return addresses.length && addresses.length <= 255 ? Uint8Array.from(bytes) : null
}

function unpackDescription(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  let offset = 1
  const invalid = new Error('Invalid compact connection request.')
  function read(size) {
    const start = offset
    offset += size
    if (offset > bytes.length) throw invalid
    return bytes.subarray(start, offset)
  }
  const byte = () => read(1)[0]
  function number(size) {
    const start = offset
    read(size)
    return size === 2 ? view.getUint16(start) : view.getUint32(start)
  }
  function text(pattern) {
    const result = String.fromCharCode(...read(byte()))
    if (!pattern.test(result)) throw invalid
    return result
  }
  const role = ['actpass','active','passive'][byte()]
  const port = number(2), maximum = number(4)
  const fingerprint = hexString(read(32)).toUpperCase().match(/../g).join(':')
  const token = /^[\w+/-]+$/
  const mid = text(token), user = text(token), password = text(token)
  if (!role || !port || user.length < 4 || password.length < 22) throw invalid
  const lines = ['v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0', `a=group:BUNDLE ${mid}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=mid:${mid}`,
    `a=ice-ufrag:${user}`, `a=ice-pwd:${password}`, `a=fingerprint:sha-256 ${fingerprint}`,
    `a=setup:${role}`, `a=sctp-port:${port}`, `a=max-message-size:${maximum}`]
  const addresses = []
  let foundation = 0
  while (offset < bytes.length) {
    const transport = byte(), priority = number(4), candidatePort = number(2), format = byte()
    let host
    if (format === 0) host = addresses[byte()]
    else if (format === 1) host = read(4).join('.')
    else if (format === 2) host = hexString(read(16)).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5.local')
    else if (format === 3) host = text(/^[\w.:-]+$/)
    if (!host || !candidatePort || transport > 3 || ++foundation > 128) throw invalid
    if (format) addresses.push(host)
    const suffix = transport ? ` tcptype ${['','active','passive','so'][transport]}` : ''
    lines.push(`a=candidate:${foundation} 1 ${transport ? 'tcp' : 'udp'} ${priority} ${host} ${candidatePort} typ host${suffix}`)
  }
  if (!foundation) throw invalid
  return [...lines, 'a=end-of-candidates', ''].join('\r\n')
}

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
  const compact = packDescription(sdp)
  if (compact && compact.length <= 2048) return compact
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function remoteSignal(bytes, type) {
  if (bytes[0] === compactVersion) return {type, sdp:unpackDescription(bytes)}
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
