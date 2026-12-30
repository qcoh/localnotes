import { crc32 } from './export.js'

const chips = 127, size = 4 * chips, clock = 12000, carrier = 783 * clock / size
const tau = 2 * Math.PI
const sync = [16, 15, 5, 10, 3, 12, 6, 9]
export const maxPayload = 512
export const supports = rate => rate >= 44100
const symbols = length => sync.length + 12 + 12 * Math.ceil((length + 4) / 5)
export const airtime = length => symbols(length) * size / clock

const bits = Array(7).fill(1)
for (let i = 7; i < chips; i++) bits.push(bits[i-4] ^ bits[i-5] ^ bits[i-6] ^ bits[i-7])
const sequence = bits.map(bit => 2 * bit - 1)
const pedestal = new Float64Array(size).fill(1 / chips)
for (let k = 1; k <= 63; k++) {
  let x = 0, y = 0
  sequence.forEach((value, i) => {
    x += value * Math.cos(tau * k * i / chips)
    y += value * Math.sin(tau * k * i / chips)
  })
  for (let i = 0; i < size; i++) {
    const angle = tau * k * i / size
    pedestal[i] += 2 * (x * Math.cos(angle) + y * Math.sin(angle)) / chips
  }
}
const waves = Array.from({length:17}, (_, value) => {
  const base = pedestal.map((p, i) => p * (1 + Math.sin(tau * (4 + value) * i / size)))
  const real = new Float64Array(size), imag = new Float64Array(size)
  for (let k = 0; k <= 67 + value; k++) {
    let x = 0, y = 0
    for (let i = 0; i < size; i++) {
      x += base[i] * Math.cos(tau * k * i / size)
      y -= base[i] * Math.sin(tau * k * i / size)
    }
    for (let i = 0; i < size; i++) {
      const angle = tau * k * i / size
      real[i] += (x * Math.cos(angle) - y * Math.sin(angle)) / size
      imag[i] += (x * Math.sin(angle) + y * Math.cos(angle)) / size
    }
  }
  const norm = Math.sqrt(real.reduce((sum, v, i) => sum + v*v + imag[i]**2, 0))
  return {real, imag, norm}
})
const shifts = Array.from({length:17}, (_, j) => {
  const angle = tau * 0.3 * (j - 8) / size
  return {cos:pedestal.map((_, i) => Math.cos(angle * i)), sin:pedestal.map((_, i) => Math.sin(angle * i))}
})

function double(n) {
  return (n << 1) ^ (n & 8 ? 19 : 0)
}
function parity(block) {
  let a = 0, b = 0
  for (let i = 0; i < 10; i++) {
    a ^= block[i]
    b = double(b ^ block[i])
  }
  return [a, b]
}
function encode(bytes) {
  const result = []
  for (let i = 0; i < bytes.length; i += 5) {
    const block = []
    for (let j = i; j < i + 5; j++) block.push(bytes[j] >> 4, bytes[j] & 15)
    result.push(...block, ...parity(block))
  }
  return result
}
function correct(block) {
  const [a, b] = parity(block)
  const error = a ^ block[10], check = b ^ block[11]
  if (!error || !check) return Number(!!(error || check))
  let value = error
  for (let i = 9; i >= 0; i--) {
    value = double(value)
    if (value === check) {
      block[i] ^= error
      return 1
    }
  }
  return -1
}
export function modulate({type, payload}, rate) {
  const length = payload.length
  if (!supports(rate) || length > maxPayload) throw new RangeError('Unsupported ultrasonic frame')
  const header = new Uint8Array([type, length >> 8, length, 0, 0])
  const body = new Uint8Array(length + 4)
  body.set(payload)
  new DataView(header.buffer).setUint16(3, crc32(header.subarray(0, 3)))
  new DataView(body.buffer).setInt32(length, crc32(payload))
  const data = [...sync, ...encode(header), ...encode(body)]
  const samples = new Float32Array(Math.ceil(airtime(length) * rate))
  for (let i = 0; i < samples.length; i++) {
    const t = i * clock / rate, j = Math.floor(t), f = t - j
    const wave = waves[data[Math.floor(j / size)]]
    const u = j % size, v = (u + 1) % size
    const x = wave.real[u] * (1 - f) + wave.real[v] * f
    const y = wave.imag[u] * (1 - f) + wave.imag[v] * f
    const phase = tau * carrier * i / rate
    samples[i] = 0.3 * (x * Math.sin(phase) + y * Math.cos(phase)) * Math.min(1, i / 100, (samples.length - i) / 100)
  }
  return samples
}

export function createDemodulator(rate) {
  const real = Array(size / 2).fill(0), imag = Array(size / 2).fill(0)
  let phase = 0, time = 0, x = 0, y = 0, offset = 0, locked = false
  let block = [], bytes = [], type, length, count, correctedSymbols
  const px = new Float64Array(8), py = new Float64Array(8)
  const rx = new Float64Array(size), ry = new Float64Array(size)
  function locate(first, last, step) {
    let best = -1, start, shift
    for (let pos = first; pos <= last; pos += step) {
      px.fill(0)
      py.fill(0)
      for (let i = 0; i < size; i++) {
        px[i >> 6] += real[pos + i] * pedestal[i]
        py[i >> 6] += imag[pos + i] * pedestal[i]
      }
      for (const candidate of shifts) {
        let a = 0, b = 0
        for (let j = 0; j < 8; j++) {
          const c = candidate.cos[j * 64], s = candidate.sin[j * 64]
          a += px[j] * c - py[j] * s
          b += py[j] * c + px[j] * s
        }
        const score = a*a + b*b
        if (score > best) { best = score; start = pos; shift = candidate }
      }
    }
    return {start, shift, best}
  }
  function symbol({start, shift}) {
    for (let i = 0; i < size; i++) {
      const a = real[start+i], b = imag[start+i]
      rx[i] = a * shift.cos[i] - b * shift.sin[i]
      ry[i] = b * shift.cos[i] + a * shift.sin[i]
    }
    let best = -1, value = 0
    for (let k = 0; k < waves.length; k++) {
      const wave = waves[k]
      let a = 0, b = 0
      for (let i = 0; i < size; i++) {
        a += rx[i] * wave.real[i] + ry[i] * wave.imag[i]
        b += ry[i] * wave.real[i] - rx[i] * wave.imag[i]
      }
      const score = (a*a + b*b) / (wave.norm ** 2)
      if (score > best) { best = score; value = k }
    }
    return value
  }
  function acquire() {
    let power = 0
    for (let j = 0; j < size; j++) power += real[offset+j] ** 2 + imag[offset+j] ** 2
    if (!power) return false
    const peak = locate(offset, offset + size / 2, 2)
    if (peak.best < power * size * 0.035) return false
    let errors = 0, pos = peak.start
    for (const expected of sync) {
      const path = locate(Math.max(0, pos - 3), pos + 3, 1)
      if (symbol(path) !== expected && ++errors > 2) return false
      pos = path.start + size
    }
    offset = pos
    block = []
    bytes = []
    length = undefined
    count = correctedSymbols = 0
    return true
  }
  function consume(events) {
    const path = locate(offset - 3, offset + 3, 1)
    block.push(symbol(path) & 15)
    offset = path.start + size
    if (length !== undefined) events.push({kind:'progress', symbols:++count, totalSymbols:symbols(length) - sync.length - 12})
    if (block.length !== 12) return
    const result = correct(block)
    if (result < 0) return reject(events)
    correctedSymbols += result
    for (let i = 0; i < 10; i += 2) bytes.push(block[i] * 16 + block[i + 1])
    block = []
    if (length === undefined) {
      type = bytes[0]
      length = bytes[1] * 256 + bytes[2]
      if (length > maxPayload || (crc32(bytes.slice(0, 3)) & 65535) !== bytes[3] * 256 + bytes[4]) return reject(events)
      events.push({kind:'header', type, length})
      bytes = []
    } else if (bytes.length >= length + 4) {
      const body = Uint8Array.from(bytes), payload = body.slice(0, length)
      if (crc32(payload) !== new DataView(body.buffer).getInt32(length)) return reject(events)
      events.push({kind:'frame', frame:{type, payload}, stats:{correctedSymbols}})
      locked = false
    }
  }
  function reject(events) {
    locked = false
    events.push({kind:'error'})
  }
  return {
    process(samples) {
      const events = []
      for (const sample of samples) {
        x += sample * Math.cos(phase)
        y -= sample * Math.sin(phase)
        phase = (phase + tau * carrier / rate) % tau
        time += clock
        if (time >= rate) {
          real.push(x)
          imag.push(y)
          x = y = 0
          time -= rate
        }
      }
      while (real.length - offset >= (locked ? size + 3 : size * (sync.length + 1))) {
        if (locked) consume(events)
        else if (!(locked = acquire())) offset += size / 2
      }
      if (offset > 3) {
        real.splice(0, offset - 3)
        imag.splice(0, offset - 3)
        offset = 3
      }
      return events
    }
  }
}
