export function crc32(bytes) {
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return ~crc
}

function notesArchive(notes) {
  if (notes.length >= 65535) throw new RangeError('Too many files')
  const encoder = new TextEncoder()
  const files = []
  const directory = []
  let offset = 0
  let directorySize = 0

  for (const [index, note] of notes.entries()) {
    const slug = Array.from(title(note.text).replace(/[^\p{L}\p{N} _-]+/gu, '_')).slice(0, 50).join('').trim()
    const name = encoder.encode(`${index + 1}-${slug}.md`)
    const created = note.created == null ? 'null' : new Date(note.created).toISOString()
    const updated = new Date(note.updated)
    const data = encoder.encode(`---\ncreated: ${created}\nupdated: ${updated.toISOString()}\n---\n\n${note.text}`)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x800, true)
    local.setUint16(10, updated.getHours() << 11 | updated.getMinutes() << 5 | updated.getSeconds() >> 1, true)
    local.setUint16(12, (updated.getFullYear() - 1980) << 9 | (updated.getMonth() + 1) << 5 | updated.getDate(), true)
    local.setUint32(14, crc32(data), true)
    local.setUint32(18, data.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true)
    files.push(local, name, data)

    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true)
    entry.setUint16(4, 20, true)
    new Uint8Array(entry.buffer, 6, 26).set(new Uint8Array(local.buffer, 4))
    entry.setUint32(42, offset, true)
    directory.push(entry, name)
    directorySize += entry.byteLength + name.length
    offset += local.byteLength + name.length + data.length
  }

  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, notes.length, true)
  end.setUint16(10, notes.length, true)
  end.setUint32(12, directorySize, true)
  end.setUint32(16, offset, true)
  return new Blob([...files, ...directory, end], { type:'application/zip' })
}

function exportNotes(notes) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(notesArchive(notes))
  link.download = `notes-${new Date().toISOString().slice(0, 10)}.zip`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
