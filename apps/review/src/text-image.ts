// Text overlays and captions render to a PNG once, at output resolution. The preview shows that image and the export burns the
// same one in, so what Thomas sees is exactly what renders. Font size follows the box width, so resizing the box scales the text.
export type TextImage = Readonly<{ url: string; aspect: number }>

const cache = new Map<string, TextImage>()
const FACE = (px: number) => `700 ${px}px 'Geist Variable', system-ui, sans-serif`

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (line && ctx.measureText(next).width > width * 0.94) { lines.push(line); line = word } else line = next
    }
    lines.push(line)
  }
  return lines
}

// `lines` fixes the image to that many lines tall, shrinking the font to fit, so every caption image has the same size.
export function textImage(text: string, widthPx: number, scale = 0.1, lines?: number): TextImage {
  const width = Math.max(16, Math.round(widthPx))
  const key = `${width}\0${scale}\0${lines}\0${text}`
  const hit = cache.get(key)
  if (hit) return hit
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')!
  let font = width * scale
  ctx.font = FACE(font)
  let wrapped = wrap(ctx, text, width)
  while (lines !== undefined && wrapped.length > lines && font > 8) {
    font *= 0.9
    ctx.font = FACE(font)
    wrapped = wrap(ctx, text, width)
  }
  const lineHeight = width * scale * 1.2
  const rows = lines ?? wrapped.length
  canvas.width = width
  canvas.height = Math.ceil(rows * lineHeight + width * scale * 0.5)
  ctx.font = FACE(font)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = font * 0.16
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)'
  ctx.fillStyle = '#fff'
  const top = (canvas.height - wrapped.length * font * 1.2) / 2
  wrapped.forEach((line, i) => {
    const y = top + font * 1.2 * (i + 0.5)
    ctx.strokeText(line, width / 2, y)
    ctx.fillText(line, width / 2, y)
  })
  const image = { url: canvas.toDataURL('image/png'), aspect: canvas.width / canvas.height }
  cache.set(key, image)
  return image
}

export const CAPTION_SCALE = 0.085
export const CAPTION_LINES = 2

export function captionImage(text: string, widthPx: number): TextImage {
  return textImage(text, widthPx, CAPTION_SCALE, CAPTION_LINES)
}
