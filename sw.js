const cacheName = 'notes-v32'
const assets = ['./', 'index.html', 'style.css', 'app.js', 'export.js', 'connect.js', 'ultrasonic.js', 'acoustic.js', 'mic.js', 'pair.js', 'manifest.webmanifest', 'icon.png']
const shareURL = new URL('./share', self.location).href
self.oninstall = event => event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()))
self.onactivate = event => event.waitUntil((async () => {
  const old = (await caches.keys()).filter(name => /^notes-v\d+$/.test(name) && name !== cacheName)
  await Promise.all(old.map(name => caches.delete(name)))
  await self.clients.claim()
})())

async function receive(request) {
  const error = status => new Response('Unable to receive this share.', {
    status, headers: { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' }
  })
  const site = request.headers.get('Sec-Fetch-Site')
  const origin = request.headers.get('Origin')
  if (request.mode !== 'navigate' || request.destination !== 'document' || (request.referrer && request.referrer !== 'about:client') ||
      (site && site !== 'none') || (origin && origin !== 'null' && origin !== self.location.origin)) return error(403)
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded' || !request.body) return error(415)
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let body = ''
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 131072) {
      reader.cancel()
      return error(413)
    }
    body += decoder.decode(value, { stream:true })
  }
  const fields = new URLSearchParams(body + decoder.decode())
  const names = ['title', 'text', 'url']
  if (fields.size > names.length || [...fields.keys()].some(name => !names.includes(name))) return error(400)
  const text = [...new Set(names.map(name => fields.get(name)).filter(Boolean))].join('\n\n')
  if (!text.trim() || text.length > 32768) return error(400)
  const inbox = await caches.open('notes-inbox')
  for (const entry of await inbox.keys()) {
    const response = await inbox.match(entry)
    if (response && Number(response.headers.get('Expires-At')) < Date.now()) await inbox.delete(entry)
  }
  if ((await inbox.keys()).length >= 16) return error(429)
  const id = 'share-' + crypto.randomUUID()
  await inbox.put(id, new Response(text, { headers:{ 'Expires-At': String(Date.now() + 60000), 'Confirm-Share': site === 'none' ? 'no' : 'yes' } }))
  return Response.redirect(new URL('./#' + id, self.location), 303)
}

self.onfetch = event => {
  const request = event.request
  if (request.method === 'POST' && request.url === shareURL) {
    event.respondWith(receive(request))
    return
  }
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  const asset = assets.find(path => new URL(path, self.location).href === url.origin + url.pathname)
  if (asset) event.respondWith(caches.open(cacheName).then(cache => cache.match(asset)))
}
