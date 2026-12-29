const sync = [3, 12, 5, 14, 7, 1]
const period = 0.024
const blockSize = 32
const symbolCount = (blockSize + 1) * 2
const frameSize = sync.length + symbolCount
const tone = (n, quiet) => quiet ? 15800 + n * 120 : 820 + n * 125
const duration = length => Math.ceil((length + 6) / blockSize) * frameSize * period

function parity(value) {
  value ^= value >> 4
  value ^= value >> 2
  return (value ^ value >> 1) & 1
}

const branches = Array.from({length:128}, (_, state) => parity(state & 0o171) | parity(state & 0o133) << 1)
const position = index => index * 17 % symbolCount

function encodeBlock(bytes) {
  const symbols = new Uint8Array(symbolCount)
  let state = 0
  for (let i = 0; i < symbolCount * 4; i++) {
    state = (state << 1 | (bytes[i >> 3] >> (i % 8) & 1)) & 127
    symbols[position(i >> 2)] |= branches[state] << (2 * (i % 4))
  }
  return symbols
}

function decodeBlock(metrics) {
  const trace = new Uint8Array(symbolCount * 4 * 64)
  let scores = new Float64Array(64).fill(-Infinity)
  let next = new Float64Array(64)
  scores[0] = 0
  for (let i = 0; i < symbolCount * 4; i++) {
    const offset = position(i >> 2) * 8 + 2 * (i % 4)
    const a = metrics[offset], b = metrics[offset + 1]
    const weights = [0, a, b, a + b]
    for (let state = 0; state < 64; state++) {
      const lower = state >> 1
      const left = scores[lower] + weights[branches[state]]
      const right = scores[lower + 32] + weights[branches[state + 64]]
      next[state] = Math.max(left, right)
      trace[i * 64 + state] = right > left ? lower + 32 : lower
    }
    const swap = scores
    scores = next
    next = swap
  }
  const bytes = new Uint8Array(blockSize)
  let state = 0
  for (let i = symbolCount * 4 - 1; i >= 0; i--) {
    if (i < blockSize * 8) bytes[i >> 3] |= (state & 1) << (i % 8)
    state = trace[i * 64 + state]
  }
  return bytes
}

function waveform(bytes, rate, quiet) {
  const packet = new Uint8Array(bytes.length + 6)
  const view = new DataView(packet.buffer)
  view.setUint16(0, bytes.length)
  packet.set(bytes, 2)
  view.setInt32(packet.length - 4, crc32(bytes))
  const symbols = []
  for (let i = 0; i < packet.length; i += blockSize) {
    symbols.push(...sync.map(n => n | (15 - n) << 4), ...encodeBlock(packet.subarray(i, i + blockSize)))
  }
  const samples = new Float32Array(Math.round((symbols.length + 1) * rate * period))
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
  let samples = new Float32Array(), offset = 0, length, count = 0, locked = false
  let missedSync = 0
  const metrics = new Float64Array(symbolCount * 8)
  const packet = []
  const powers = new Float64Array(16)
  const floor = new Float64Array(32)
  const size = Math.round(step * 0.78)
  const window = Float64Array.from({length:size}, (_, i) => {
    const edge = Math.min(i, size - 1 - i) / size
    return edge >= 0.2 ? 1 : Math.sin(edge * Math.PI * 2.5) ** 2
  })
  const segment = new Float64Array(size)
  let lastStart = -1, observations = 0, searchSteps = 0
  function measure(start, base, learn = false) {
    let total = 0
    const first = Math.round(start + step * 0.15)
    if (first !== lastStart) {
      for (let j = 0; j < size; j++) segment[j] = samples[first + j] * window[j]
      lastStart = first
    }
    for (let i = 0; i < 16; i++) {
      let a = 0, b = 0
      const coefficient = coefficients[base + i]
      for (let j = 0; j < size; j++) {
        const v = segment[j] + coefficient * a - b
        b = a
        a = v
      }
      const energy = a * a + b * b - coefficient * a * b
      const bin = base + i
      if (learn) {
        const weight = observations < 10 ? 1 / observations : energy < floor[bin] ? 0.25 : 0.06
        floor[bin] += weight * (energy - floor[bin])
      }
      const residual = Math.max(0, energy - 1.6 * floor[bin])
      powers[i] = residual * residual / (energy + 4 * floor[bin] + 1e-10)
      total += powers[i]
    }
    return total + 0.00001
  }
  function confidence(start, base, index) {
    const total = measure(start, base)
    const strongest = Math.max(...powers)
    const reliability = Math.min(1, strongest / (0.00001 + 2 * (total - strongest)))
    for (let bit = 0; bit < 4; bit++) {
      let zero = 0, one = 0
      for (let i = 0; i < 16; i++) {
        if (i & (1 << bit)) one = Math.max(one, powers[i])
        else zero = Math.max(zero, powers[i])
      }
      metrics[index + bit] = reliability * (one - zero) / total
    }
  }
  function score(start) {
    let sum = 0
    for (let i = 0; i < sync.length; i++) {
      const at = start + i * step
      const low = measure(at, 0)
      const left = powers[sync[i]] / low
      const high = measure(at, 16)
      sum += Math.max(left, powers[15 - sync[i]] / high)
      if (!packet.length && i === 1 && sum < 0.8) return 0
    }
    return sum
  }
  return chunk => {
    const joined = new Float32Array(samples.length + chunk.length)
    joined.set(samples)
    joined.set(chunk, samples.length)
    samples = joined
    lastStart = -1
    while (offset + step <= samples.length) {
      if (!locked) {
        if (offset + (sync.length + 1) * step > samples.length) break
        if (!packet.length && score(offset) < 3.6) {
          if (++searchSteps % 4 === 0 && offset >= step) {
            observations++
            measure(offset - step, 0, true)
            measure(offset - step, 16, true)
          }
          offset += step / 4
          continue
        }
        let weight = 0, shift = 0
        for (let i = packet.length ? -4 : -2; i <= (packet.length ? 4 : 7); i++) {
          const at = offset + step * i / 8
          if (at < 0) continue
          const strength = Math.max(0, score(at) - 3) ** 2
          shift += strength * i / 8
          weight += strength
        }
        missedSync = weight ? 0 : missedSync + 1
        if (missedSync >= 2) throw new Error('Lost the audio signal. Keep both devices close and try again.')
        offset += step * (sync.length + (weight ? shift / weight : 0))
        locked = true
        if (!packet.length) progress(0, 0)
        continue
      }
      confidence(offset, 0, count * 8)
      confidence(offset, 16, count * 8 + 4)
      offset += step
      if (++count < symbolCount) continue
      packet.push(...decodeBlock(metrics))
      count = 0
      locked = false
      if (!length) {
        length = packet[0] * 256 + packet[1]
        if (!length || length > 2048) throw new Error('Could not read the signal. Try standard mode at moderate volume.')
      }
      progress(Math.min(length, packet.length - 2) * 8, length * 8)
      if (packet.length >= length + 6) {
        const bytes = Uint8Array.from(packet)
        const payload = bytes.slice(2, length + 2)
        if (crc32(payload) !== new DataView(bytes.buffer).getInt32(length + 2)) throw new Error('Signal damaged. Keep both devices still and retry in standard mode.')
        return complete(payload)
      }
    }
    const discard = Math.max(0, Math.floor(offset - step))
    samples = samples.slice(discard)
    offset -= discard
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
    listen(quiet, progress, complete, fail, level) {
      const receive = receiver(context.sampleRate, quiet, progress, complete)
      input.port.onmessage = event => {
        let power = 0
        for (const sample of event.data) power += sample * sample
        level(Math.max(0, Math.min(1, 1 + Math.log10(power / event.data.length) / 7)))
        try { receive(event.data) } catch (error) { fail(error) }
      }
    },
    stop,
    pause() { input.port.onmessage = null },
    async send(bytes, quiet, progress) {
      if (bytes.length > 2048) throw new Error('Connection information too large.')
      const samples = waveform(bytes, context.sampleRate, quiet)
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(1, samples.length, context.sampleRate)
      source.buffer.copyToChannel(samples, 0)
      source.connect(context.destination)
      await new Promise(resolve => {
        const start = context.currentTime + 0.6
        const update = () => {
          const blocks = Math.floor((context.currentTime - start) / (frameSize * period))
          progress(Math.max(0, Math.min(bytes.length, blocks * blockSize - 2)) * 8, bytes.length * 8)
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
