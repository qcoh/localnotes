const $ = id => document.getElementById(id)
const editor = $('editor')
const prefix = 'notes:'
let key
let created
let dirty = false

function title(text) {
  return text.slice(0, 256).trim().split('\n', 1)[0].replace(/^#+\s*/, '') || 'Untitled'
}

function allNotes() {
  return Object.keys(localStorage).filter(k => k.startsWith(prefix))
    .map(key => {
      try {
        const { text, created = null, updated } = JSON.parse(localStorage.getItem(key))
        if (typeof text === 'string') return { key, text, created, updated }
      } catch {}
    })
    .filter(Boolean)
    .sort((a,b) => b.updated - a.updated);
}

function render() {
  const notes = allNotes()
  $('export').disabled = !notes.length
  $('empty').hidden = !!notes.length
  $('search').hidden = !notes.length
  const query = $('search').value.toLowerCase().trim()
  const list = $('list')
  list.replaceChildren()
  for (const note of notes) {
    if (!note.text.toLowerCase().includes(query)) continue
    const button = document.createElement('button')
    const heading = document.createElement('strong')
    const preview = document.createElement('span')
    heading.textContent = title(note.text)
    preview.textContent = note.text.slice(0, 512).trim().split('\n').slice(1).join(' ').trim() || new Date(note.updated).toLocaleDateString()
    button.append(heading, preview)
    bindNote(button, note)
    list.append(button)
  }
  if (notes.length && !list.childElementCount) list.textContent = 'No matching notes'
}

function save() {
  if (!dirty) return true
  try {
    localStorage.setItem(key, JSON.stringify({ text:editor.value, created, updated:Date.now() }))
    dirty = false
    $('status').textContent = 'Saved on this device'
    return true
  } catch {
    $('status').textContent = 'Couldn’t save. Copy your text before leaving.'
    return false
  }
}

const formatted = $('formatted')

function element(parent, tag, className = '', text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  parent.append(node)
  return node
}

function inline(parent, text, budget) {
  const tokens = /`[^`]{1,512}`|\[[^\]]{1,256}\]\([^)]{0,512}\)|(\*\*|__|~~|\*|_)(?=\S)(.{1,512}?)\1/g
  let start = 0
  for (const match of text.matchAll(tokens)) {
    if (--budget.remaining < 0) return
    const [token, delimiter, body] = match
    parent.append(text.slice(start, match.index))
    if (token.startsWith('`')) element(parent, 'code', '', token)
    else if (token.startsWith('[')) element(parent, 'span', 'link', token)
    else {
      const tag = delimiter === '~~' ? 's' : delimiter.length === 2 ? 'strong' : 'em'
      element(parent, 'span', 'mark', delimiter)
      element(parent, tag, '', body)
      element(parent, 'span', 'mark', delimiter)
    }
    start = match.index + token.length
  }
  parent.append(text.slice(start))
}

function markdown(source) {
  if (source.length > 32768) return null
  const fragment = document.createDocumentFragment()
  const budget = { remaining: 1000 }
  let fence = ''
  for (const line of source.split('\n')) {
    if (--budget.remaining < 0) return null
    fragment.append(fragment.hasChildNodes() ? '\n' : '')
    const boundary = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fence || boundary) {
      if (!fence) fence = boundary[1]
      else if (boundary && boundary[1].startsWith(fence) && line.trim() === boundary[1]) fence = ''
      element(fragment, 'code', '', line)
      continue
    }
    const heading = line.match(/^(#{1,6})\s/)
    const list = line.match(/^\s*(?:[-+*]|\d+\.)\s+(?:\[([ xX])\]\s+)?/)
    let parent = fragment
    if (heading) parent = element(fragment, 'span', `heading h${heading[1].length}`)
    else if (/^\s*>/.test(line)) parent = element(fragment, 'span', 'quote')
    else if (list) {
      element(fragment, 'span', 'bullet', list[0])
      if (list[1]?.toLowerCase() === 'x') parent = element(fragment, 'span', 'checked')
    }
    inline(parent, line.slice(list ? list[0].length : 0), budget)
    if (budget.remaining < 0) return null
  }
  return fragment
}

function align() {
  formatted.style.width = editor.clientWidth + 'px'
  formatted.scrollTop = editor.scrollTop
  formatted.scrollLeft = editor.scrollLeft
}

let frame
function format() {
  const content = markdown(editor.value)
  formatted.hidden = !content
  formatted.replaceChildren(content || '', '\u200b')
  if (content) align()
}

editor.onscroll = align
new ResizeObserver(align).observe(editor)

function edit(text = '', existing) {
  created = existing ? existing.created : Date.now()
  key = existing?.key || prefix + crypto.getRandomValues(new Uint32Array(4)).join('-');
  $('options').hidden = $('heading').hidden = $('library').hidden = $('home').hidden = true
  $('back').hidden = $('writing').hidden = $('actions').hidden = false
  editor.value = text;
  $('status').textContent = ''
  dirty = !existing && !!text
  save()
  format()
  editor.focus()
  editor.setSelectionRange(0, 0)
}

function home() {
  if (!save()) return
  key = null
  $('back').hidden = $('writing').hidden = $('actions').hidden = true
  $('options').hidden = $('heading').hidden = $('library').hidden = $('home').hidden = false
  $('status').textContent = $('search').value = ''
  render()
}

editor.oninput = () => {
  dirty = true
  save()
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(format)
}
editor.onpaste = event => {
  if (!event.clipboardData) return
  const remaining = editor.maxLength - editor.value.length + editor.selectionEnd - editor.selectionStart
  if (event.clipboardData.getData('text/plain').length > remaining) {
    event.preventDefault()
    $('status').textContent = 'Paste too large. Nothing was pasted.'
  }
}
$('back').onclick = home;
$('create').onclick = () => edit();
$('search').oninput = render;
$('options').onclick = () => $('settings').showModal();
$('export').onclick = () => {
  try {
    exportNotes(allNotes())
    $('status').textContent = ''
  } catch {
    $('status').textContent = 'Could not export notes.'
  }
}
const menu = $('menu')

function bindNote(button, note) {
  let timer
  let held = false
  const stop = () => clearTimeout(timer)
  function showMenu() {
    stop()
    if (!button.isConnected || menu.open) return
    held = true
    menu.dataset.key = note.key
    $('selected').textContent = title(note.text)
    menu.showModal()
  }
  button.setAttribute('aria-haspopup', 'dialog')
  button.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return
    held = false
    const { clientX, clientY } = event
    button.onpointermove = move => {
      if (Math.hypot(move.clientX - clientX, move.clientY - clientY) > 10) stop()
    }
    timer = setTimeout(showMenu, 500)
  }
  button.onpointerup = button.onpointercancel = button.onpointerleave = stop
  button.oncontextmenu = event => {
    event.preventDefault()
    showMenu()
  }
  button.onclick = event => {
    if (!menu.open && (!held || !event.detail)) edit(note.text, note)
  }
}

$('discard').onclick = () => {
  menu.close()
  try {
    localStorage.removeItem(menu.dataset.key)
  } catch {
    $('status').textContent = 'Could not delete this note.'
    return
  }
  $('status').textContent = ''
  render()
}
$('share').hidden = !navigator.share;
$('share').onclick = async () => {
  try { await navigator.share({ text:editor.value }) }
  catch (error) {
    if (error.name !== 'AbortError') $('status').textContent = 'Could not share note'
  }
}
window.onstorage = () => { if (!key) render() }
window.onbeforeunload = event => { if (!save()) event.preventDefault() }

async function start() {
  const id = location.hash.slice(1)
  if (!/^share-[a-f0-9-]{36}$/.test(id)) return home()
  history.replaceState(null, '', location.pathname)
  try {
    const inbox = await caches.open('notes-inbox')
    const response = await inbox.match(id)
    if (!response || !await inbox.delete(id) || Number(response.headers.get('Expires-At')) <= Date.now()) throw new Error()
    const text = await response.text()
    if (!text || text.length > 32768 || key) throw new Error()
    if (response.headers.get('Confirm-Share') !== 'no') {
      const dialog = $('incoming')
      $('summary').textContent = title(text)
      dialog.onclose = () => dialog.returnValue === 'accept' ? edit(text) : home()
      dialog.showModal()
    } else edit(text)
  } catch {
    if (!key) home()
    $('status').textContent = 'Could not receive this share.'
  }
}

start()
if ('serviceWorker' in navigator) {
  const worker = window.trustedTypes?.createPolicy('notes-worker', {
    createScriptURL: () => './sw.js'
  }).createScriptURL('') || './sw.js'
  navigator.serviceWorker.register(worker)
}
