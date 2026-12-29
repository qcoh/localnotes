const payloadSize = 120
const partSize = length => Math.ceil((length + 4) / dataBlocks(length))
const codecRate = 48000
const packetGap = 0.45
const dataBlocks = length => Math.ceil((length + 4) / payloadSize)
const groups = length => Math.ceil(dataBlocks(length) / 4)
const frameCount = length => dataBlocks(length) + groups(length)


function xorInto(target, source) {
  for (let i = 0; i < source.length; i++) target[i] ^= source[i]
}

function signalFrames(bytes) {
  const payloadSize = partSize(bytes.length)
  const blockSize = payloadSize + 7
  const count = dataBlocks(bytes.length)
  const packet = new Uint8Array(count * payloadSize)
  packet.set(bytes)
  new DataView(packet.buffer).setInt32(bytes.length, crc32(bytes))
  const parity = Array.from({length:groups(bytes.length)}, () => new Uint8Array(payloadSize))
  return Array.from({length:count + parity.length}, (_, index) => {
    const block = new Uint8Array(blockSize)
    const view = new DataView(block.buffer)
    view.setUint16(0, bytes.length)
    block[2] = index
    if (index < count) {
      const part = packet.subarray(index * payloadSize, (index + 1) * payloadSize)
      block.set(part, 3)
      xorInto(parity[index % parity.length], part)
    } else block.set(parity[index - count], 3)
    view.setInt32(blockSize - 4, crc32(block.subarray(0, -4)))
    return block
  })
}

function recover(parts, length) {
  const payloadSize = partSize(length)
  const count = dataBlocks(length)
  const stride = groups(length)
  for (let group = 0; group < stride; group++) {
    const repair = parts[count + group]
    let missing = -1
    for (let i = group; i < count; i += stride) {
      if (parts[i]) {
        if (repair) xorInto(repair, parts[i])
      } else {
        if (!repair || missing !== -1) throw new Error('Too many damaged blocks. Move closer and retry.')
        missing = i
      }
    }
    if (missing !== -1) parts[missing] = repair
  }
  const packet = new Uint8Array(count * payloadSize)
  for (let i = 0; i < count; i++) packet.set(parts[i], i * payloadSize)
  const payload = packet.slice(0, length)
  if (crc32(payload) !== new DataView(packet.buffer).getInt32(length)) throw new Error('Checksum failed. Please retry.')
  return payload
}

function decodeInput(codec, rate, accept) {
  const buffer = new Float32Array(1024)
  let used = 0, position = 0, previous = 0
  return samples => {
    while (position < samples.length - 1) {
      const index = Math.floor(position)
      const fraction = position - index
      const left = index < 0 ? previous : samples[index]
      buffer[used++] = left + fraction * (samples[index + 1] - left)
      position += rate / codecRate
      if (used === buffer.length) {
        used = 0
        const block = codec(buffer)
        if (block.length && accept(block)) return
      }
    }
    previous = samples[samples.length - 1]
    position -= samples.length
  }
}

function receiver(codec, rate, progress, complete, fail) {
  const parts = []
  let length, received = 0, timer
  function finish() {
    clearTimeout(timer)
    try { complete(recover(parts, length)) } catch (error) { fail(error) }
  }
  const receive = decodeInput(codec, rate, block => {
    const blockSize = block.length
    if (blockSize < 12 || blockSize > payloadSize + 7) return
    const view = new DataView(block.buffer, block.byteOffset, block.length)
    if (crc32(block.subarray(0, -4)) !== view.getInt32(blockSize - 4)) return
    const size = view.getUint16(0), index = block[2]
    if (!size || size > 2048 || blockSize !== partSize(size) + 7 || (length && size !== length) || index >= frameCount(size) || parts[index]) return
    length = size
    parts[index] = block.slice(3, -4)
    received += Math.max(0, Math.min(partSize(length), length - index * partSize(length)))
    const count = frameCount(length)
    progress(received * 8, length * 8, index + 1, count, index >= dataBlocks(length))
    clearTimeout(timer)
    if (index + 1 === count) {
      finish()
      return true
    }
    timer = setTimeout(finish, Math.min(3, count - index - 1) * 9500 + 2000)
  })
  return { receive, cancel: () => clearTimeout(timer) }
}

async function openSound(context, signal, inputURL) {
  const suppress = $('suppress')
  const state = $('suppressionState')
  suppress.disabled = true
  state.textContent = ''
  await context.resume()
  signal.throwIfAborted()
  const [gg] = await Promise.all([import('./ggwave-js.min.js'), context.audioWorklet.addModule(inputURL)])
  signal.throwIfAborted()
  const audio = {echoCancellation:false, noiseSuppression:suppress.checked, autoGainControl:false}
  const stream = await navigator.mediaDevices.getUserMedia({audio})
  const stop = () => stream.getTracks().forEach(track => track.stop())
  if (signal.aborted) { stop(); signal.throwIfAborted() }
  signal.addEventListener('abort', stop, {once:true})
  const track = stream.getAudioTracks()[0]
  const supported = navigator.mediaDevices.getSupportedConstraints?.().noiseSuppression
  function reportSuppression() {
    const active = track.getSettings?.().noiseSuppression
    if (typeof active === 'boolean') {
      suppress.checked = active
      state.textContent = active ? 'On for this microphone' : 'Off for this microphone'
    } else {
      state.textContent = supported ? 'Browser did not report the setting' : 'Unavailable in this browser'
    }
    suppress.disabled = !track.applyConstraints || (!supported && active === undefined)
  }
  reportSuppression()
  suppress.onchange = async () => {
    suppress.disabled = true
    const requested = suppress.checked
    try {
      await track.applyConstraints({...audio, noiseSuppression:requested})
      if (!signal.aborted) reportSuppression()
    } catch {
      if (signal.aborted) return
      suppress.checked = !requested
      reportSuppression()
      state.textContent = 'Could not change microphone settings'
    }
  }
  const input = new AudioWorkletNode(context, 'notes-input')
  context.createMediaStreamSource(stream).connect(input)
  input.connect(context.destination)
  let watchdog, decoder, rx
  function pause() {
    clearInterval(watchdog)
    decoder?.cancel()
    if (rx !== undefined) gg.free(rx)
    rx = undefined
    input.port.onmessage = null
  }
  signal.addEventListener('abort', pause, {once:true})
  return {
    listen(quiet, progress, complete, fail, level) {
      pause()
      let lastInput = performance.now()
      watchdog = setInterval(() => {
        if (performance.now() - lastInput > 5000) fail(new Error('Microphone input stopped. Keep this window active and restart pairing.'))
      }, 1000)
      rx = gg.init(gg.getDefaultParameters())
      if (rx < 0) return fail(new Error('Audio decoder unavailable. Close and retry.'))
      decoder = receiver(samples => gg.decode(rx, samples), context.sampleRate, progress, complete, fail)
      input.port.onmessage = event => {
        lastInput = performance.now()
        let power = 0
        for (const sample of event.data) power += sample * sample
        level(Math.max(0, Math.min(1, 1 + Math.log10(power / event.data.length) / 7)))
        try { decoder.receive(event.data) } catch (error) { fail(error) }
      }
    },
    stop,
    pause,
    async send(bytes, quiet, progress) {
      if (bytes.length > 2048) throw new Error('Connection information too large.')
      const protocol = quiet ? gg.ProtocolId.GGWAVE_PROTOCOL_ULTRASOUND_FAST : gg.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST
      const tx = gg.init(gg.getDefaultParameters())
      if (tx < 0) throw new Error('Audio encoder unavailable.')
      const packets = signalFrames(bytes)
      let audio
      try {
        audio = packets.map(packet => {
          const encoded = gg.encode(tx, packet, protocol, quiet ? 40 : 60)
          if (!encoded?.length) throw new Error('Could not encode audio.')
          return new Float32Array(encoded.buffer, encoded.byteOffset, encoded.byteLength / 4).slice()
        })
      } finally { gg.free(tx) }
      const stride = audio[0].length + Math.round(packetGap * codecRate)
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(1, stride * audio.length, codecRate)
      audio.forEach((samples, i) => source.buffer.copyToChannel(samples, 0, i * stride))
      source.connect(context.destination)
      await new Promise((resolve, reject) => {
        const start = context.currentTime + 1.2
        let previous = context.currentTime, advanced = performance.now(), resumed = false
        const update = () => {
          if (context.currentTime !== previous) {
            previous = context.currentTime
            advanced = performance.now()
            resumed = false
          } else if (performance.now() - advanced > 5000) {
            stop()
            reject(new Error('Audio playback stalled. Keep this window active and restart pairing.'))
            return
          } else if (!resumed && context.state !== 'running') {
            resumed = true
            context.resume().catch(reject)
          }
          const blocks = Math.min(audio.length, Math.floor((context.currentTime - start) * codecRate / stride))
          progress(Math.max(0, Math.min(bytes.length, blocks * partSize(bytes.length))) * 8, bytes.length * 8, Math.max(0, blocks), frameCount(bytes.length))
        }
        source.start(start)
        const timer = setInterval(update, 150)
        const stop = () => clearInterval(timer)
        signal.addEventListener('abort', stop, {once:true})
        source.onended = () => {
          stop()
          signal.removeEventListener('abort', stop)
          resolve()
        }
      })
    }
  }
}
