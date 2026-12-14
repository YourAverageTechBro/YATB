import { MessageSquare, Paperclip, X } from 'lucide-react'
import { useImperativeHandle, useRef, useState, type ClipboardEvent, type KeyboardEvent, type Ref } from 'react'
import { Button } from '@yatb/ui/button'
import { Input } from '@yatb/ui/input'
import { Card } from '@yatb/ui/card'
import { Textarea } from '@yatb/ui/textarea'
import { ATTACHMENT_ACCEPT, MAX_BODY_LENGTH, formatBytes, formatTimestamp, type ReviewAnchor } from '../../shared/domain.ts'
import { api } from '../api.ts'

export type ComposerHandle = Readonly<{ focus: () => void; markIn: () => void; markOut: () => void }>
type Props = Readonly<{ ref: Ref<ComposerHandle>; draftId: string; playheadMs: number; onFocusComposer: () => void; onPosted: () => Promise<void> }>
type Marks = Readonly<{ inMs: number | null; outMs: number | null }>

export function anchorFor(marks: Marks, nowMs: number): ReviewAnchor | undefined {
  const { inMs, outMs } = marks
  if (inMs !== null && outMs !== null) return outMs > inMs ? { kind: 'range', startMs: inMs, endMs: outMs } : undefined
  return { kind: 'point', atMs: inMs ?? nowMs }
}

export function Composer({ ref, draftId, playheadMs, onFocusComposer, onPosted }: Props) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [body, setBody] = useState('')
  const [files, setFiles] = useState<readonly File[]>([])
  const [frozenMs, setFrozenMs] = useState<number | null>(null)
  const [marks, setMarks] = useState<Marks>({ inMs: null, outMs: null })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const nowMs = frozenMs ?? playheadMs
  const anchor = anchorFor(marks, nowMs)
  const canSubmit = anchor !== undefined && body.trim().length > 0 && !saving

  useImperativeHandle(ref, () => ({
    focus: () => textarea.current?.focus(),
    markIn: () => setMarks((m) => ({ ...m, inMs: nowMs })),
    markOut: () => setMarks((m) => ({ ...m, outMs: nowMs })),
  }))

  async function submit() {
    if (!anchor || !canSubmit) return
    setSaving(true)
    setError('')
    try {
      const comment = await api.addComment(draftId, { anchor, body })
      setBody('')
      setFrozenMs(null)
      setMarks({ inMs: null, outMs: null })
      // The comment is saved first, so a failed upload loses only that file; it stays listed to retry from a reply or a new comment.
      const failed: File[] = []
      for (const file of files) {
        try { await api.attachFile(comment.id, file) } catch (reason) { failed.push(file); setError(reason instanceof Error ? reason.message : `${file.name} could not be attached.`) }
      }
      setFiles(failed)
      await onPosted()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Comment could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  // Copies the list now: a FileList is live, and the input is cleared before React runs the updater.
  const addFiles = (list: FileList | null) => {
    const added = Array.from(list ?? [])
    if (added.length) setFiles((current) => [...current, ...added])
  }

  // A screenshot pasted into the comment box becomes an attachment.
  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (event.clipboardData.files.length === 0) return
    event.preventDefault()
    addFiles(event.clipboardData.files)
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit() }
  }

  const label = anchor?.kind === 'range' ? `${formatTimestamp(anchor.startMs)}–${formatTimestamp(anchor.endMs)}` : formatTimestamp(anchor?.kind === 'point' ? anchor.atMs : nowMs)

  return <Card className="comment-composer">
    <form onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <div className="comment-anchor-controls">
        <output aria-label="Comment timestamp" className="comment-timestamp">{label}{frozenMs !== null && ' (paused)'}</output>
        <Button type="button" variant="outline" size="sm" onClick={() => setMarks((m) => ({ ...m, inMs: nowMs }))}>Set in{marks.inMs !== null && ` ${formatTimestamp(marks.inMs)}`}</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setMarks((m) => ({ ...m, outMs: nowMs }))}>Set out{marks.outMs !== null && ` ${formatTimestamp(marks.outMs)}`}</Button>
        {(marks.inMs !== null || marks.outMs !== null) && <Button type="button" variant="ghost" size="sm" onClick={() => setMarks({ inMs: null, outMs: null })}>Clear</Button>}
      </div>
      <Textarea ref={textarea} aria-label="Review comment" placeholder="Leave a comment (Cmd/Ctrl+Enter to send)" value={body} maxLength={MAX_BODY_LENGTH}
        onChange={(event) => setBody(event.target.value)} onKeyDown={keyDown} onPaste={paste}
        onFocus={() => { onFocusComposer(); setFrozenMs(playheadMs) }}
        onBlur={() => { if (body.trim() === '') setFrozenMs(null) }} />
      {files.length > 0 && <ul className="comment-files" aria-label="Files to attach">
        {files.map((file, i) => <li key={`${file.name}-${i}`}>
          <Paperclip aria-hidden /><span>{file.name}</span><span className="review-muted">{formatBytes(file.size)}</span>
          <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${file.name}`} onClick={() => setFiles((current) => current.filter((_, j) => j !== i))}><X /></Button>
        </li>)}
      </ul>}
      {anchor === undefined && <p role="alert" className="review-error">Out must be after in.</p>}
      {error && <p role="alert" className="review-error">{error}</p>}
      <div className="comment-composer-actions">
        <Input ref={picker} type="file" hidden multiple accept={ATTACHMENT_ACCEPT} onChange={(event) => { addFiles(event.target.files); event.target.value = '' }} />
        <Button type="button" variant="outline" onClick={() => picker.current?.click()}><Paperclip /> Attach</Button>
        <Button type="submit" disabled={!canSubmit}><MessageSquare /> {saving ? (files.length ? 'Uploading…' : 'Saving…') : 'Add comment'}</Button>
      </div>
    </form>
  </Card>
}
