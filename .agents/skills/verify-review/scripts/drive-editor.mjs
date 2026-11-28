#!/usr/bin/env node
// Drives the review app's editor in real Google Chrome against a running dev server and a throwaway DB.
// Usage: see .agents/skills/verify-review/SKILL.md "Drive".
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const PW_DIR = process.env.PLAYWRIGHT_DIR ?? join(homedir(), '.cache', 'yatb-verify-review')
const BASE = process.env.REVIEW_URL ?? 'http://127.0.0.1:3012'
const DB = process.env.YATB_REVIEW_DB
const FIXTURE = process.env.REVIEW_FIXTURE
const EXPORT_DIR = process.env.YATB_REVIEW_EXPORT_DIR
const OUT = resolve(process.env.REVIEW_EVIDENCE ?? '.pr-artifacts/verify-review')
const SLUG = process.env.REVIEW_SLUG ?? `verify-editor-${Date.now().toString(36)}`
const REPO = resolve(new URL('../../../..', import.meta.url).pathname)

function fail(message) { throw new Error(`FAIL ${message}`) }
function assert(ok, message) { if (!ok) fail(message); console.log(`ok   ${message}`) }
const usage = (message) => { console.error(message); process.exit(2) }
if (!DB || DB.endsWith(join('.yatb-review', 'review.db'))) usage('set YATB_REVIEW_DB to a throwaway database, never the real one')
if (!FIXTURE) usage('set REVIEW_FIXTURE to an absolute path of a talking-head video with speech')
if (!EXPORT_DIR) usage('set YATB_REVIEW_EXPORT_DIR (the same value the dev server was started with)')

const { chromium } = createRequire(join(PW_DIR, 'package.json'))('playwright-core')
mkdirSync(OUT, { recursive: true })
const env = { ...process.env, YATB_REVIEW_DB: DB, YATB_REVIEW_URL: BASE }
const cli = (...args) => execFileSync('npm', ['run', '-s', 'review', '--', ...args], { cwd: REPO, env, encoding: 'utf8' })
const api = (path, init) => fetch(BASE + path, init).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
const probe = (file, stream) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim())

cli('post', SLUG, FIXTURE, '--title', 'Editor verification', '--note', 'fixture')
const project = (await api(`/api/projects/${SLUG}`)).body
const draft = project.drafts[0]
const edl = async () => (await api(`/api/drafts/${draft.id}/editor`)).body.edl

const browser = await chromium.launch({ channel: 'chrome', headless: process.env.HEADED !== '1' })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: OUT, size: { width: 1440, height: 900 } } })
const page = await context.newPage()
const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`) })
const token = (i) => page.locator(`.ed-transcript [data-i="${i}"]`)
const isCut = async (i) => (await token(i).getAttribute('data-cut')) !== null
const status = () => page.getByRole('status').first().textContent()
const savedRevision = async (n) => page.getByText(`Saved r${n}`).waitFor({ timeout: 10_000 })
async function dragWords(from, to) {
  const a = await token(from).boundingBox()
  const b = await token(to).boundingBox()
  await page.mouse.move(a.x + 3, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
  await page.mouse.up()
}

try {
  // Review page still works and links into the editor.
  await page.goto(`${BASE}/#/p/${SLUG}?v=1`)
  await page.getByRole('link', { name: 'Edit v1' }).click()
  await page.waitForSelector('.ed-transcript [data-i]', { timeout: 300_000 })
  const playable = await page.evaluate(() => new Promise((done) => {
    const v = document.querySelector('.ed-video video')
    if (v.readyState >= 2) return done(true)
    v.addEventListener('loadeddata', () => done(true), { once: true })
    v.addEventListener('error', () => done(false), { once: true })
    setTimeout(() => done(v.readyState >= 2), 15_000)
  }))
  assert(playable, 'Chrome decodes the fixture in the preview')
  await page.waitForFunction(() => document.querySelector('.ed-timeline-bar')?.textContent.includes('1 clip'))
  await shot('01-loaded')
  assert((await status()) === 'No edits yet', 'fresh draft has no saved edit')

  const words = await page.$$eval('.ed-transcript [data-i]', (els) => els.map((e) => ({ i: Number(e.dataset.i), gap: e.dataset.gap !== undefined, text: e.textContent })))
  assert(words.filter((w) => !w.gap).length >= 30, `whisper produced ${words.length} tokens`)
  const spoken = words.filter((w) => !w.gap).map((w) => w.i)
  const [a0, a1] = [spoken[10], spoken[14]]
  const single = spoken[25]

  // Transcript cut by drag + Backspace.
  await dragWords(a0, a1)
  assert((await page.locator('.ed-selection-bar').textContent()).includes(`${a1 - a0 + 1} selected`), 'drag selects a run of words')
  assert(await page.getByRole('button', { name: /Restore/ }).isDisabled(), 'Restore is disabled when nothing selected is cut')
  await shot('02-selected')
  await page.keyboard.press('Backspace')
  await savedRevision(1)
  assert(await isCut(a0) && await isCut(a1), 'Backspace strikes the selected words through')
  assert((await edl()).clips.length === 2, 'the cut split the clip in the saved EDL')

  // Single word by double-click + Delete, then undo/redo.
  await token(single).dblclick()
  await page.keyboard.press('Delete')
  await savedRevision(2)
  assert(await isCut(single), 'double-click + Delete cuts one word')
  await page.keyboard.press('Meta+z')
  await savedRevision(3)
  assert(!(await isCut(single)), 'undo restores the word and saves a new revision')
  await page.keyboard.press('Meta+Shift+z')
  await savedRevision(4)
  assert(await isCut(single), 'redo cuts it again')

  // Restore part of the first cut with R.
  await dragWords(a0 + 1, a0 + 2)
  await page.keyboard.press('r')
  await savedRevision(5)
  assert(!(await isCut(a0 + 1)) && await isCut(a0), 'R restores only the selected cut words')
  await shot('03-cuts-and-restore')

  // Timeline: shrink the first clip's end, then extend it back out past where it was.
  await page.getByRole('button', { name: 'Zoom in' }).click()
  await page.getByRole('button', { name: 'Zoom in' }).click()
  // Zoom re-anchors the scroll on the next frame; measure handles only after it settles.
  await page.waitForTimeout(400)
  const before = (await edl()).clips
  const handle = page.getByRole('slider', { name: 'End of clip 1' })
  await handle.scrollIntoViewIfNeeded()
  const h = await handle.boundingBox()
  // Drag distances scale with the clip so a short first clip is trimmed, not deleted.
  const width = (await page.locator('.ed-clip').first().boundingBox()).width
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x - width * 0.4, h.y + h.height / 2, { steps: 10 })
  await page.mouse.up()
  await savedRevision(6)
  const shrunk = (await edl()).clips
  assert(shrunk[0].endMs < before[0].endMs, `dragging the end handle left shrinks clip 1 (${before[0].endMs} -> ${shrunk[0].endMs} ms)`)
  const shrunkWords = await page.$$eval('.ed-transcript [data-i][data-cut]', (els) => els.length)
  await handle.scrollIntoViewIfNeeded()
  const h2 = await handle.boundingBox()
  await page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2)
  await page.mouse.down()
  await page.mouse.move(h2.x + width * 0.8, h2.y + h2.height / 2, { steps: 10 })
  await page.mouse.up()
  await savedRevision(7)
  const extended = (await edl()).clips
  assert(extended[0].endMs > before[0].endMs, `dragging it right extends into cut media (${extended[0].endMs} ms)`)
  assert(await page.$$eval('.ed-transcript [data-i][data-cut]', (els) => els.length) < shrunkWords, 'extending brings the revealed words back into the transcript')
  await shot('04-timeline-trim')

  // Blade (X) splits the last clip three times; Select (A) + click + Backspace deletes one piece.
  await page.getByRole('button', { name: 'Fit timeline' }).click()
  await page.waitForTimeout(400)
  const beforeBlade = (await edl()).clips
  await page.keyboard.press('x')
  assert(await page.getByRole('button', { name: /Blade/ }).getAttribute('aria-pressed') === 'true', 'X switches the timeline to the blade tool')
  const last = page.locator('.ed-clip').last()
  const box = await last.boundingBox()
  for (const f of [0.25, 0.5, 0.75]) {
    const before = (await edl()).revision
    await page.mouse.click(box.x + box.width * f, box.y + box.height / 2)
    await page.getByText(`Saved r${before + 1}`).waitFor({ timeout: 10_000 })
  }
  const bladed = (await edl()).clips
  const tail = bladed.slice(-4)
  assert(bladed.length === beforeBlade.length + 3 && tail.every((c, i) => i === 0 || c.startMs === tail[i - 1].endMs), 'three blade clicks leave four touching clips')
  assert(bladed.reduce((t, c) => t + c.endMs - c.startMs, 0) === beforeBlade.reduce((t, c) => t + c.endMs - c.startMs, 0), 'splitting keeps the edit the same length')
  await shot('04b-blade-splits')
  await page.keyboard.press('a')
  assert(await page.getByRole('button', { name: /Select/ }).getAttribute('aria-pressed') === 'true', 'A switches back to the select tool')
  const piece = page.locator('.ed-clip').nth(bladed.length - 3)
  const pb = await piece.boundingBox()
  await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2)
  assert(await piece.getAttribute('data-selected') !== null, 'clicking a clip in select mode selects it')
  const cutBefore = await page.$$eval('.ed-transcript [data-i][data-cut]', (els) => els.length)
  const revBefore = (await edl()).revision
  await page.keyboard.press('Backspace')
  await page.getByText(`Saved r${revBefore + 1}`).waitFor({ timeout: 10_000 })
  const removed = (await edl()).clips
  assert(removed.length === bladed.length - 1 && !removed.some((c) => c.startMs === tail[1].startMs), 'Backspace deletes exactly the selected clip')
  assert(await page.$$eval('.ed-transcript [data-i][data-cut]', (els) => els.length) > cutBefore, "the deleted clip's words strike through in the transcript")
  await shot('04c-clip-deleted')

  // Playing across a blade split is seamless: no seek, time keeps advancing.
  const seam = tail[3].startMs
  await page.evaluate((ms) => { const v = document.querySelector('.ed-video video'); v.muted = true; v.currentTime = (ms - 1200) / 1000 }, seam)
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Play' }).click()
  const seamSamples = await page.evaluate(async () => {
    const v = document.querySelector('.ed-video video')
    const out = []
    const t0 = performance.now()
    while (performance.now() - t0 < 2500) { out.push(v.currentTime * 1000); await new Promise((r) => setTimeout(r, 40)) }
    v.pause()
    return out
  })
  const steps = seamSamples.slice(1).map((t, i) => t - seamSamples[i])
  assert(seamSamples[0] < seam && seamSamples.at(-1) > seam && steps.every((d) => d >= 0 && d < 250), `playback runs straight through the split at ${seam} ms`)

  // Live preview skips cuts.
  const clips = (await edl()).clips
  const gapStart = clips[0].endMs
  await page.evaluate((ms) => { const v = document.querySelector('.ed-video video'); v.muted = true; v.currentTime = Math.max(0, ms - 1500) / 1000 }, gapStart)
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Play' }).click()
  const samples = await page.evaluate(async () => {
    const v = document.querySelector('.ed-video video')
    const out = []
    const t0 = performance.now()
    while (performance.now() - t0 < 3500) { out.push(v.currentTime * 1000); await new Promise((r) => setTimeout(r, 40)) }
    v.pause()
    return out
  })
  const inCut = samples.filter((s) => !clips.some((c) => s >= c.startMs - 60 && s < c.endMs + 60))
  assert(samples.at(-1) > clips[1].startMs, `playback crossed the cut at ${gapStart} ms`)
  assert(inCut.length === 0, `no playback sample landed inside a cut (${samples.length} samples)`)

  // Edge: the API refuses an edit that keeps nothing.
  const empty = await api(`/api/drafts/${draft.id}/edl`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clips: [] }) })
  assert(empty.status === 400 && /at least one clip/.test(empty.body.error), 'an empty edit is rejected with a readable error')

  // Comment from the review page shows as a timeline marker.
  const markerMs = Math.round((clips[1].startMs + 500))
  await page.goto(`${BASE}/#/p/${SLUG}?v=1`)
  await page.waitForSelector('video')
  await page.evaluate((ms) => { document.querySelector('video').currentTime = ms / 1000 }, markerMs)
  await page.waitForTimeout(500)
  await page.getByRole('textbox', { name: 'Review comment' }).fill('Verification marker comment')
  await page.getByRole('button', { name: 'Add comment' }).click()
  await page.getByText('Verification marker comment').first().waitFor()
  await page.getByRole('link', { name: 'Edit v1' }).click()
  await page.waitForSelector('.ed-transcript [data-i]')
  const marker = page.getByRole('button', { name: /Comment at .*Verification marker comment/ })
  await marker.waitFor()
  await page.waitForTimeout(300)
  assert(true, 'the review comment appears as a timeline marker in the editor')
  await shot('05-comment-marker')

  // Export renders the saved revision and posts it as v2.
  const revision = (await edl()).revision
  const editedMs = (await edl()).clips.reduce((s, c) => s + c.endMs - c.startMs, 0)
  await page.getByRole('button', { name: 'Export as v2' }).click()
  await page.getByText(/Rendering/).waitFor()
  await shot('06-exporting')
  await page.getByRole('button', { name: 'Open v2' }).waitFor({ timeout: 600_000 })
  const exported = (await api(`/api/projects/${SLUG}`)).body.drafts[1]
  assert(exported?.version === 2 && exported.filePath.startsWith(resolve(EXPORT_DIR)), `export posted v2 at ${exported?.filePath}`)
  const vDur = probe(exported.filePath, 'v:0') * 1000
  const aDur = probe(exported.filePath, 'a:0') * 1000
  assert(Math.abs(vDur - editedMs) <= 70, `video duration ${vDur.toFixed(0)} ms matches the ${editedMs} ms edit within two frames`)
  assert(Math.abs(aDur - vDur) <= 50, `audio ${aDur.toFixed(0)} ms stays in sync with video`)
  await page.getByRole('button', { name: 'Open v2' }).click()
  await page.waitForURL(/#\/p\/[^/]+\?v=2$/)
  await page.getByText(`Edited from v1 (edit r${revision})`).waitFor()
  assert(true, 'Open v2 lands on the review page for the exported draft with its edit note')
  const decoded = await page.evaluate(() => new Promise((done) => {
    const v = document.querySelector('video')
    v.addEventListener('seeked', () => done(v.readyState >= 2 && v.videoWidth > 0), { once: true })
    v.currentTime = 2
    setTimeout(() => done(false), 15_000)
  }))
  assert(decoded, 'Chrome decodes and shows a frame of the exported v2')
  await page.waitForTimeout(300)
  await shot('07-exported-v2-review')

  // Agents read the same edit back through the CLI.
  const json = JSON.parse(cli('edl', SLUG, '--version', '1'))
  assert(json.revision === revision && json.clips.length === clips.length && json.keptText?.length > 0, `review -- edl returns revision ${json.revision} with ${json.clips.length} clips and kept text`)
  writeFileSync(join(OUT, 'edl.json'), JSON.stringify(json, null, 2))
  console.log(`PASS ${SLUG}: evidence in ${OUT}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  await shot('failure').catch(() => {})
  process.exitCode = 1
} finally {
  const video = page.video()
  await context.close()
  await browser.close()
  const webm = await video?.path()
  if (webm) {
    const mp4 = join(OUT, 'editor-drive.mp4')
    renameSync(webm, join(OUT, 'editor-drive.webm'))
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', join(OUT, 'editor-drive.webm'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4])
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', mp4, '-vf', 'fps=8,scale=800:-1', join(OUT, 'editor-drive.gif')])
  }
  for (const f of readdirSync(OUT)) console.log(`evidence ${join(OUT, f)} ${statSync(join(OUT, f)).size}`)
}
