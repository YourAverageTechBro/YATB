import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../server/cli.ts'
import { withDefaults } from '../shared/edit.ts'
import { PROBE_CACHE, cacheKey, createMedia } from '../server/media.ts'
import { openStore, type Store } from '../server/store.ts'

// Cloudflare's build image has no ffmpeg; GitHub CI installs it, so the test still runs there.
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()

let dir: string
let store: Store
const cli = (...argv: string[]) => runCli(argv, { store, media: createMedia(dir), baseUrl: 'http://127.0.0.1:3002', cwd: dir })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-flow-'))
  writeFileSync(join(dir, 'cut.mp4'), 'video')
  store = openStore(join(dir, 'review.db'))
})
afterEach(() => store.close())

describe('review loop', () => {
  it('posts drafts, takes a comment, and lets Claude reply through the CLI path', () => {
    expect(cli('post', 'demo', 'cut.mp4', '--note', 'first cut')).toContain('/#/p/demo?v=1')
    expect(cli('post', 'demo', 'cut.mp4', '--note', 'tighter intro')).toContain('/#/p/demo?v=2')

    const v2 = store.getProject('demo').drafts[1]!
    const root = store.addComment({ draftId: v2.id, anchor: { kind: 'range', startMs: 83_400, endMs: 90_000 }, body: 'Cut this pause', author: 'thomas' })

    const before = cli('feedback', 'demo')
    expect(before).toContain(`[${root.id.slice(0, 8)}] v2 1:23.4–1:30.0 open`)
    expect(before).toContain('Cut this pause')
    expect(before).toContain(join(dir, 'cut.mp4'))

    cli('reply', root.id.slice(0, 8), 'Trimmed 1.2s')
    expect(store.findComment(root.id).status).toBe('addressed')
    expect(cli('feedback', 'demo')).toBe('No open feedback for demo.')
    const all = cli('feedback', 'demo', '--all')
    expect(all).toContain('addressed')
    expect(all).toContain('claude')
    expect(all).toContain('Trimmed 1.2s')

    const json = JSON.parse(cli('feedback', 'demo', '--all', '--json'))
    expect(json.drafts[0].threads[0]).toMatchObject({ id: root.id, startMs: 83_400, endMs: 90_000, status: 'addressed' })
  })

  it('assigns increasing versions and counts open comments in the list', () => {
    cli('post', 'demo', 'cut.mp4')
    const { draft } = store.postDraft({ slug: 'demo', file: 'cut.mp4', cwd: dir })
    expect(draft.version).toBe(2)
    store.addComment({ draftId: draft.id, anchor: { kind: 'point', atMs: 0 }, body: 'x', author: 'thomas' })
    expect(cli('list')).toContain('demo  v2  1 open')
  })

  it('rejects bad input with a readable error', () => {
    expect(() => cli('post', 'demo', 'missing.mp4')).toThrow(/not a file/)
    expect(() => cli('post', 'Not Kebab', 'cut.mp4')).toThrow(/kebab-case/)
    expect(() => cli('reply', 'deadbeef', 'hi')).toThrow(/no comment matches/)
    expect(() => cli('nope')).toThrow(/unknown command/)
  })

  it('rejects an illegal status change and requires an unambiguous prefix', () => {
    cli('post', 'demo', 'cut.mp4')
    const draft = store.getProject('demo').drafts[0]!
    const a = store.addComment({ draftId: draft.id, anchor: { kind: 'point', atMs: 1 }, body: 'a', author: 'thomas' })
    store.setStatus(a.id, 'resolved')
    expect(() => cli('reply', a.id.slice(0, 8), 'done')).toThrow(/cannot change status from resolved to addressed/)
    expect(store.findComment(a.id).status).toBe('resolved')
    expect(() => store.findComment('-')).toThrow()
  })

  it.skipIf(!hasFfmpeg)('edl reports the latest saved edit across recordings, and which draft each edit became', () => {
    for (const name of ['cut.mp4', 'cta.mp4']) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64', join(dir, name)])
    expect(cli('source', 'demo', 'cut.mp4', '--label', 'Main take')).toContain('/#/p/demo/edit')
    cli('source', 'demo', 'cta.mp4')
    const [main, cta] = store.getProject('demo').sources
    expect([main!.label, cta!.label, cta!.kind]).toEqual(['Main take', 'cta', 'video'])
    expect(store.addSource({ slug: 'demo', file: 'cut.mp4', cwd: dir }).id).toBe(main!.id)

    const saved = store.saveEdit('demo', withDefaults({ sections: [{ sourceId: main!.id, clips: [{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 5000 }] }, { sourceId: cta!.id, clips: [{ startMs: 0, endMs: 500 }] }], overlays: [] }))
    store.postDraft({ slug: 'demo', file: 'cut.mp4', cwd: dir, editRevision: saved.revision })
    const edl = JSON.parse(cli('edl', 'demo'))
    expect(edl).toMatchObject({ revision: 1, renderedAs: [1], editedDurationMs: 4500 })
    expect(edl.sections.map((s: { label: string; editedStartMs: number }) => [s.label, s.editedStartMs])).toEqual([['Main take', 0], ['cta', 4000]])
    expect(edl.sections[0].clips).toEqual([{ sourceStartMs: 0, sourceEndMs: 1000, editedStartMs: 0 }, { sourceStartMs: 2000, sourceEndMs: 5000, editedStartMs: 1000 }])
    expect(JSON.parse(cli('edl', 'demo', '--version', '1'))).toMatchObject({ revision: 1 })
    cli('post', 'demo', 'cut.mp4')
    expect(() => cli('edl', 'demo', '--version', '2')).toThrow(/not made in the editor/)
    expect(() => cli('edl', 'demo', '--version', '9')).toThrow(/no v9/)
  })

  it('lets Claude read the script and cut words as new edit revisions, refusing a stale save', () => {
    const file = join(dir, 'take.mp4')
    writeFileSync(file, 'video')
    store.addSource({ slug: 'demo', file, label: 'Main take' })
    const cache = join(dir, 'cache', cacheKey(file))
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, PROBE_CACHE), JSON.stringify({ durationMs: 5000, fpsNum: 30, fpsDen: 1, hasAudio: true, width: 64, height: 64 }))
    const words = ['so', 'um', 'today', 'we', 'build.'].map((text, i) => ({ text, startMs: i * 1000, endMs: i * 1000 + 800 }))
    writeFileSync(join(cache, 'words.json'), JSON.stringify(words))

    expect(cli('script', 'demo')).toBe('## section 0: Main take\n0:so 1:um 2:today 3:we 4:build.')
    expect(cli('cut', 'demo', '1')).toMatch(/Cut 1-1 "um"\nSaved r1, 4.0s/)
    expect(cli('script', 'demo')).toContain('0:so [1:um] 2:today')
    expect(store.getEdit('demo')!.edit.sections[0]!.clips).toEqual([{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 5000 }])
    expect(cli('cut', 'demo', '1', '--restore')).toContain('Saved r2, 5.0s')
    expect(() => cli('cut', 'demo', '3-9')).toThrow(/not a word range/)

    const { revision, edit } = JSON.parse(cli('edit', 'demo'))
    writeFileSync(join(dir, 'edit.json'), JSON.stringify({ revision, edit: { ...edit, sections: [{ ...edit.sections[0], clips: [{ startMs: 2000, endMs: 5000 }] }] } }))
    expect(cli('save-edit', 'demo', 'edit.json')).toContain('Saved r3, 3.0s')
    expect(() => cli('save-edit', 'demo', 'edit.json')).toThrow(/based on r2 but demo is at r3/)
  })

  it('refuses a source ffprobe cannot read, so a bad import never breaks the project', () => {
    writeFileSync(join(dir, 'notes.txt'), 'not media')
    expect(() => cli('source', 'demo', 'notes.txt')).toThrow(/not a video or image/)
    expect(() => store.getProject('demo')).toThrow(/not found/)
  })

  it('turns edits saved per draft before sources existed into project edits, once, skipping files that are gone', () => {
    writeFileSync(join(dir, 'gone.mp4'), 'video')
    cli('post', 'old', 'cut.mp4')
    cli('post', 'old', 'gone.mp4')
    const [v1, v2] = store.getProject('old').drafts
    store.close()
    // What the editor before sources wrote: one edl_revision row per saved edit of a draft.
    const legacy = (draftId: string, revision: number, endMs: number) => {
      const raw = new DatabaseSync(join(dir, 'review.db'))
      raw.prepare('insert into edl_revision (draft_id, revision, clips, created_at) values (?, ?, ?, ?)').run(draftId, revision, JSON.stringify([{ startMs: 0, endMs }]), revision)
      raw.close()
    }
    legacy(v1!.id, 1, 900)
    legacy(v2!.id, 1, 500)
    unlinkSync(join(dir, 'gone.mp4'))
    store = openStore(join(dir, 'review.db'))
    const [source] = store.getProject('old').sources
    expect(store.getProject('old').sources).toHaveLength(1)
    expect(source!.filePath).toBe(join(dir, 'cut.mp4'))
    expect(store.getEdit('old')!.edit).toEqual(withDefaults({ sections: [{ sourceId: source!.id, clips: [{ startMs: 0, endMs: 900 }] }], overlays: [] }))
    store.close()

    // An older server still on the per-draft editor keeps saving; the next open picks that edit up without duplicating the first.
    legacy(v1!.id, 2, 700)
    store = openStore(join(dir, 'review.db'))
    expect(store.getEdit('old')!.revision).toBe(2)
    expect(store.getEdit('old')!.edit.sections[0]!.clips).toEqual([{ startMs: 0, endMs: 700 }])
    store.close()
    store = openStore(join(dir, 'review.db'))
    expect(store.getEdit('old')!.revision).toBe(2)
  })

  it('deleting a root removes its replies', () => {
    cli('post', 'demo', 'cut.mp4')
    const draft = store.getProject('demo').drafts[0]!
    const root = store.addComment({ draftId: draft.id, anchor: { kind: 'point', atMs: 1 }, body: 'a', author: 'thomas' })
    cli('reply', root.id.slice(0, 8), 'ok')
    store.deleteComment(root.id)
    expect(store.getProject('demo').comments).toEqual([])
  })
})
