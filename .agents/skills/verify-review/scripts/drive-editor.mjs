#!/usr/bin/env node
// Drives the review app's editor in real Google Chrome against a running dev server and a throwaway DB.
// Usage: see .agents/skills/verify-review/SKILL.md "Drive".
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PW_DIR = process.env.PLAYWRIGHT_DIR ?? join(homedir(), '.cache', 'yatb-verify-review')
const BASE = process.env.REVIEW_URL ?? 'http://127.0.0.1:3012'
const DB = process.env.YATB_REVIEW_DB
const FIXTURE = process.env.REVIEW_FIXTURE
const SECOND = process.env.REVIEW_FIXTURE_2 ?? FIXTURE
const EXPORT_DIR = process.env.YATB_REVIEW_EXPORT_DIR
const OUT = resolve(process.env.REVIEW_EVIDENCE ?? '.pr-artifacts/verify-review')
const SLUG = process.env.REVIEW_SLUG ?? `verify-editor-${Date.now().toString(36)}`
const REPO = resolve(new URL('../../../..', import.meta.url).pathname)

function fail(message) { throw new Error(`FAIL ${message}`) }
function assert(ok, message) { if (!ok) fail(message); console.log(`ok   ${message}`) }
const usage = (message) => { console.error(message); process.exit(2) }
if (!DB || DB.endsWith(join('.yatb-review', 'review.db'))) usage('set YATB_REVIEW_DB to a throwaway database, never the real one')
if (!FIXTURE) usage('set REVIEW_FIXTURE to an absolute path of a talking-head video with speech (REVIEW_FIXTURE_2 optionally adds a second recording, like a CTA)')
if (!EXPORT_DIR) usage('set YATB_REVIEW_EXPORT_DIR (the same value the dev server was started with)')

const { chromium } = createRequire(join(PW_DIR, 'package.json'))('playwright-core')
mkdirSync(OUT, { recursive: true })
const env = { ...process.env, YATB_REVIEW_DB: DB, YATB_REVIEW_URL: BASE }
const cli = (...args) => execFileSync('npm', ['run', '-s', 'review', '--', ...args], { cwd: REPO, env, encoding: 'utf8' })
const api = (path, init) => fetch(BASE + path, init).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
const probe = (file, stream) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim())
const kept = (clips) => clips.reduce((t, c) => t + c.endMs - c.startMs, 0)
const total = (edit) => edit.sections.reduce((t, s) => t + kept(s.clips), 0)
const parseTime = (label) => { const [, m, s] = /(\d+):(\d+(?:\.\d)?)/.exec(label); return (Number(m) * 60 + Number(s)) * 1000 }
// Pixels of a box of an exported frame, to prove an overlay was burned in.
function pixels(file, atMs, box) {
  const [x, y, w, h] = [box.x, box.y, box.w, box.h].map(Math.round)
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(atMs / 1000), '-i', file, '-frames:v', '1', '-vf', `crop=${w}:${h}:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  const sum = [0, 0, 0]
  let white = 0
  for (let i = 0; i < raw.length; i += 3) {
    for (let c = 0; c < 3; c++) sum[c] += raw[i + c]
    if (raw[i] > 240 && raw[i + 1] > 240 && raw[i + 2] > 240) white++
  }
  const n = raw.length / 3
  return { mean: sum.map((v) => Math.round(v / n)), white: white / n }
}

// A solid magenta image stands in for a logo, so the export check can look for its exact color.
const scratch = mkdtempSync(join(tmpdir(), 'verify-review-'))
const logo = join(scratch, 'logo.png')
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xFF00FF:s=400x200', '-frames:v', '1', logo])
const added = [cli('source', SLUG, FIXTURE, '--label', 'Main take', '--title', 'Editor verification'), cli('source', SLUG, SECOND, '--label', 'CTA')]
const project = (await api(`/api/projects/${SLUG}`)).body
const [main, cta] = project.sources
// The CLI transcribes each recording before it returns, so the editor never opens on a spinner.
const firstLoad = (await api(`/api/projects/${SLUG}/editor`)).body
assert(added.every((out) => /Transcribed \d+ words\. Ready to edit\./.test(out)) && firstLoad.sources.every((s) => s.words?.status === 'ready' && s.peaks?.status === 'ready'),
  `review -- source transcribes before returning: ${added.map((out) => /Transcribed (\d+)/.exec(out)?.[1]).join(' + ')} words, ready on the editor's first load`)
const state = async () => (await api(`/api/projects/${SLUG}/editor`)).body
const edit = async () => (await state()).base.edit

const browser = await chromium.launch({ channel: 'chrome', headless: process.env.HEADED !== '1' })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: OUT, size: { width: 1440, height: 900 } } })
const page = await context.newPage()
const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`) })
const token = (s, i) => page.locator(`.ed-transcript [data-s="${s}"][data-i="${i}"]`)
const isCut = async (s, i) => (await token(s, i).getAttribute('data-cut')) !== null
const cutCount = () => page.$$eval('.ed-transcript [data-i][data-cut]', (els) => els.length)
const status = () => page.getByRole('status').first().textContent()
const revision = async () => Number(/Saved r(\d+)/.exec(await status())?.[1] ?? 0)
async function saved(action) {
  const before = await revision()
  await action()
  await page.getByText(`Saved r${before + 1}`).waitFor({ timeout: 10_000 })
}
async function dragWords(s, from, to) {
  await token(s, from).scrollIntoViewIfNeeded()
  const a = await token(s, from).boundingBox()
  const b = await token(s, to).boundingBox()
  await page.mouse.move(a.x + 3, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
  await page.mouse.up()
}
async function spokenTokens(s) {
  return page.$$eval(`.ed-transcript [data-s="${s}"][data-i]`, (els) => els.filter((e) => e.dataset.gap === undefined).map((e) => Number(e.dataset.i)))
}
async function addMenu(group, name) {
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  const items = page.getByRole('menuitem', { name, exact: true })
  await (group === 'script' ? items.first() : items.last()).click()
}
// Samples the active preview video: which recording plays and where, while the edit plays.
async function sample(ms) {
  return page.evaluate(async (duration) => {
    const out = []
    const t0 = performance.now()
    while (performance.now() - t0 < duration) {
      const v = document.querySelector('.ed-stage > video[data-active]')
      if (v) out.push({ source: v.getAttribute('src').split('/').at(-1), ms: v.currentTime * 1000 })
      await new Promise((r) => setTimeout(r, 40))
    }
    return out
  }, ms)
}

try {
  // A project with recordings but no drafts opens straight into the editor.
  await page.goto(`${BASE}/#/p/${SLUG}`)
  await page.getByRole('link', { name: 'Open editor' }).click()
  await page.waitForSelector('.ed-transcript [data-s="0"][data-i]', { timeout: 300_000 })
  const playable = await page.evaluate(() => new Promise((done) => {
    const v = document.querySelector('.ed-stage > video[data-active]')
    if (v.readyState >= 2) return done(true)
    v.addEventListener('loadeddata', () => done(true), { once: true })
    v.addEventListener('error', () => done(false), { once: true })
    setTimeout(() => done(v.readyState >= 2), 15_000)
  }))
  assert(playable, 'Chrome decodes the main recording in the preview')
  await page.evaluate(() => document.querySelectorAll('video').forEach((v) => { v.muted = true }))
  assert((await status()) === 'No edits yet', 'a fresh project starts from the whole main recording with no saved edit')
  await shot('01-loaded')

  const spoken = await spokenTokens(0)
  assert(spoken.length >= 30, `whisper produced ${spoken.length} words for the main take`)
  const [a0, a1, single] = [spoken[10], spoken[14], spoken[25]]

  // Transcript cut by drag + Backspace, then a single word, undo/redo, and a partial restore.
  await dragWords(0, a0, a1)
  assert((await page.locator('.ed-selection-bar').textContent()).includes(`${a1 - a0 + 1} selected`), 'drag selects a run of words')
  await saved(() => page.keyboard.press('Backspace'))
  assert(await isCut(0, a0) && await isCut(0, a1), 'Backspace strikes the selected words through, and the whole source transcript stays visible')
  assert((await edit()).sections[0].clips.length === 2, 'the cut split the main take into two source clips')
  await token(0, single).dblclick()
  await saved(() => page.keyboard.press('Delete'))
  await saved(() => page.keyboard.press('Meta+z'))
  assert(!(await isCut(0, single)), 'undo restores the word and saves a new revision')
  await saved(() => page.keyboard.press('Meta+Shift+z'))
  assert(await isCut(0, single), 'redo cuts it again')
  await dragWords(0, a0 + 1, a0 + 2)
  await saved(() => page.keyboard.press('r'))
  assert(!(await isCut(0, a0 + 1)) && await isCut(0, a0), 'R restores only the selected cut words')
  await shot('02-transcript-cuts')

  // A second recording joins the script as its own section with its own transcript.
  await saved(() => addMenu('script', 'CTA'))
  let e = await edit()
  assert(e.sections.length === 2 && e.sections[1].sourceId === cta.id, 'Add → CTA appends the CTA recording as a second script section')
  await page.getByRole('region', { name: 'Script section 2: CTA' }).waitFor()
  await page.waitForTimeout(600)
  assert((await page.locator('.ed-stage > video[data-active]').getAttribute('src')).endsWith(cta.id) && await page.getByRole('region', { name: 'Script section 2: CTA' }).isVisible(), 'adding a recording moves the playhead to it and scrolls its script into view')
  await page.waitForSelector('.ed-transcript [data-s="1"][data-i]')
  assert(await page.locator('.ed-clip[data-section="1"]').count() === 1, 'the timeline shows the CTA as its own clip after the main take')
  const ctaWords = await spokenTokens(1)
  const mainBefore = JSON.stringify(e.sections[0])
  await dragWords(1, ctaWords[2], ctaWords[4])
  await saved(() => page.keyboard.press('Backspace'))
  e = await edit()
  assert(e.sections[1].clips.length === 2 && JSON.stringify(e.sections[0]) === mainBefore, 'cutting CTA words splits only the CTA section')
  await saved(() => page.getByRole('button', { name: 'Move CTA up' }).click())
  assert((await edit()).sections[0].sourceId === cta.id, 'sections reorder from the transcript')
  await saved(() => page.keyboard.press('Meta+z'))
  assert((await edit()).sections[0].sourceId === main.id, 'undo puts the main take first again')
  await shot('03-two-sections')

  // Timeline: shrink the first clip's end, then extend it out past where it was, revealing cut words.
  const before = (await edit()).sections[0].clips
  const handle = page.getByRole('slider', { name: 'End of clip 1' })
  // Zoom until the cut after clip 1 is wide enough that its end handle, not clip 2's start handle, is under the pointer.
  for (let i = 0; i < 8; i++) {
    await page.getByRole('button', { name: 'Zoom in' }).click()
    await page.waitForTimeout(400)
    await handle.scrollIntoViewIfNeeded()
    const hb = await handle.boundingBox()
    if (await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('aria-label'), { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 }) === 'End of clip 1') break
  }
  const h = await handle.boundingBox()
  const width = (await page.locator('.ed-clip').first().boundingBox()).width
  await saved(async () => {
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
    await page.mouse.down()
    await page.mouse.move(h.x - width * 0.4, h.y + h.height / 2, { steps: 10 })
    await page.mouse.up()
  })
  const shrunk = (await edit()).sections[0].clips
  assert(shrunk[0].endMs < before[0].endMs, `dragging the end handle left shrinks clip 1 (${before[0].endMs} -> ${shrunk[0].endMs} ms)`)
  const shrunkCuts = await cutCount()
  await handle.scrollIntoViewIfNeeded()
  const h2 = await handle.boundingBox()
  await saved(async () => {
    await page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2)
    await page.mouse.down()
    await page.mouse.move(h2.x + width * 0.8, h2.y + h2.height / 2, { steps: 10 })
    await page.mouse.up()
  })
  const extended = (await edit()).sections[0].clips
  assert(extended[0].endMs > before[0].endMs, `dragging it right extends into cut source media (${extended[0].endMs} ms)`)
  assert(await cutCount() < shrunkCuts, 'extending brings the revealed words back into the transcript')
  await shot('04-timeline-trim')

  // Blade (X) splits the main take's last clip three times; Select (A) + click + Backspace deletes one piece.
  await page.getByRole('button', { name: 'Fit timeline' }).click()
  await page.waitForTimeout(400)
  const beforeBlade = (await edit()).sections[0].clips
  await page.keyboard.press('x')
  assert(await page.getByRole('button', { name: /Blade/ }).getAttribute('aria-pressed') === 'true', 'X switches the timeline to the blade tool')
  const lastMain = page.locator('.ed-clip[data-section="0"]').last()
  const box = await lastMain.boundingBox()
  for (const f of [0.25, 0.5, 0.75]) await saved(() => page.mouse.click(box.x + box.width * f, box.y + box.height / 2))
  const bladed = (await edit()).sections[0].clips
  const tail = bladed.slice(-4)
  assert(bladed.length === beforeBlade.length + 3 && tail.every((c, i) => i === 0 || c.startMs === tail[i - 1].endMs), 'three blade clicks leave four touching clips')
  assert(kept(bladed) === kept(beforeBlade), 'splitting keeps the edit the same length')
  await page.keyboard.press('a')
  const piece = page.locator(`.ed-clip[data-section="0"][data-clip="${bladed.length - 3}"]`)
  const pb = await piece.boundingBox()
  await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2)
  assert(await piece.getAttribute('data-selected') !== null, 'clicking a clip in select mode selects it')
  const cutBefore = await cutCount()
  await saved(() => page.keyboard.press('Backspace'))
  const removed = (await edit()).sections[0].clips
  assert(removed.length === bladed.length - 1 && !removed.some((c) => c.startMs === tail[1].startMs), 'Backspace deletes exactly the selected clip')
  assert(await cutCount() > cutBefore, "the deleted clip's words strike through in the transcript")
  await shot('05-blade-and-delete')

  // Overlays: a text title edited in place and moved on the frame, and an imported image.
  await saved(() => addMenu('overlay', 'Text'))
  const textBox = page.getByRole('textbox', { name: 'Overlay text' })
  await textBox.fill('Building Glendee, episode 1')
  await saved(() => textBox.blur())
  e = await edit()
  const title = e.overlays.find((o) => o.content.kind === 'text')
  assert(title?.content.text === 'Building Glendee, episode 1', 'Add → Text places a text overlay at the playhead and the inspector edits its words')
  const tb = await page.locator('.ed-overlay[data-selected]').boundingBox()
  await saved(async () => {
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2)
    await page.mouse.down()
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2 - 120, { steps: 8 })
    await page.mouse.up()
  })
  const moved = (await edit()).overlays.find((o) => o.id === title.id)
  assert(moved.box.y < title.box.y - 0.05, `dragging the text on the video moves it up (y ${title.box.y} -> ${moved.box.y})`)
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: /Import media/ }).click()
  await page.getByLabel('Absolute path').fill(logo)
  await page.getByLabel('Name (optional)').fill('Logo')
  await page.getByRole('button', { name: 'Import' }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Logo', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Fit timeline' }).click()
  await page.waitForTimeout(400)
  // Park the playhead two seconds into the three-second title, so the logo overlaps it and both overlay rows show.
  // Zoom in so the spot sits on a clip body, clear of the trim handles at the clip boundary under the title.
  const parkMs = moved.atMs + 2000
  for (let i = 0; i < 6; i++) await page.getByRole('button', { name: 'Zoom in' }).click()
  await page.waitForTimeout(400)
  const inner = await page.locator('.ed-timeline-inner').boundingBox()
  const scroller = await page.locator('.ed-timeline-scroll').boundingBox()
  const pxPerMs = (inner.width - 32) / total(await edit())
  await page.evaluate((left) => { document.querySelector('.ed-timeline-scroll').scrollLeft = left }, 16 + parkMs * pxPerMs - scroller.width / 2)
  await page.waitForTimeout(300)
  const spot = { x: scroller.x + scroller.width / 2, y: inner.y + 130 }
  assert(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('ed-clip'), spot), 'the playhead spot is on a clip body')
  await page.mouse.click(spot.x, spot.y)
  await saved(() => addMenu('overlay', 'Logo'))
  e = await edit()
  const logoOverlay = e.overlays.find((o) => o.content.kind === 'media')
  assert(logoOverlay && e.overlays.length === 2 && Math.abs(logoOverlay.atMs - parkMs) < 500, 'an imported image is added as an overlay at the playhead')
  const bars = await page.$$eval('.ed-overlay-bar', (els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ left: r.left, right: r.right, top: r.top })))
  const overlapping = bars[0].left < bars[1].right && bars[1].left < bars[0].right
  assert(bars.length === 2 && (!overlapping || bars[0].top !== bars[1].top), 'both overlays show on the timeline, on separate rows where they overlap in time')
  await page.waitForTimeout(400)
  await shot('06-overlays')

  // Captions come from the script: the preview shows the line under the playhead, and fixing a word fixes its caption.
  const caption = page.getByRole('img', { name: 'Caption' })
  const fixWord = (await page.$$eval('.ed-transcript [data-s="0"][data-i]:not([data-cut]):not([data-gap])', (els) => els.map((e) => Number(e.dataset.i))))[3]
  const heard = await token(0, fixWord).textContent()
  await token(0, fixWord).click()
  await page.waitForTimeout(300)
  assert((await caption.getAttribute('alt')).split(' ').includes(heard), `the preview caption shows the script line under the playhead ("${await caption.getAttribute('alt')}")`)
  await token(0, fixWord).dblclick()
  await page.keyboard.press('Enter')
  const fix = page.getByRole('textbox', { name: 'Corrected text' })
  assert(await fix.inputValue() === heard, 'Enter on a selected word opens it for editing with its current text')
  await fix.fill('GLENDEE')
  await saved(() => fix.press('Enter'))
  e = await edit()
  assert(e.corrections[main.id]?.[String(fixWord)] === 'GLENDEE' && await token(0, fixWord).textContent() === 'GLENDEE', `editing "${heard}" to GLENDEE saves a correction and the script shows it`)
  await token(0, fixWord).click()
  await page.waitForTimeout(300)
  assert((await caption.getAttribute('alt')).includes('GLENDEE'), `the caption updates from the corrected script ("${await caption.getAttribute('alt')}")`)
  assert(kept(e.sections[0].clips) === kept((await edit()).sections[0].clips), 'correcting text leaves the timing untouched')
  await shot('06b-caption-corrected')

  // Playback runs off the end of the main take straight into the CTA recording, skipping cuts in both.
  e = await edit()
  const mainKept = e.sections[0].clips
  const lastWord = await page.$$eval('.ed-transcript [data-s="0"][data-i]:not([data-cut]):not([data-gap])', (els) => Number(els.at(-1).dataset.i))
  await token(0, lastWord).click()
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Play' }).click()
  const samples = await sample(5000)
  await page.getByRole('button', { name: 'Pause' }).click()
  const inMain = samples.filter((s) => s.source === main.id)
  const inCta = samples.filter((s) => s.source === cta.id)
  assert(inMain.length > 0 && inCta.length > 0, `playback hands off from the main take to the CTA (${inMain.length} + ${inCta.length} samples)`)
  const outside = (list, clips) => list.filter((s) => !clips.some((c) => s.ms >= c.startMs - 60 && s.ms < c.endMs + 60))
  assert(outside(inMain, mainKept).length === 0 && outside(inCta, e.sections[1].clips).length === 0, 'no playback sample landed inside a cut in either recording')
  await shot('07-playing-cta')

  // Edge: the API refuses an edit that keeps nothing, and media from outside the project.
  const post = (body) => api(`/api/projects/${SLUG}/edits`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ edit: body }) })
  const empty = await post({ sections: [], overlays: [] })
  assert(empty.status === 400 && /at least one clip/.test(empty.body.error), 'an empty edit is rejected with a readable error')
  const foreign = await post({ sections: [{ sourceId: 'not-a-source', clips: [{ startMs: 0, endMs: 1000 }] }], overlays: [] })
  assert(foreign.status === 400 && /video source of this project/.test(foreign.body.error), 'a section from outside the project is rejected')

  // Export renders the saved edit from the original recordings and posts it as v1.
  e = await edit()
  const editRevision = await revision()
  const editedMs = total(e)
  await page.getByRole('button', { name: 'Export as v1' }).click()
  await page.getByText(/Rendering/).waitFor()
  await page.getByRole('button', { name: 'Open v1' }).waitFor({ timeout: 900_000 })
  const v1 = (await api(`/api/projects/${SLUG}`)).body.drafts[0]
  assert(v1?.version === 1 && v1.editRevision === editRevision && v1.filePath.startsWith(resolve(EXPORT_DIR)), `export posted v1 from edit r${editRevision} at ${v1?.filePath}`)
  const vDur = probe(v1.filePath, 'v:0') * 1000
  const aDur = probe(v1.filePath, 'a:0') * 1000
  assert(Math.abs(vDur - editedMs) <= 70, `video duration ${vDur.toFixed(0)} ms matches the ${editedMs} ms edit within two frames`)
  assert(Math.abs(aDur - vDur) <= 50, `audio ${aDur.toFixed(0)} ms stays in sync with video`)
  const [W, H] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', v1.filePath], { encoding: 'utf8' }).trim().split(',').map(Number)
  // The logo is 2:1, so its box is half as tall as it is wide; sample its middle.
  const lb = logoOverlay.box
  const logoBox = { x: lb.x * W + lb.w * W * 0.25, y: lb.y * H + lb.w * W * 0.125, w: lb.w * W * 0.5, h: lb.w * W * 0.25 }
  const isMagenta = ([r, g, b]) => r > 200 && b > 200 && g < 60
  const during = pixels(v1.filePath, logoOverlay.atMs + 500, logoBox).mean
  assert(isMagenta(during), `the logo is burned into the export inside its box (mean rgb ${during})`)
  assert(!isMagenta(pixels(v1.filePath, logoOverlay.atMs + logoOverlay.durationMs + 500, logoBox).mean), 'and is gone once its overlay ends')
  const titleBox = { x: moved.box.x * W, y: Math.max(0, moved.box.y * H), w: moved.box.w * W, h: moved.box.w * W * 0.2 }
  const titleOn = pixels(v1.filePath, moved.atMs + 300, titleBox).white
  const titleOff = pixels(v1.filePath, moved.atMs + moved.durationMs + 500, titleBox).white
  assert(titleOn > titleOff + 0.02, `the white title text is burned in where it was dragged (${(titleOn * 100).toFixed(1)}% white pixels vs ${(titleOff * 100).toFixed(1)}% after it ends)`)
  const exported = JSON.parse(cli('edl', SLUG, '--version', '1')).captions
  const fixedCue = exported.cues.find((c) => c.text.includes('GLENDEE'))
  // A pause between two cues; the last cue has no next one, and sampling after it would run past the end of the file.
  const gap = exported.cues.find((c, i) => i + 1 < exported.cues.length && exported.cues[i + 1].atMs - c.endMs > 800)
  assert(fixedCue && gap, `the exported edit's captions carry the correction ("${fixedCue?.text}") among ${exported.cues.length} cues`)
  const cb = exported.box
  const captionBox = { x: cb.x * W, y: cb.y * H, w: cb.w * W, h: cb.w * W * 0.25 }
  const capOn = pixels(v1.filePath, (fixedCue.atMs + fixedCue.endMs) / 2, captionBox).white
  const capOff = pixels(v1.filePath, gap.endMs + 400, captionBox).white
  assert(capOn > capOff + 0.01, `captions are burned into the export (${(capOn * 100).toFixed(1)}% white pixels during the corrected line vs ${(capOff * 100).toFixed(1)}% in a pause)`)

  // Comments on v1 are pinned to the recordings: reopening v1's edit places them, and they follow later cuts.
  await page.getByRole('button', { name: 'Open v1' }).click()
  await page.waitForURL(/#\/p\/[^/]+\?v=1$/)
  await page.getByText(`Edit r${editRevision}:`).waitFor()
  const commentMs = total({ sections: [e.sections[0]] }) + 1000
  await page.waitForSelector('video')
  await page.evaluate((ms) => new Promise((done) => { const v = document.querySelector('video'); v.addEventListener('seeked', done, { once: true }); v.currentTime = ms / 1000 }), commentMs)
  await page.waitForTimeout(500)
  await page.getByRole('textbox', { name: 'Review comment' }).fill('Tighten the CTA here')
  await page.getByRole('button', { name: 'Add comment' }).click()
  await page.getByText('Tighten the CTA here').first().waitFor()
  await shot('08-v1-review-comment')
  await page.getByRole('link', { name: 'Edit v1' }).click()
  await page.waitForSelector('.ed-transcript [data-s="1"][data-i]')
  assert((await page.getByRole('status').first().textContent()) === `Saved r${editRevision}`, `Edit v1 reopens edit r${editRevision}, the one v1 was rendered from`)
  const marker = page.getByRole('button', { name: /Comment at .*Tighten the CTA here/ })
  await marker.waitFor()
  const at = parseTime(await marker.getAttribute('aria-label'))
  assert(Math.abs(at - commentMs) <= 150, `the comment marker sits where it was left (${at} vs ${commentMs} ms)`)
  const keptWords = await page.$$eval('.ed-transcript [data-s="0"][data-i]:not([data-cut]):not([data-gap])', (els) => els.slice(0, 8).map((e) => Number(e.dataset.i)))
  await dragWords(0, keptWords[2], keptWords[6])
  await saved(() => page.keyboard.press('Backspace'))
  const shift = editedMs - total(await edit())
  const moved2 = parseTime(await marker.getAttribute('aria-label'))
  assert(shift > 0 && Math.abs(at - shift - moved2) <= 150, `cutting ${shift} ms earlier in the main take moves the CTA comment ${at - moved2} ms earlier with its footage`)
  await shot('09-marker-follows-footage')

  // Agents read the same edit back through the CLI.
  const json = JSON.parse(cli('edl', SLUG, '--version', '1'))
  assert(json.revision === editRevision && json.sections.map((s) => s.label).join(',') === 'Main take,CTA' && json.overlays.length === 2 && json.sections[0].keptText?.includes('GLENDEE'),
    `review -- edl --version 1 returns r${json.revision}: ${json.sections.length} sections, ${json.overlays.length} overlays, kept text with the correction`)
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
