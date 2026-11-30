#!/usr/bin/env node
import { dirname, resolve } from 'node:path'
import { ReviewError } from '../shared/domain.ts'
import { runCli } from '../server/cli.ts'
import { createMedia, type Media } from '../server/media.ts'
import { defaultDbPath, openStore } from '../server/store.ts'

// npm runs scripts from the repo root; INIT_CWD is where the user actually typed the command.
const cwd = process.env.INIT_CWD ?? process.cwd()
const baseUrl = process.env.YATB_REVIEW_URL ?? 'http://127.0.0.1:3002'

async function prepared(media: Media, file: string): Promise<string> {
  try {
    const { words } = await media.prepare(file)
    if (!words) return 'No audio track, so there is nothing to transcribe. Ready to edit.'
    return words.status === 'ready' ? `Transcribed ${words.value.length} words. Ready to edit.` : `Transcription failed: ${words.status === "failed" ? words.error : "still running"}`
  } catch (error) {
    return `Not transcribed: ${error instanceof Error ? error.message : String(error)}`
  }
}

try {
  const store = openStore()
  const media = createMedia(dirname(defaultDbPath()))
  const argv = process.argv.slice(2)
  console.log(runCli(argv, { store, media, baseUrl, cwd }))
  store.close()
  // A posted or added video is transcribed before the command returns, so its editor opens ready.
  if ((argv[0] === 'post' || argv[0] === 'source') && argv[2]) console.log(await prepared(media, resolve(cwd, argv[2])))
} catch (error) {
  console.error(`review: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = error instanceof ReviewError ? 1 : 2
}
