// Text overlays render to a PNG once, at output resolution. The preview shows that image and the export burns the same one in,
// so what Thomas sees is exactly what renders. Font size follows the box width, so resizing the box scales the text.
export type TextImage = Readonly<{ url: string; aspect: number }>

const cache = new Map<string, TextImage>()

export function textImage(text: string, widthPx: number): TextImage {
  const width = Math.max(16, Math.round(widthPx))
  const key = `${width}\0${text}`
  const hit = cache.get(key)
  if (hit) return hit
  const font = width * 0.1
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')!
  const face = `700 ${font}px 'Geist Variable', system-ui, sans-serif`
  ctx.font = face
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (line && ctx.measureText(next).width > width * 0.94) { lines.push(line); line = word } else line = next
    }
    lines.push(line)
  }
  const lineHeight = font * 1.2
  canvas.width = width
  canvas.height = Math.ceil(lines.length * lineHeight + font * 0.5)
  ctx.font = face
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = font * 0.16
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)'
  ctx.fillStyle = '#fff'
  lines.forEach((line, i) => {
    const y = font * 0.25 + lineHeight * (i + 0.5)
    ctx.strokeText(line, width / 2, y)
    ctx.fillText(line, width / 2, y)
  })
  const image = { url: canvas.toDataURL('image/png'), aspect: canvas.width / canvas.height }
  cache.set(key, image)
  return image
}
