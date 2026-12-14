#!/usr/bin/env node
// Drives the agent edit CLI (script, cut, edit, save-edit), the output frame and video placement, and comment attachments,
// against a running dev server and a throwaway DB. Usage: see .agents/skills/verify-review/SKILL.md "Drive".
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const PW_DIR = process.env.PLAYWRIGHT_DIR ?? join(homedir(), '.cache', 'yatb-verify-review')
const BASE = process.env.REVIEW_URL ?? 'http://127.0.0.1:3012'
const DB = process.env.YATB_REVIEW_DB
const FIXTURE = process.env.REVIEW_FIXTURE
const OUT = resolve(process.env.REVIEW_EVIDENCE ?? '.pr-artifacts/verify-review-new')
const SLUG = process.env.REVIEW_SLUG ?? `verify-cli-${Date.now().toString(36)}`
const REPO = resolve(new URL('../../../..', import.meta.url).pathname)

function assert(ok, message) { if (!ok) throw new Error(`FAIL ${message}`); console.log(`ok   ${message}`) }
const usage = (message) => { console.error(message); process.exit(2) }
if (!DB || DB.endsWith(join('.yatb-review', 'review.db'))) usage('set YATB_REVIEW_DB to a throwaway database, never the real one')
if (!FIXTURE) usage('set REVIEW_FIXTURE to an absolute path of a video with speech')

const { chromium } = createRequire(join(PW_DIR, 'package.json'))('playwright-core')
mkdirSync(OUT, { recursive: true })
const env = { ...process.env, YATB_REVIEW_DB: DB, YATB_REVIEW_URL: BASE }
const cli = (...args) => execFileSync('npm', ['run', '-s', 'review', '--', ...args], { cwd: REPO, env, encoding: 'utf8' })
const cliFails = (...args) => spawnSync('npm', ['run', '-s', 'review', '--', ...args], { cwd: REPO, env, encoding: 'utf8' })
const api = (path) => fetch(BASE + path).then((r) => r.json())
const latest = async () => (await api(`/api/projects/${SLUG}/editor`)).base.edit
const size = (file) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()
const log = []
const record = (name, out) => { log.push(`$ ${name}\n${out.trim()}\n`); return out }

// 1. The agent CLI: read the numbered script, cut words, refuse a stale save.
record(`npm run review -- source ${SLUG} <fixture> --label "Main take"`, cli('source', SLUG, FIXTURE, '--label', 'Main take', '--title', 'CLI, frame and attachments'))
const script = record(`npm run review -- script ${SLUG}`, cli('script', SLUG))
assert(/^\s*0\b/m.test(script) && !script.includes('['), 'script prints numbered words with nothing cut yet')
const cutOut = record(`npm run review -- cut ${SLUG} 3-5 10`, cli('cut', SLUG, '3-5', '10'))
assert(/^Cut 3-5 ".+", 10-10 ".+"\nSaved r1, /.test(cutOut), 'cut applies both ranges as one revision (r1)')
assert(cli('script', SLUG).includes('['), 'script now shows the cut words in [brackets]')
const snapshot = JSON.parse(record(`npm run review -- edit ${SLUG}`, cli('edit', SLUG)))
assert(snapshot.revision === 1 && snapshot.edit.sections[0].clips.length === 3, 'edit prints {revision, edit} with the cut clips')
record(`npm run review -- cut ${SLUG} 3-5 --restore`, cli('cut', SLUG, '3-5', '--restore'))
const scratch = mkdtempSync(join(tmpdir(), 'verify-cli-'))
const stale = join(scratch, 'edit.json')
writeFileSync(stale, JSON.stringify(snapshot))
const refused = cliFails('save-edit', SLUG, stale)
record(`npm run review -- save-edit ${SLUG} edit.json   # based on r1, project is at r2`, refused.stdout + refused.stderr)
assert(refused.status !== 0 && /based on r1 but .* is at r2/.test(refused.stdout + refused.stderr), 'save-edit refuses a file based on an older revision')
writeFileSync(stale, JSON.stringify({ ...JSON.parse(cli('edit', SLUG)), edit: { ...snapshot.edit, frame: { aspect: '1:1', video: null } } }))
assert(/^Saved r3, /.test(record(`npm run review -- save-edit ${SLUG} edit.json   # fresh`, cli('save-edit', SLUG, stale))), 'save-edit saves a fresh copy as r3')
writeFileSync(join(OUT, 'cli-session.txt'), log.join('\n'))

// 2. Frame and video placement in the editor, then export.
const browser = await chromium.launch({ channel: 'chrome', headless: !process.env.HEADED })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: OUT, size: { width: 1440, height: 900 } } })
const page = await context.newPage()
const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`) })
await page.goto(`${BASE}/#/p/${SLUG}/edit`)
await page.getByRole('status').filter({ hasText: /Saved r3|No edits/ }).first().waitFor()
assert(await page.getByRole('combobox', { name: 'Frame' }).textContent() === 'Frame: 1:1 square', 'the editor picks up the CLI revision (frame 1:1)')
await page.getByRole('combobox', { name: 'Frame' }).click()
await page.getByRole('option', { name: 'Frame: 16:9 wide' }).click()
await page.getByRole('status').filter({ hasText: 'Saved r4' }).waitFor()
assert((await latest()).frame.aspect === '16:9', 'choosing Frame: 16:9 wide saves r4')
const layer = page.locator('.ed-overlay[data-overlay="video"]')
const stage = await page.locator('.ed-stage').boundingBox()
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2)
await page.mouse.down()
await page.mouse.move(stage.x + stage.width / 2 - stage.width * 0.25, stage.y + stage.height / 2, { steps: 8 })
await page.mouse.up()
await page.getByRole('status').filter({ hasText: 'Saved r5' }).waitFor()
const moved = (await latest()).frame.video
assert(moved && moved.x < 0, `dragging the video left saves its box (x ${moved?.x})`)
assert(await page.getByLabel('Video', { exact: true }).locator('text=Drag on the video to move it.').count() === 1 && await layer.getAttribute('data-selected') !== null, 'the drag selects the video and shows its inspector')
await shot('10-frame-16x9-video-moved')
await page.getByRole('button', { name: 'Fill frame' }).click()
await page.getByRole('status').filter({ hasText: 'Saved r6' }).waitFor()
assert((await latest()).frame.video === null, 'Fill frame resets the placement')
await page.getByRole('button', { name: /Export as v/ }).click()
await page.getByRole('button', { name: 'Open v1' }).waitFor({ timeout: 300_000 })
const v1 = (await api(`/api/projects/${SLUG}`)).drafts.at(-1)
assert(size(v1.filePath) === '1920,1080', `the export is 16:9 at 1920x1080 (${size(v1.filePath)})`)

// 3. Attachments on a review comment.
const files = join(scratch, 'files')
mkdirSync(files)
const png = join(files, 'frame-ref.png'), clip = join(files, 'ref-clip.mp4'), html = join(files, 'notes.html')
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'smptebars=s=800x450', '-frames:v', '1', png])
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=3', '-pix_fmt', 'yuv420p', clip])
writeFileSync(html, '<p>not an allowed type</p>')
const pdf = process.env.REVIEW_PDF
await page.getByRole('button', { name: 'Open v1' }).click()
await page.getByRole('textbox', { name: 'Review comment' }).waitFor()
const picker = page.locator('input[type=file]')
await picker.setInputFiles([png, clip, ...(pdf ? [pdf] : [])])
assert(await page.getByRole('list', { name: 'Files to attach' }).locator('li').count() === (pdf ? 3 : 2), 'Attach lists the picked files before sending')
await page.getByRole('textbox', { name: 'Review comment' }).fill('Match this reference: brief, still, and clip attached.')
await shot('11-composer-with-files')
await page.getByRole('button', { name: 'Add comment' }).click()
await page.locator('.comment-attachments img').waitFor()
await page.locator('.comment-attachments video').evaluate((v) => new Promise((done) => (v.readyState >= 1 ? done() : v.addEventListener('loadedmetadata', done, { once: true }))))
const detail = await api(`/api/projects/${SLUG}`)
assert(detail.attachments.length === (pdf ? 3 : 2) && detail.attachments.every((a) => existsSync(a.filePath)), 'the files are stored next to the DB and linked to the comment')
assert(await page.locator('.comment-files').count() === 0, 'the composer clears after sending')
await shot('12-comment-with-attachments')
const feedback = cli('feedback', SLUG)
writeFileSync(join(OUT, 'feedback.txt'), feedback)
assert(/attached image: frame-ref\.png .*\/attachments\//.test(feedback) && /attached video: ref-clip\.mp4/.test(feedback), 'feedback lists each file with its absolute path')
await picker.setInputFiles([html])
await page.getByRole('textbox', { name: 'Review comment' }).fill('This one has a file type that is not allowed.')
await page.getByRole('button', { name: 'Add comment' }).click()
await page.getByRole('alert').filter({ hasText: 'notes.html' }).waitFor()
assert(await page.getByRole('list', { name: 'Files to attach' }).getByText('notes.html').count() === 1, 'a refused file stays listed with its error')
await shot('13-refused-file')
const stored = detail.attachments.map((a) => dirname(a.filePath))
const card = page.locator('.review-comment', { hasText: 'Match this reference' })
await card.getByRole('button', { name: 'Delete', exact: true }).click()
await page.getByRole('button', { name: 'Delete comment' }).click()
await card.waitFor({ state: 'detached' })
assert(stored.every((dir) => !existsSync(dir)), 'deleting the comment removes its files from disk')

await context.close()
await browser.close()
const webm = readdirSync(OUT).filter((f) => f.endsWith('.webm')).map((f) => join(OUT, f)).at(-1)
const base = join(OUT, 'cli-frame-attachments')
renameSync(webm, `${base}.webm`)
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `${base}.webm`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${base}.mp4`])
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `${base}.mp4`, '-vf', 'fps=8,scale=800:-1', `${base}.gif`])
console.log(`PASS ${SLUG}: evidence in ${OUT}`)
