import { Plus } from 'lucide-react'
import { useState } from 'react'
import { Badge } from '@yatb/ui/badge'
import { Button } from '@yatb/ui/button'
import { api } from '../api.ts'
import { editHref } from '../route.ts'
import { usePolled } from '../use-polled.ts'

export function ProjectList() {
  const { data: projects, error } = usePolled(api.projects, 'projects')
  return <main className="review-home">
    <div className="review-home-head">
      <h1>Reviews</h1>
      <NewProject />
    </div>
    {error && <p role="alert" className="review-error">{error}</p>}
    {projects?.length === 0 && <p className="review-muted">No projects yet. Start one from a video, or ask Claude to post a draft.</p>}
    <ul className="review-projects">
      {projects?.map((project) => <li key={project.slug}>
        <a className="review-project-card" href={`#/p/${project.slug}`}>
          <strong>{project.title}</strong>
          <span className="review-muted">{project.slug}</span>
          <span>{project.latestVersion === null ? 'No drafts' : `v${project.latestVersion}`}</span>
          <Badge variant={project.openCount > 0 ? 'default' : 'secondary'}>{project.openCount} open</Badge>
        </a>
      </li>)}
    </ul>
  </main>
}

// Finder's picker chooses one raw recording; the project opens in the editor, where its transcript appears once whisper finishes.
function NewProject() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function start() {
    setBusy(true)
    setError('')
    try {
      const { file } = await api.pickVideo()
      if (!file) return
      const { slug } = await api.createProject(file, '')
      location.hash = editHref(slug)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start that project.')
    } finally {
      setBusy(false)
    }
  }

  return <div className="review-new-project">
    <Button size="sm" onClick={() => void start()} disabled={busy}><Plus /> {busy ? 'Choose a video in Finder…' : 'New project from a video'}</Button>
    {error && <p role="alert" className="review-error">{error}</p>}
  </div>
}
