const identityAlgorithm = {name:'ECDSA', namedCurve:'P-256'}
const signatureAlgorithm = {name:'ECDSA', hash:'SHA-256'}
const binary = value => new TextEncoder().encode(JSON.stringify(value))
const base64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)))
const unbase64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0))
const digest = value => crypto.subtle.digest('SHA-256', binary(value))

async function deviceStore() {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('notes-devices', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('devices')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  function record(method, ...args) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('devices', method === 'get' ? 'readonly' : 'readwrite')
      const request = tx.objectStore('devices')[method](...args)
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error)
    })
  }
  let keys = await record('get', 'self')
  if (!keys) {
    const pair = await crypto.subtle.generateKey(identityAlgorithm, false, ['sign','verify'])
    try { await record('add', pair, 'self') }
    catch (error) { if (error.name !== 'ConstraintError') throw error }
    keys = await record('get', 'self')
  }
  return {keys, record, close: () => db.close()}
}

async function authenticate(session, pc, channel, caller, store) {
  const {signal, fail, status} = session
  let keys, record
  const ordered = (local, remote) => caller ? [local, remote] : [remote, local]
  const fingerprints = ordered(pc.localDescription, pc.remoteDescription).map(description => {
    const matches = [...description.sdp.matchAll(/^a=fingerprint:sha-256 ([\da-f:]+)\r?$/gim)]
    if (matches.length !== 1) throw new Error('Unsupported device certificate.')
    return matches[0][1].toUpperCase()
  })
  const send = (type, value) => {
    signal.throwIfAborted()
    channel.send(JSON.stringify([type, value]))
  }
  const nonce = base64(crypto.getRandomValues(new Uint8Array(32)))
  let identity, commitment, peer, transcript, approved = false, accepted = false, saved = false
  let step = 0
  const invalid = new Error('Device verification failed. Nothing was paired.')
  async function remember() {
    if (!approved || !accepted || saved) return
    signal.throwIfAborted()
    saved = true
    await record('put', {paired:Date.now()}, 'peer:' + peer)
    signal.throwIfAborted()
    session.connected()
  }
  async function approve() {
    approved = true
    $('approve').hidden = true
    status('Waiting for confirmation on the other device…')
    send('accept', true)
    await remember()
  }
  async function handle(message) {
    signal.throwIfAborted()
    const [type, value] = JSON.parse(message)
    if (type !== ['commit','reveal','proof','accept'][step++]) throw invalid
    if (type === 'commit') {
      commitment = value
      send('reveal', [identity, nonce])
    } else if (type === 'reveal') {
      const [id, random] = value
      if (typeof id !== 'string' || typeof random !== 'string' || id === identity || unbase64(random).length !== 32 ||
          base64(await digest([id, random])) !== commitment) throw invalid
      peer = id
      transcript = ['notes-v1', fingerprints, ordered([identity, nonce], [id, random])]
      send('proof', base64(await crypto.subtle.sign(signatureAlgorithm, keys.privateKey, binary([caller, transcript]))))
    } else if (type === 'proof') {
      const publicKey = await crypto.subtle.importKey('raw', unbase64(peer), identityAlgorithm, false, ['verify'])
      if (!await crypto.subtle.verify(signatureAlgorithm, publicKey, unbase64(value), binary([!caller, transcript]))) throw invalid
      const known = await record('get', 'peer:' + peer)
      const hash = new DataView(await digest(transcript))
      signal.throwIfAborted()
      $('code').textContent = String(hash.getUint32(0) % 1000000).padStart(6, '0')
      status(`${known ? 'Recognized device.' : 'New device.'} Confirm only if both screens show the same code.`)
      $('approve').hidden = false
      $('approve').onclick = () => approve().catch(fail)
    } else {
      if (value !== true) throw invalid
      accepted = true
      await remember()
    }
  }
  let queue = (async () => {
    const device = await store
    keys = device.keys
    record = device.record
    identity = base64(await crypto.subtle.exportKey('raw', keys.publicKey))
    send('commit', base64(await digest([identity, nonce])))
  })()
  let count = 0
  channel.onmessage = event => {
    if (++count > 4 || typeof event.data !== 'string' || event.data.length > 512) return fail(invalid)
    queue = queue.then(() => handle(event.data)).catch(fail)
  }
  await queue
}

$('listen').onclick = () => {
  $('settings').close()
  const dialog = $('listening')
  const controller = new AbortController()
  const signal = controller.signal
  const status = text => { if (!signal.aborted) $('progress').textContent = text }
  $('code').textContent = ''
  $('approve').hidden = $('call').hidden = $('quiet').disabled = true
  $('soundOptions').hidden = false
  for (const phase of ['request', 'reply']) {
    $(phase + 'Bits').textContent = 'Waiting'
    $(phase + 'Bar').value = 0
  }
  $('micLevel').hidden = true
  $('volume').value = 0
  $('checks').textContent = $('network').textContent = ''
  status('Preparing microphone…')
  dialog.showModal()
  if (navigator.wakeLock) {
    navigator.wakeLock.request('screen').then(lock => {
      const release = () => lock.release().catch(() => {})
      if (signal.aborted) release()
      else signal.addEventListener('abort', release, {once:true})
    }).catch(() => {})
  }
  const timer = setTimeout(() => fail(new Error('Pairing timed out. Try again.')), 420000)
  function stop() {
    clearTimeout(timer)
    controller.abort()
    $('micLevel').hidden = true
    $('approve').hidden = $('call').hidden = $('soundOptions').hidden = true
    $('code').textContent = ''
  }
  function fail(error) {
    if (signal.aborted) return
    status(error.message || 'Could not pair devices.')
    stop()
  }
  dialog.onclose = stop
  window.addEventListener('pagehide', () => dialog.close(), {once:true, signal})
  const store = deviceStore()
  store.then(device => {
    if (signal.aborted) device.close()
    else signal.addEventListener('abort', device.close, {once:true})
  }).catch(fail)
  const session = {
    status, fail, signal,
    transfer(phase, action, bits, total, finished = false, block, blocks) {
      if (signal.aborted) return
      const bar = $(phase + 'Bar')
      if (total) bar.value = finished ? 1 : Math.min(0.99, blocks ? block / blocks : bits / total)
      else bar.value = 0
      $(phase + 'Bits').textContent = total ? `${action} ${bits} / ${total} bits` : '0 bits checked'
    },
    async ready(pc, channel, caller) {
      $('soundOptions').hidden = true
      status('Verifying device…')
      try { await authenticate(session, pc, channel, caller, store) }
      catch (error) { fail(error) }
    },
    connected() {
      clearTimeout(timer)
      status('Device saved. Connected until you close this window.')
      $('code').textContent = ''
    }
  }
  connectNearby(session, './audio-input.js').catch(fail)
}
