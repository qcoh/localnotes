import { getModem } from './chirp.js'

export async function openChirp(context, session, onReceive) {
  const {signal, status, fail} = session
  const mode = document.getElementById('profile')
  const send = document.getElementById('sendAudio')
  const bar = document.getElementById('airtime')
  const info = document.getElementById('audioInfo')
  const rate = context.sampleRate
  let decoder, modem, active = false, replying = false, timer, watchdog, lastInput, header
  const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}})
  const stop = () => {
    active = false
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
    modem = getModem(mode.value)
    if (!modem.supports(rate)) return fail(new Error('Choose a different mode for this microphone.'))
    decoder = modem.createDemodulator(rate)
    active = true
    lastInput = performance.now()
    header = null
    bar.value = 0
    info.textContent = `${modem.label} · ${rate} Hz`
    status(replying ? 'Listening for the automatic reply…' : 'Listening. Tap Send request on one device only.')
    send.disabled = replying
  }
  mode.onchange = listen
  input.port.onmessage = ({data}) => {
    if (!active || signal.aborted) return
    lastInput = performance.now()
    try {
      for (const event of decoder.process(data)) {
        if (event.kind === 'header' && event.type === (replying ? 202 : 201)) {
          header = event
          send.disabled = mode.disabled = true
          status(replying ? 'Receiving reply…' : 'Receiving request…')
        } else if (event.kind === 'progress' && header) {
          bar.value = event.symbols / event.totalSymbols
          info.textContent = `${header.length} bytes · ${Math.floor(bar.value * 100)}%`
        } else if (event.kind === 'error' && header) {
          fail(new Error(`Chirp: ${event.reason}. Try Robust on both devices.`))
          return
        } else if (event.kind === 'frame' && event.frame.type === (replying ? 202 : 201)) {
          active = false
          bar.value = 1
          send.disabled = mode.disabled = true
          info.textContent = `${event.frame.payload.length} bytes verified · ${event.stats.correctedBytes} corrected`
          onReceive(event.frame.payload).catch(fail)
          return
        }
      }
    } catch (error) { fail(error) }
  }
  watchdog = setInterval(() => {
    if (active && performance.now() - lastInput > 5000) fail(new Error('Microphone stopped. Reopen pairing.'))
  }, 1000)
  listen()
  return {
    stop,
    pause() {
      active = false
      send.disabled = mode.disabled = true
    },
    async transmit(bytes, caller) {
      signal.throwIfAborted()
      if (bytes.length > modem.maxPayload) throw new Error('Description too large for this mode. Try Fast.')
      const samples = modem.modulate({type:caller ? 201 : 202, payload:bytes}, rate)
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(1, samples.length, rate)
      source.buffer.copyToChannel(samples, 0)
      source.connect(context.destination)
      status(caller ? 'Sending request…' : 'Sending automatic reply…')
      const start = context.currentTime + 0.8
      const duration = samples.length / rate
      bar.value = 0
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Audio playback stalled.')), (duration + 6) * 1000)
        const cancel = () => { clearTimeout(timeout); reject(signal.reason) }
        signal.addEventListener('abort', cancel, {once:true})
        source.onended = () => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        timer = setInterval(() => {
          bar.value = Math.max(0, (context.currentTime - start) / duration)
          info.textContent = `${bytes.length} bytes · ${Math.ceil(duration * (1 - bar.value))} s remaining`
        }, 120)
        source.start(start)
      })
      clearInterval(timer)
      signal.throwIfAborted()
      bar.value = 1
      if (caller) {
        replying = true
        listen()
      } else {
        info.textContent = 'Reply sent'
        stop()
      }
    }
  }
}
