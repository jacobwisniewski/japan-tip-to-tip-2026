import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
const archive = resolve(process.argv[2] ?? join(root, 'work/incoming/google-photos/Photos-1-001.zip'));
const privateExtracted = join(root, 'work/incoming/google-photos/direct-export');
const manifestPath = join(root, 'work/manifests/google-photos.json');
const thumbDir = join(root, 'public/photos/thumbs');
const spotlightDir = join(root, 'public/photos/spotlight');

// Ship Cove 20 Feb 2023 through Bluff 23 Apr 2023, expressed in UTC.
const windowStart = new Date('2023-02-19T11:00:00Z');
const windowEnd = new Date('2023-04-23T11:59:59Z');
const southIslandBounds = { minLat: -47.5, maxLat: -40.4, minLon: 165, maxLon: 174.6 };
const imageExtensions = new Set([
  '.avif',
  '.heic',
  '.heif',
  '.jpeg',
  '.jpg',
  '.png',
  '.tif',
  '.tiff',
  '.webp',
]);
const videoExtensions = new Set(['.m4v', '.mov', '.mp4']);
const python =
  '/Users/jacobwisniewski/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3';
const mediaMetadataSchema = z.looseObject({
  capture_time: z.iso.datetime({ offset: true }).nullable(),
  capture_time_source: z.string().nullable().optional(),
  lat: z.number().min(-90).max(90).nullable(),
  lon: z.number().min(-180).max(180).nullable(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  error: z.string().optional(),
});
const imageMetadataIndexSchema = z.record(z.string(), mediaMetadataSchema);

await Promise.all([
  mkdir(privateExtracted, { recursive: true }),
  mkdir(resolve(manifestPath, '..'), { recursive: true }),
  mkdir(thumbDir, { recursive: true }),
  mkdir(spotlightDir, { recursive: true }),
]);

const archiveInfo = await stat(archive);
if (!archiveInfo.isFile()) throw new Error(`Archive not found: ${archive}`);

const existingFiles = await walk(privateExtracted);
if (existingFiles.length === 0) {
  const extraction = spawnSync('/usr/bin/bsdtar', ['-xf', archive, '-C', privateExtracted], {
    stdio: 'inherit',
  });
  if (extraction.status !== 0) throw new Error(`Archive extraction failed with status ${extraction.status}`);
}

const sourceFiles = (await walk(privateExtracted)).filter((path) => {
  const extension = extname(path).toLowerCase();
  return imageExtensions.has(extension) || videoExtensions.has(extension);
});
const imageMetadataIndex = imageMetadataIndexSchema.parse(
  JSON.parse(
    execFileSync(python, [join(root, 'scripts/read-google-photo-image-metadata.py'), privateExtracted], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  ),
);

const retained = [];
const excluded = {
  outsideDateWindow: 0,
  outsideSouthIsland: 0,
  unreadableDate: 0,
  unsupported: 0,
  livePhotoCompanion: 0,
};
const videoMetadataIndex = new Map();
const mediaByStem = new Map();

for (const sourcePath of sourceFiles) {
  const stem = sourcePath.slice(0, -extname(sourcePath).length);
  const entry = mediaByStem.get(stem) ?? {};
  if (imageExtensions.has(extname(sourcePath).toLowerCase())) entry.image = sourcePath;
  if (videoExtensions.has(extname(sourcePath).toLowerCase())) entry.video = sourcePath;
  mediaByStem.set(stem, entry);
}

for (const sourcePath of sourceFiles.filter((path) => videoExtensions.has(extname(path).toLowerCase()))) {
  videoMetadataIndex.set(sourcePath, mediaMetadataSchema.parse(await readVideoMetadata(sourcePath)));
}

for (const sourcePath of sourceFiles) {
  const extension = extname(sourcePath).toLowerCase();
  const mediaType = imageExtensions.has(extension)
    ? 'image'
    : videoExtensions.has(extension)
      ? 'video'
      : null;
  if (!mediaType) {
    excluded.unsupported += 1;
    continue;
  }
  if (mediaType === 'video' && mediaByStem.get(sourcePath.slice(0, -extname(sourcePath).length))?.image) {
    excluded.livePhotoCompanion += 1;
    continue;
  }

  const sourceRelativePath = relative(privateExtracted, sourcePath);
  let metadata =
    mediaType === 'image'
      ? (imageMetadataIndex[sourceRelativePath] ?? { capture_time: null, lat: null, lon: null })
      : (videoMetadataIndex.get(sourcePath) ?? { capture_time: null, lat: null, lon: null });
  let captureTimeSource = metadata.capture_time_source ?? (metadata.capture_time ? 'embedded' : null);
  if (!metadata.capture_time && mediaType === 'image') {
    const pairedVideoPath = mediaByStem.get(sourcePath.slice(0, -extname(sourcePath).length))?.video;
    const pairedMetadata = pairedVideoPath ? videoMetadataIndex.get(pairedVideoPath) : null;
    if (pairedMetadata?.capture_time) {
      metadata = { ...metadata, capture_time: pairedMetadata.capture_time };
      captureTimeSource = 'paired_live_photo_video';
    }
  }
  if (!metadata.capture_time && mediaType === 'image') {
    const inferredDate = inferNumericSequenceTime(sourcePath, imageMetadataIndex);
    if (inferredDate) {
      metadata = { ...metadata, capture_time: inferredDate };
      captureTimeSource = 'filename_sequence_midpoint';
    }
  }
  metadata = mediaMetadataSchema.parse(metadata);
  const captureTime = metadata.capture_time ? new Date(metadata.capture_time) : null;
  if (!captureTime) {
    excluded.unreadableDate += 1;
    continue;
  }
  if (captureTime < windowStart || captureTime > windowEnd) {
    excluded.outsideDateWindow += 1;
    continue;
  }

  const lat = metadata.lat ?? null;
  const lon = metadata.lon ?? null;
  if (lat !== null && lon !== null && !insideSouthIsland(lat, lon)) {
    excluded.outsideSouthIsland += 1;
    continue;
  }

  let width = metadata.width ?? null;
  let height = metadata.height ?? null;
  const derivativeId = makeDerivativeId(sourcePath);
  const thumbnailPath = join(thumbDir, `${derivativeId}.webp`);
  const spotlightPath = join(spotlightDir, `${derivativeId}.webp`);
  let derivativeError = null;
  let derivativeSourceKind = mediaType === 'image' ? 'original_image' : 'video_poster';

  try {
    const thumbnailExists = await exists(thumbnailPath);
    const spotlightExists = await exists(spotlightPath);
    if (!thumbnailExists || !spotlightExists) {
      const pairedImagePath = mediaByStem.get(sourcePath.slice(0, -extname(sourcePath).length))?.image;
      const usePairedStill =
        mediaType === 'video' && captureTimeSource === 'quicktime_movie_header' && pairedImagePath;
      if (mediaType === 'video' && captureTimeSource === 'quicktime_movie_header' && !pairedImagePath)
        throw new Error('No still frame is available for this recovered QuickTime clip');
      const derivativeSource =
        mediaType === 'image'
          ? sourcePath
          : usePairedStill
            ? pairedImagePath
            : await makeVideoPoster(sourcePath);
      if (usePairedStill) derivativeSourceKind = 'paired_live_photo_still';
      const imageMetadata = await sharp(derivativeSource).metadata();
      width ??= imageMetadata.width ?? null;
      height ??= imageMetadata.height ?? null;
      if (!thumbnailExists) {
        await sharp(derivativeSource)
          .rotate()
          .resize(256, 256, { fit: 'cover', position: 'attention' })
          .webp({ quality: 70, effort: 4 })
          .toFile(thumbnailPath);
      }
      if (!spotlightExists) {
        await sharp(derivativeSource)
          .rotate()
          .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82, effort: 4 })
          .toFile(spotlightPath);
      }
      if (derivativeSource !== sourcePath && derivativeSource !== pairedImagePath)
        await rm(resolve(derivativeSource, '..'), { recursive: true, force: true });
    }
  } catch (error) {
    derivativeError = error instanceof Error ? error.message : String(error);
  }

  const aspectRatio = width && height ? Number((width / height).toFixed(4)) : null;
  const orientation =
    width && height ? (width === height ? 'square' : width > height ? 'landscape' : 'portrait') : null;

  retained.push({
    filename: basename(sourcePath),
    source_relative_path: sourceRelativePath,
    capture_time: captureTime.toISOString(),
    capture_time_source: captureTimeSource,
    lat,
    lon,
    cluster_lat: lat,
    cluster_lon: lon,
    width,
    height,
    media_type: mediaType,
    aspect_ratio: aspectRatio,
    orientation,
    thumbnail_path: derivativeError ? null : `/photos/thumbs/${derivativeId}.webp`,
    spotlight_path: derivativeError ? null : `/photos/spotlight/${derivativeId}.webp`,
    derivative_source: derivativeSourceKind,
    derivative_error: derivativeError,
  });
}

retained.sort((a, b) => a.capture_time.localeCompare(b.capture_time) || a.filename.localeCompare(b.filename));
await writeFile(
  manifestPath,
  `${JSON.stringify(
    {
      scope: 'South Island Te Araroa only: Ship Cove 2023-02-20 through Bluff 2023-04-23 local time',
      source_archive: archive,
      originals_private_path: privateExtracted,
      concept: 'Square map previews and a gallery with full-screen lightbox images',
      generated_at: new Date().toISOString(),
      retained_count: retained.length,
      excluded,
      media: retained,
    },
    null,
    2,
  )}\n`,
);

console.log(`Retained ${retained.length} media items; manifest written to ${manifestPath}`);

function insideSouthIsland(lat, lon) {
  return (
    lat >= southIslandBounds.minLat &&
    lat <= southIslandBounds.maxLat &&
    lon >= southIslandBounds.minLon &&
    lon <= southIslandBounds.maxLon
  );
}

async function readVideoMetadata(path) {
  const info = await stat(path);
  const chunkSize = Math.min(info.size, 4 * 1024 * 1024);
  const file = await open(path, 'r');
  try {
    const first = Buffer.alloc(chunkSize);
    await file.read(first, 0, chunkSize, 0);
    const last =
      info.size <= chunkSize ? Buffer.alloc(0) : Buffer.alloc(Math.min(chunkSize, info.size - chunkSize));
    if (last.length) await file.read(last, 0, last.length, info.size - last.length);
    const metadataBytes = Buffer.concat([first, last]);
    const ascii = metadataBytes.toString('latin1');
    const location = ascii.match(/([+-]\d{2}\.\d+)([+-]\d{3}\.\d+)(?:[+-]\d+(?:\.\d+)?)?\//);
    const dates = [...ascii.matchAll(/20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}/g)];
    const rawDate = dates.at(-1)?.[0] ?? null;
    const movieHeaderDate = readMovieHeaderTime(metadataBytes);
    const dimensions = readTrackDimensions(metadataBytes);
    return {
      capture_time: rawDate ? rawDate.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : movieHeaderDate,
      capture_time_source: rawDate ? 'quicktime_iso6709' : movieHeaderDate ? 'quicktime_movie_header' : null,
      lat: location ? Number(location[1]) : null,
      lon: location ? Number(location[2]) : null,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
    };
  } finally {
    await file.close();
  }
}

function readMovieHeaderTime(buffer) {
  const quickTimeEpochOffset = 2082844800;
  for (const atomType of ['mvhd', 'tkhd']) {
    let offset = 0;
    while ((offset = buffer.indexOf(atomType, offset, 'ascii')) !== -1) {
      const version = buffer[offset + 4];
      const creationOffset = offset + 8;
      if (creationOffset + (version === 1 ? 8 : 4) <= buffer.length) {
        const seconds =
          version === 1
            ? Number(buffer.readBigUInt64BE(creationOffset))
            : buffer.readUInt32BE(creationOffset);
        const unixSeconds = seconds - quickTimeEpochOffset;
        const date = new Date(unixSeconds * 1000);
        if (date >= new Date('2000-01-01T00:00:00Z') && date <= new Date('2035-01-01T00:00:00Z'))
          return date.toISOString();
      }
      offset += 4;
    }
  }
  return null;
}

function inferNumericSequenceTime(sourcePath, metadataIndex) {
  const target = basename(sourcePath).match(/^IMG_(\d+)\./i);
  if (!target) return null;
  const targetNumber = Number(target[1]);
  const neighbors = Object.entries(metadataIndex)
    .map(([name, metadata]) => {
      const match = basename(name).match(/^IMG_(\d+)\./i);
      return match && metadata.capture_time
        ? { number: Number(match[1]), time: new Date(metadata.capture_time).getTime() }
        : null;
    })
    .filter(Boolean);
  const lower = neighbors
    .filter((item) => item.number < targetNumber)
    .toSorted((a, b) => b.number - a.number)[0];
  const upper = neighbors
    .filter((item) => item.number > targetNumber)
    .toSorted((a, b) => a.number - b.number)[0];
  if (!lower || !upper || targetNumber - lower.number > 5 || upper.number - targetNumber > 5) return null;
  const fraction = (targetNumber - lower.number) / (upper.number - lower.number);
  return new Date(lower.time + (upper.time - lower.time) * fraction).toISOString();
}

function readTrackDimensions(buffer) {
  let offset = 0;
  while ((offset = buffer.indexOf('tkhd', offset, 'ascii')) !== -1) {
    const start = offset - 4;
    if (start >= 0 && start + 8 <= buffer.length) {
      const size = buffer.readUInt32BE(start);
      const end = start + size;
      if (size >= 16 && end <= buffer.length) {
        const width = Math.round(buffer.readUInt32BE(end - 8) / 65536);
        const height = Math.round(buffer.readUInt32BE(end - 4) / 65536);
        if (width > 0 && height > 0) return { width, height };
      }
    }
    offset += 4;
  }
  return null;
}

function makeDerivativeId(path) {
  const stem = basename(path)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const hash = createHash('sha1').update(relative(privateExtracted, path)).digest('hex').slice(0, 8);
  return `${stem}-${hash}`;
}

async function makeVideoPoster(videoPath) {
  const outputDir = await mkdtemp(join(tmpdir(), 'te-araroa-video-'));
  execFileSync('/usr/bin/qlmanage', ['-t', '-s', '1920', '-o', outputDir, videoPath], {
    stdio: 'ignore',
    timeout: 2_000,
  });
  const files = await readdir(outputDir);
  const poster = files.find((name) => name.toLowerCase().endsWith('.png'));
  if (!poster) throw new Error(`Quick Look did not generate a poster for ${basename(videoPath)}`);
  return join(outputDir, poster);
}

async function walk(directory) {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await walk(path)));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
