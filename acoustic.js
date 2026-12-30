import { getModem } from './chirp.js'

export async function openChirp(context, session, onReceive) {
  const {signal, status, fail} = session
  const mode = document.getElementById('profile')
  const send = document.getElementById('sendAudio')
  const bar = document.getElementById('airtime')
  const info = document.getElementById('audioInfo')
  const rate = context.sampleRate
  let decoder, modem, active = false, stopped = false, timer, watchdog, lastInput, header
  const request = 211, reply = 212, ack = 213, idSize = 8, maxAttempts = 4
  let id, outgoing, retry, finishPlayback, attempts = 0, delivered = false
  const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}})
  const stop = () => {
    if (stopped) return
    stopped = true
    active = false
    clearTimeout(retry)
    finishPlayback?.()
    clearInterval(timer)
    clearInterval(watchdog)
    stream.getTracks().forEach(track => track.stop())
    if (context.state !== 'closed') context.close()
  }
  if (signal.aborted) { stop(); signal.throwIfAborted() }
  signal.addEventListener('abort', stop, {once:true})
  await context.audioWorklet.addModule('./mic.js')
  signal.throwIfAborted()
  const input = new AudioWorkletNode(context, 'chirp-input')
  context.createMediaStreamSource(stream).connect(input)
  input.connect(context.destination)
  function listen() {
    if (stopped) return
    decoder = modem.createDemodulator(rate)
    active = true
    lastInput = performance.now()
    header = null
    bar.value = 0
    send.disabled = mode.disabled = !!id
    if (!id) status('Listening. Tap Send request on one device only.')
    else if (!delivered) status(outgoing.type === request ? 'Listening for the automatic reply…' : 'Waiting for reply confirmation…')
  }
  function selectMode() {
    modem = getModem(mode.value)
    if (!modem.supports(rate)) return fail(new Error('Choose a different mode for this microphone.'))
    info.textContent = `${modem.label} · ${rate} Hz`
    listen()
  }
  async function play({type, payload}) {
    active = false
    clearTimeout(retry)
    const samples = modem.modulate({type, payload}, rate)
    const source = context.createBufferSource()
    source.buffer = context.createBuffer(1, samples.length, rate)
    source.buffer.copyToChannel(samples, 0)
    source.connect(context.destination)
    const start = context.currentTime + 0.8
    const duration = samples.length / rate
    bar.value = 0
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Audio playback stalled.')), (duration + 6) * 1000)
      finishPlayback = () => { clearTimeout(timeout); resolve() }
      source.onended = finishPlayback
      timer = setInterval(() => {
        bar.value = Math.max(0, (context.currentTime - start) / duration)
        info.textContent = `${payload.length} bytes · ${Math.ceil(duration * (1 - bar.value))} s remaining`
      }, 120)
      source.start(start)
    })
    clearInterval(timer)
    signal.throwIfAborted()
    if (!stopped) bar.value = 1
  }
  async function sendFrame() {
    if (stopped) return
    if (++attempts > maxAttempts) return fail(new Error('No audio confirmation after four attempts. Try Robust on both devices.'))
    const label = outgoing.type === request ? 'request' : 'reply'
    status(`Sending ${label} · attempt ${attempts}/${maxAttempts}…`)
    await play(outgoing)
    if (stopped) return
    listen()
    const wait = outgoing.type === request ? 24 + modem.airtime(modem.maxPayload) : 3 + modem.airtime(idSize)
    function repeat() {
      if (header) retry = setTimeout(repeat, 500)
      else sendFrame().catch(fail)
    }
    retry = setTimeout(repeat, wait * 1000)
  }
  function expected(type) {
    if (!id) return type === request
    return outgoing?.type === request ? type === reply : type === ack || type === request
  }
  async function receive({type, payload}) {
    if (type === ack) {
      stop()
      info.textContent = 'Reply confirmed'
      return
    }
    if (type === request) {
      if (id) return sendFrame()
      id = payload.slice(0, idSize)
    } else {
      status('Confirming reply…')
      await play({type:ack, payload:id})
      if (stopped) return
      listen()
      if (delivered) {
        status('Connecting over the local network…')
        return
      }
      delivered = true
    }
    await onReceive(payload.slice(idSize))
  }
  mode.onchange = selectMode
  input.port.onmessage = ({data}) => {
    if (!active || signal.aborted) return
    lastInput = performance.now()
    try {
      for (const event of decoder.process(data)) {
        if (event.kind === 'header' && expected(event.type)) {
          header = event
          send.disabled = mode.disabled = true
          status(event.type === ack ? 'Receiving confirmation…' : event.type === reply ? 'Receiving reply…' : 'Receiving request…')
        } else if (event.kind === 'progress' && header) {
          bar.value = event.symbols / event.totalSymbols
          info.textContent = `${header.length} bytes · ${Math.floor(bar.value * 100)}%`
        } else if (event.kind === 'error' && header) {
          listen()
          info.textContent = 'Damaged audio · waiting for repeat'
          return
        } else if (event.kind === 'frame' && expected(event.frame.type)) {
          const {type, payload} = event.frame
          if ((type === ack ? payload.length !== idSize : payload.length <= idSize) ||
              (id && !id.every((byte, i) => payload[i] === byte))) {
            listen()
            return
          }
          active = false
          clearTimeout(retry)
          send.disabled = mode.disabled = true
          info.textContent = `${payload.length} bytes verified · ${event.stats.correctedBytes} corrected`
          receive(event.frame).catch(fail)
          return
        }
      }
    } catch (error) { fail(error) }
  }
  watchdog = setInterval(() => {
    if (active && performance.now() - lastInput > 5000) fail(new Error('Microphone stopped. Reopen pairing.'))
  }, 1000)
  selectMode()
  return {
    stop,
    pause() {
      active = false
      send.disabled = mode.disabled = true
    },
    async transmit(bytes, caller) {
      signal.throwIfAborted()
      if (bytes.length + idSize > modem.maxPayload) throw new Error('Description too large for this mode. Try Fast.')
      if (caller) id = crypto.getRandomValues(new Uint8Array(idSize))
      const payload = new Uint8Array(idSize + bytes.length)
      payload.set(id)
      payload.set(bytes, idSize)
      outgoing = {type:caller ? request : reply, payload}
      await sendFrame()
    }
  }
}
