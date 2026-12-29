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

const requestChunk = 54
const replyChunk = 18

function qrFrames(bytes, caller) {
  const qrChunk = caller ? requestChunk : replyChunk
  const count = Math.ceil(bytes.length / qrChunk)
  if (count > 255) throw new Error('Use copy and paste for this connection.')
  const id = crypto.getRandomValues(new Uint8Array(4))
  return Array.from({length:count}, (_, index) => {
    const chunk = bytes.subarray(index * qrChunk, (index + 1) * qrChunk)
    return String.fromCharCode(78, caller ? 1 : 2, ...id, count, index, ...chunk)
  })
}

function collectFrames(caller, progress) {
  const qrChunk = caller ? replyChunk : requestChunk
  const chunks = new Map()
  let session
  return frame => {
    if (!frame || frame.length <= 8 || frame.length > qrChunk + 8 || frame[0] !== 78 || frame[1] !== (caller ? 2 : 1)) return
    const count = frame[6], index = frame[7]
    if (count > Math.ceil(6144 / qrChunk) || index >= count || (index < count - 1 && frame.length !== qrChunk + 8)) return
    const id = frame.slice(2, 7).join('.')
    if (session && session !== id) return
    session = id
    if (chunks.has(index)) return
    chunks.set(index, frame.slice(8))
    progress(chunks.size, count)
    if (chunks.size !== count) return
    const bytes = new Uint8Array((count - 1) * qrChunk + chunks.get(count - 1).length)
    for (const [part, data] of chunks) bytes.set(data, part * qrChunk)
    return bytes
  }
}

function drawCode(canvas, text, reply = false) {
  const qr = qrcode(reply ? 2 : 0, 'M')
  qr.addData(text)
  qr.make()
  const size = qr.getModuleCount()
  canvas.width = canvas.height = (size + 8) * 6
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = 'black'
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (qr.isDark(y, x)) ctx.fillRect((x + 4) * 6, (y + 4) * 6, 6, 6)
    }
  }
}

function scanFrame(video, ctx, mode) {
  const {videoWidth:w, videoHeight:h} = video
  const side = Math.round(Math.min(w, h) * (mode === 2 ? 0.55 : 1))
  const width = mode ? side : w, height = mode ? side : h
  const scale = mode ? Math.min(3, 720 / side) : Math.min(1, 1280 / Math.max(w, h))
  const canvas = ctx.canvas
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  ctx.drawImage(video, (w - width) / 2, (h - height) / 2, width, height, 0, 0, canvas.width, canvas.height)
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  if (mode) {
    const pixels = image.data
    const histogram = new Uint32Array(256)
    for (let i = 0; i < pixels.length; i += 4) {
      const gray = (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) >> 2
      histogram[gray]++
      pixels[i] = gray
    }
    const cutoff = pixels.length / 400
    let low = 0, high = 255, dark = 0, light = 0
    while (low < 255 && (dark += histogram[low]) < cutoff) low++
    while (high > 0 && (light += histogram[high]) < cutoff) high--
    const gain = 255 / Math.max(12, high - low)
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = pixels[i + 1] = pixels[i + 2] = (pixels[i] - low) * gain
    }
  }
  return jsQR(image.data, image.width, image.height, {inversionAttempts:'dontInvert'})
}

async function connectNearby(session) {
  const {signal, status, fail, ready} = session
  if (!window.isSecureContext) throw new Error('Open Notes over trusted HTTPS or localhost to pair devices.')
  const missing = ['RTCPeerConnection', 'CompressionStream', 'DecompressionStream'].filter(name => !window[name])
  if (missing.length) throw new Error(`Browser support missing: ${missing.join(', ')}`)
  const pc = new RTCPeerConnection({iceServers:[]})
  signal.addEventListener('abort', () => pc.close(), {once:true})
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
      stopCamera()
      clearCodes()
      ready(pc, channel, caller)
    }
    if (channel.readyState === 'open') opened()
    else channel.onopen = opened
  }
  pc.oniceconnectionstatechange = pc.onconnectionstatechange = updateNetwork
  pc.ondatachannel = event => attach(event.channel)
  const video = $('camera')
  const scan = $('scan')
  const outgoing = $('outgoing')
  const call = $('call')
  const receive = $('receive')
  let scanning, scanTimer, cycle
  $('qr').onclick = () => {
    const enlarged = $('pairing').classList.toggle('enlarged')
    $('qr').setAttribute('aria-pressed', enlarged)
    $('qr').scrollIntoView({block:'center'})
  }
  $('qr').onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      $('qr').click()
    }
  }
  function showFrames(bytes) {
    const frames = qrFrames(bytes, caller)
    let index = 0
    const show = () => {
      if (outgoing.hidden) return
      drawCode($('qr'), frames[index], !caller)
      $('frame').textContent = `QR ${index + 1} of ${frames.length} · Keep the camera still`
      index = (index + 1) % frames.length
    }
    show()
    if (frames.length > 1) cycle = setInterval(show, caller ? 650 : 1000)
  }
  function stopCamera() {
    scanning = null
    clearTimeout(scanTimer)
    video.srcObject?.getTracks().forEach(track => track.stop())
    video.srcObject = null
    video.hidden = true
    scan.textContent = caller ? 'Scan reply' : 'Scan request'
    outgoing.hidden = !$('outCode').value
  }
  function clearCodes() {
    $('inCode').value = $('outCode').value = ''
    clearInterval(cycle)
    $('pairing').classList.remove('enlarged')
    $('qr').setAttribute('aria-pressed', 'false')
    $('frame').textContent = ''
    $('qr').width = 0
    outgoing.hidden = true
  }
  clearCodes()
  stopCamera()
  call.hidden = receive.hidden = $('manual').open = false
  scan.hidden = !navigator.mediaDevices?.getUserMedia
  signal.addEventListener('abort', () => { stopCamera(); clearCodes() }, {once:true})
  async function transmit(description) {
    const bytes = await signalBytes(description)
    signal.throwIfAborted()
    const text = 'notes:2:' + base64(bytes)
    if (text.length > 8192) throw new Error('Connection code too large.')
    $('outCode').value = text
    outgoing.hidden = false
    $('qr').hidden = false
    status(caller ? 'Scan this request on the other device. Then scan its reply here.' : 'Scan this reply on the first device. Tap the QR code to enlarge it.')
    try { showFrames(bytes) } catch {
      $('qr').hidden = true
      status('QR unavailable. Copy the code to the other device instead.')
    }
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
    stopCamera()
    try {
      if (text.length > 8192 || !text.startsWith('notes:2:')) throw new Error()
      remote = await remoteSignal(unbase64(text.slice(8)), caller ? 'answer' : 'offer')
    } catch {
      busy = false
      status(`Invalid code. Scan or paste a Notes ${caller ? 'reply' : 'request'}.`)
      return
    }
    if (signal.aborted) return
    clearCodes()
    call.hidden = receive.hidden = true
    status(caller ? 'Connecting over the local network…' : 'Preparing reply…')
    try {
      await negotiate(pc, remote, signal, transmit)
      if (signal.aborted || failing || channel?.readyState === 'open') return
      sampleChecks()
      poll = setInterval(sampleChecks, 1000)
      updateNetwork()
      deadline = setTimeout(() => networkFailure('WebRTC timed out. Start a new connection.'), 60000)
    } catch (error) { fail(error) }
  }
  $('useCode').onclick = () => accept($('inCode').value.trim())
  scan.onclick = async () => {
    if (scanning) { stopCamera(); return }
    if (busy) return
    const attempt = scanning = {}
    const collect = collectFrames(caller, (seen, count) => status(`Scanned ${seen} of ${count} · Keep still`))
    status('Center the whole QR code in the preview. Keep the white border visible.')
    $('pairing').classList.remove('enlarged')
    $('qr').setAttribute('aria-pressed', 'false')
    scan.textContent = 'Stop camera'
    outgoing.hidden = true
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', {willReadFrequently:true})
    function cameraFailed() {
      if (scanning !== attempt) return
      stopCamera()
      status('Camera unavailable. Allow camera access or paste a code.')
      $('manual').open = true
    }
    let attemptNumber = 0
    function readFrame() {
      if (scanning !== attempt) return
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          const mode = caller ? attemptNumber++ % 3 : 0
          const result = scanFrame(video, ctx, mode)
          const bytes = collect(result?.binaryData)
          if (bytes) return accept('notes:2:' + base64(bytes))
        }
        scanTimer = setTimeout(readFrame, 110)
      } catch { cameraFailed() }
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment',width:{ideal:1280}}})
      if (scanning !== attempt) { stream.getTracks().forEach(track => track.stop()); return }
      video.srcObject = stream
      video.hidden = false
      await video.play()
      readFrame()
    } catch { cameraFailed() }
  }
  call.onclick = async () => {
    if (busy) return
    busy = caller = true
    stopCamera()
    call.hidden = receive.hidden = true
    status('Preparing request…')
    try {
      attach(pc.createDataChannel('notes-v1'))
      await publish(pc, await pc.createOffer(), signal, transmit)
    } catch (error) { fail(error) }
  }
}
