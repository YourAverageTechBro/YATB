import { FileVideo, Image, Plus, Type } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@yatb/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@yatb/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@yatb/ui/dropdown-menu'
import { Input } from '@yatb/ui/input'
import { Label } from '@yatb/ui/label'
import type { SourceInfo } from '../api.ts'

type Props = Readonly<{
  sources: readonly SourceInfo[]
  onScript: (source: SourceInfo) => void
  onOverlay: (source: SourceInfo) => void
  onText: () => void
  onImport: (file: string, label: string) => Promise<void>
}>

// A recording joins the script (its words become editable text) or sits on top as an overlay; text and images are overlays only.
export function AddMenu({ sources, onScript, onOverlay, onText, onImport }: Props) {
  const [importing, setImporting] = useState(false)
  const [file, setFile] = useState('')
  const [label, setLabel] = useState('')
  const [error, setError] = useState('')
  const videos = sources.filter((s) => s.kind === 'video')

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    try {
      await onImport(file.trim(), label.trim())
      setImporting(false)
      setFile('')
      setLabel('')
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not add that file.')
    }
  }

  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm"><Plus /> Add</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="ed-add-menu">
        <DropdownMenuLabel>Add to the script</DropdownMenuLabel>
        {videos.map((s) => <DropdownMenuItem key={`script-${s.id}`} onSelect={() => onScript(s)}><FileVideo /> {s.label}</DropdownMenuItem>)}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Overlay at the playhead</DropdownMenuLabel>
        <DropdownMenuItem onSelect={onText}><Type /> Text</DropdownMenuItem>
        {sources.map((s) => <DropdownMenuItem key={`overlay-${s.id}`} onSelect={() => onOverlay(s)}>{s.kind === 'image' ? <Image /> : <FileVideo />} {s.label}</DropdownMenuItem>)}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setImporting(true)}><Plus /> Import media from a file path…</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={importing} onOpenChange={setImporting}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="ed-import">
          <DialogHeader>
            <DialogTitle>Import media</DialogTitle>
            <DialogDescription>A recording, b-roll clip, or image on this Mac. The file is read in place and never changed.</DialogDescription>
          </DialogHeader>
          <Label htmlFor="ed-import-file">Absolute path</Label>
          <Input id="ed-import-file" value={file} onChange={(event) => setFile(event.target.value)} placeholder="/Users/you/Desktop/take-2.mp4" autoFocus />
          <Label htmlFor="ed-import-label">Name (optional)</Label>
          <Input id="ed-import-label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="CTA" />
          {error && <p role="alert" className="review-error">{error}</p>}
          <DialogFooter><Button type="submit" disabled={!file.trim().startsWith('/')}>Import</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>
}
