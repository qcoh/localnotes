const sync = [3, 12, 3, 12, 3, 12, 7, 8]
const period = 0.02
const tone = (n, quiet) => quiet ? 15800 + n * 120 : 900 + n * 180

function encodeNibble(n) {
  const a = n & 1, b = n >> 1 & 1, c = n >> 2 & 1, d = n >> 3
  return n | (a ^ b ^ d) << 4 | (a ^ c ^ d) << 5 | (b ^ c ^ d) << 6 | (a ^ b ^ c) << 7
}

function decodeNibble(value) {
  for (let i = 0; i < 16; i++) {
    const diff = encodeNibble(i) ^ value
    if (!(diff & (diff - 1))) return i
  }
  throw new Error('Unclear signal. Move closer and retry.')
}

function waveform(bytes, rate, quiet) {
  const packet = new Uint8Array(bytes.length + 6)
  const view = new DataView(packet.buffer)
  view.setUint16(0, bytes.length)
  packet.set(bytes, 2)
  view.setInt32(packet.length - 4, crc32(bytes))
  const symbols = [...sync]
  for (const byte of packet) symbols.push(encodeNibble(byte >> 4), encodeNibble(byte & 15))
  const samples = new Float32Array(Math.round(symbols.length * rate * period))
  for (const [i, symbol] of symbols.entries()) {
    const start = Math.round(i * rate * period)
    const end = Math.round((i + 1) * rate * period)
    for (let j = start; j < end; j++) {
      const phase = 2 * Math.PI * (j - start) / rate
      const gain = Math.min(1, (j - start) / 60, (end - j) / 60) * (quiet ? 0.065 : 0.24)
      samples[j] = gain * (Math.sin(tone(symbol & 15, quiet) * phase) + Math.sin(tone(16 + (symbol >> 4), quiet) * phase))
    }
  }
  return samples
}

function receiver(rate, quiet, progress, complete) {
  const step = rate * period
  const coefficients = Array.from({length:32}, (_, i) => 2 * Math.cos(2 * Math.PI * tone(i, quiet) / rate))
  let samples = new Float32Array(), offset = 0, locked = false, high, length
  const packet = []
  function peak(start, base) {
    let best = -1, power = 0.00001
    for (let i = base; i < base + 16; i++) {
      let a = 0, b = 0
      const coefficient = coefficients[i]
      for (let j = Math.round(start + step * 0.19); j < start + step * 0.81; j++) {
        const v = samples[j] + coefficient * a - b
        b = a
        a = v
      }
      const energy = a * a + b * b - coefficient * a * b
      if (energy > power) { power = energy; best = i - base }
    }
    return best
  }
  function matches(start) {
    return sync.every((n, i) => peak(start + i * step, 0) === n)
  }
  return chunk => {
    const joined = new Float32Array(samples.length + chunk.length)
    joined.set(samples)
    joined.set(chunk, samples.length)
    samples = joined
    while (!locked && offset + (sync.length + 1) * step <= samples.length) {
      if (matches(offset)) {
        let width = 0
        while (width < 7 && matches(offset + (width + 1) * step / 8)) width++
        offset += step * (sync.length + width / 16)
        locked = true
      } else offset += step / 8
    }
    while (locked && offset + step <= samples.length) {
      const symbol = peak(offset, 0) | peak(offset, 16) << 4
      const nibble = decodeNibble(symbol)
      offset += step
      if (high === undefined) { high = nibble; continue }
      packet.push(high * 16 + nibble)
      high = undefined
      if (packet.length === 2) {
        length = packet[0] * 256 + packet[1]
        if (!length || length > 2048) throw new Error('Invalid signal length.')
      }
      if (length) progress(Math.round(100 * packet.length / (length + 6)))
      if (packet.length === length + 6) {
        const bytes = Uint8Array.from(packet)
        const payload = bytes.slice(2, -4)
        if (crc32(payload) !== new DataView(bytes.buffer).getInt32(length + 2)) throw new Error('Signal damaged. Try again.')
        return complete(payload)
      }
    }
    samples = samples.slice(Math.floor(offset))
    offset %= 1
  }
}

async function openSound(context, signal, inputURL) {
  await context.resume()
  signal.throwIfAborted()
  await context.audioWorklet.addModule(inputURL)
  signal.throwIfAborted()
  const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}})
  const stop = () => stream.getTracks().forEach(track => track.stop())
  if (signal.aborted) { stop(); signal.throwIfAborted() }
  signal.addEventListener('abort', stop, {once:true})
  const input = new AudioWorkletNode(context, 'notes-input')
  context.createMediaStreamSource(stream).connect(input)
  input.connect(context.destination)
  return {
    listen(quiet, progress, complete, fail) {
      const receive = receiver(context.sampleRate, quiet, progress, complete)
      input.port.onmessage = event => {
        try { receive(event.data) } catch (error) { fail(error) }
      }
    },
    stop,
    pause() { input.port.onmessage = null },
    async send(bytes, quiet) {
      if (bytes.length > 2048) throw new Error('Connection information too large.')
      const samples = waveform(bytes, context.sampleRate, quiet)
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(1, samples.length, context.sampleRate)
      source.buffer.copyToChannel(samples, 0)
      source.connect(context.destination)
      await new Promise(resolve => {
        source.onended = resolve
        source.start(context.currentTime + 0.6)
      })
    }
  }
}
