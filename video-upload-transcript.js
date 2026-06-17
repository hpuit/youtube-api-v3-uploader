#!/usr/bin/env node

/**
 * Upload cleaned WebVTT caption files to YouTube via the YouTube Data API v3.
 *
 * For each target video:
 *   1. Read outputs/videos/{id}.json to derive the expected VTT filename
 *      (outputs/transcripts/{slug}-{id}.vtt).
 *   2. Skip gracefully if the VTT file is missing.
 *   3. Get an OAuth access token via the refresh token in .env.
 *   4. captions.list to find any existing non-ASR track in the target language.
 *   5. If found → captions.update; otherwise → captions.insert.
 *
 * Usage:
 *   node scripts/video/video-upload-transcript.js --job <jobfile> (--id <videoId> | --all)
 *                                                 [--language en] [--name English]
 *                                                 [--dry-run]
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const Logger = require('../utils/logging');
const { slugifyTitle } = require('../utils/canonicalUrl');
const ytApi = require('../utils/ytApi');

const constantsPath = path.join(__dirname, '..', '..', 'constants.json');
const constants     = JSON.parse(fs.readFileSync(constantsPath, 'utf8'));
const ytApiConst    = constants.youtubeApi;

const log = new Logger('video-upload-transcript');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function vttPathFor(videoId, job) {
  const { jobName } = job;
  const outputPath = path.join(__dirname, '..', '..', 'jobs', jobName, 'outputs', 'videos', `${videoId}.json`);
  if (!fs.existsSync(outputPath)) {
    throw new Error(`Output video file not found: ${outputPath}`);
  }
  const data  = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  const title = (data.metadata && data.metadata.title) || data.title || videoId;
  const slug  = slugifyTitle(title);
  return path.join(__dirname, '..', '..', 'jobs', jobName, 'outputs', 'transcripts', `${slug}-${videoId}.vtt`);
}

function parseIdFromVttFilename(filename) {
  const base = filename.replace(/\.vtt$/i, '');
  const idx  = base.lastIndexOf('-');
  return idx === -1 ? null : base.slice(idx + 1);
}

// ─── Core ─────────────────────────────────────────────────────────────────────

/**
 * Upload (insert or update) the cleaned caption track for a single video.
 * @returns {Promise<{ action: 'inserted'|'updated'|'skipped', captionId?: string }>}
 */
async function uploadTranscript(videoId, job, opts = {}) {
  const {
    language = ytApiConst.defaultLanguage,
    name     = ytApiConst.defaultName,
    dryRun   = false
  } = opts;

  const vttPath = vttPathFor(videoId, job);

  if (!fs.existsSync(vttPath)) {
    log.warn(`No VTT file for ${videoId} at ${vttPath} — skipping`);
    console.log(`  ⏭️  ${videoId}: no VTT file (skipped)`);
    return { action: 'skipped', reason: 'no-vtt' };
  }

  const accessToken = await ytApi.getAccessToken();

  let tracks;
  try {
    tracks = await ytApi.listCaptions(videoId, accessToken);
  } catch (err) {
    if (/404/.test(err.message)) {
      log.warn(`captions.list 404 for ${videoId} — video may be unowned or deleted`);
      console.warn(`  ⚠️  ${videoId}: video not accessible (404)`);
      return { action: 'skipped', reason: 'unowned' };
    }
    throw err;
  }

  const existing = tracks.find(t =>
    t.snippet && t.snippet.language === language && t.snippet.trackKind !== 'ASR'
  );

  if (dryRun) {
    if (existing) {
      console.log(`  [dry-run] ${videoId}: would UPDATE track ${existing.id} (${language})`);
    } else {
      console.log(`  [dry-run] ${videoId}: would INSERT new track (${language}, "${name}")`);
    }
    return { action: 'skipped', reason: 'dry-run' };
  }

  if (existing) {
    const result = await ytApi.updateCaption(existing.id, vttPath, {}, accessToken);
    console.log(`  🔄 ${videoId}: updated caption ${result.id}`);
    return { action: 'updated', captionId: result.id };
  } else {
    const result = await ytApi.insertCaption(videoId, vttPath, { language, name }, accessToken);
    console.log(`  ✅ ${videoId}: inserted caption ${result.id}`);
    return { action: 'inserted', captionId: result.id };
  }
}

module.exports = { uploadTranscript };

// ─── CLI entry point ──────────────────────────────────────────────────────────

if (require.main === module) {
  const jobSettings = require('../utils/jobSettings');
  const args = process.argv.slice(2);
  let jobArg   = null;
  let videoId  = null;
  let all      = false;
  let language = null;
  let name     = null;
  let dryRun   = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--job'      && args[i + 1]) { jobArg   = args[i + 1]; i++; }
    if (args[i] === '--id'       && args[i + 1]) { videoId  = args[i + 1]; i++; }
    if (args[i] === '--language' && args[i + 1]) { language = args[i + 1]; i++; }
    if (args[i] === '--name'     && args[i + 1]) { name     = args[i + 1]; i++; }
    if (args[i] === '--all')                     { all      = true; }
    if (args[i] === '--dry-run')                 { dryRun   = true; }
  }

  if (!videoId && !all) {
    console.error('Usage: node scripts/video/video-upload-transcript.js --job <jobfile> (--id <videoId> | --all) [--language en] [--name English] [--dry-run]');
    process.exit(1);
  }

  const job = jobSettings(jobArg);
  process.env.LOG_JOB_NAME = job.jobName;

  const uploadOpts = {};
  if (language) uploadOpts.language = language;
  if (name)     uploadOpts.name     = name;
  if (dryRun)   uploadOpts.dryRun   = true;

  (async () => {
    if (all) {
      const transcriptsDir = path.join(__dirname, '..', '..', 'jobs', job.jobName, 'outputs', 'transcripts');
      if (!fs.existsSync(transcriptsDir)) {
        log.error(`Transcripts directory not found: ${transcriptsDir}`);
        console.error(`Transcripts directory not found: ${transcriptsDir}`);
        process.exit(1);
      }

      const vttFiles = fs.readdirSync(transcriptsDir).filter(f => f.toLowerCase().endsWith('.vtt'));
      console.log(`\nUploading ${vttFiles.length} caption file(s) for job "${job.jobName}"${dryRun ? ' (DRY RUN)' : ''}...\n`);

      const counts = { inserted: 0, updated: 0, skipped: 0, failed: 0 };

      for (const file of vttFiles) {
        const id = parseIdFromVttFilename(file);
        if (!id) {
          log.warn(`Could not parse video ID from filename: ${file}`);
          console.warn(`  ⚠️  ${file}: cannot parse ID`);
          counts.failed++;
          continue;
        }
        try {
          const result = await uploadTranscript(id, job, uploadOpts);
          counts[result.action]++;
        } catch (err) {
          log.error(`${id}: ${err.message}`);
          console.error(`  ❌ ${id}: ${err.message}`);
          counts.failed++;
        }
      }

      console.log(`\nDone — inserted: ${counts.inserted}, updated: ${counts.updated}, skipped: ${counts.skipped}, failed: ${counts.failed}\n`);
    } else {
      try {
        await uploadTranscript(videoId, job, uploadOpts);
      } catch (err) {
        log.error(`Fatal: ${err.message}`);
        console.error('Fatal error:', err.message);
        process.exit(1);
      }
    }
  })();
}

