import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Decoder, Stream } from '@garmin/fitsdk';
import exifr from 'exifr';
import sharp from 'sharp';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
// oxlint-disable-next-line import/no-named-as-default-member -- exifr's Node entry is CommonJS at runtime.
const { parse } = exifr;
const commandArguments = process.argv.slice(2);
const inputArgument = commandArguments.find((argument) => !argument.startsWith('--'));
const offsetArgument = commandArguments.find((argument) => argument.startsWith('--offset-minutes='));
const inputDirectory = resolve(inputArgument ?? resolve(root, 'work/incoming/photos'));
const offsetMinutes = Number(offsetArgument?.split('=')[1] ?? 0);
const manifestPath = resolve(root, 'work/manifests/japan-2026-activities.json');
const privateOutput = resolve(root, 'work/manifests/camera-photo-placements.json');
const publicOutput = resolve(root, 'public/data/photos.json');
const reviewManifestPath = resolve(root, 'work/manifests/photo-review.json');
const thumbsDirectory = resolve(root, 'public/photos/thumbs');
const spotlightDirectory = resolve(root, 'public/photos/spotlight');
const supportedExtensions = new Set(['.jpg', '.jpeg', '.heic', '.heif', '.png', '.tif', '.tiff']);
const semicirclesToDegrees = 180 / 2 ** 31;

if (!Number.isFinite(offsetMinutes)) throw new Error('The camera offset must be a number of minutes.');
await access(inputDirectory);

let deletionIds = new Set();
try {
  const review = JSON.parse(await readFile(reviewManifestPath, 'utf8'));
  deletionIds = new Set(review.deletions ?? []);
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

const activityManifest = z
  .object({
    activities: z.array(
      z.object({
        activity_id: z.string(),
        date: z.iso.date(),
        file_path: z.string(),
      }),
    ),
  })
  .parse(JSON.parse(await readFile(manifestPath, 'utf8')));

const files = (await walk(inputDirectory)).filter((path) =>
  supportedExtensions.has(extname(path).toLowerCase()),
);
if (!files.length) throw new Error(`No supported camera photographs were found in ${inputDirectory}.`);

const trackDays = new Map();
const journeyRecords = [];
for (const activity of activityManifest.activities) {
  const records = await decodeFit(resolve(root, activity.file_path));
  journeyRecords.push(...records);
  for (const record of records) {
    const recordDate = toJapanDate(new Date(record.time));
    const dayRecords = trackDays.get(recordDate) ?? [];
    dayRecords.push(record);
    trackDays.set(recordDate, dayRecords);
  }
}
for (const dayRecords of trackDays.values()) dayRecords.sort((first, second) => first.time - second.time);
journeyRecords.sort((first, second) => first.time - second.time);

await Promise.all([
  mkdir(resolve(privateOutput, '..'), { recursive: true }),
  mkdir(thumbsDirectory, { recursive: true }),
  mkdir(spotlightDirectory, { recursive: true }),
]);

const placements = [];
for (const path of files) {
  const metadata = await parse(path, {
    pick: ['DateTimeOriginal', 'CreateDate', 'GPSLatitude', 'GPSLongitude', 'Make', 'Model'],
  });
  const cameraDate = metadata?.DateTimeOriginal ?? metadata?.CreateDate;
  if (!(cameraDate instanceof Date) || Number.isNaN(cameraDate.getTime())) continue;

  const captureTime = cameraWallClockToUtc(cameraDate, offsetMinutes);
  const captureDate = toJapanDate(captureTime);
  const dayTrack = trackDays.get(captureDate) ?? [];
  const embeddedLat = numberOrNull(metadata?.latitude ?? metadata?.GPSLatitude);
  const embeddedLon = numberOrNull(metadata?.longitude ?? metadata?.GPSLongitude);
  const nearestOnDay = nearestRecord(dayTrack, captureTime.getTime());
  const nearestOnJourney = nearestRecord(journeyRecords, captureTime.getTime());
  const nearest =
    nearestOnDay ??
    (nearestOnJourney && nearestOnJourney.delta <= 48 * 60 * 60 * 1000 ? nearestOnJourney : null);
  const hasEmbeddedGps = embeddedLat !== null && embeddedLon !== null;
  const withinTrack =
    nearest !== null &&
    dayTrack[0] &&
    dayTrack.at(-1) &&
    captureTime.getTime() >= dayTrack[0].time &&
    captureTime.getTime() <= dayTrack.at(-1).time;
  const lat = hasEmbeddedGps ? embeddedLat : (nearest?.lat ?? null);
  const lon = hasEmbeddedGps ? embeddedLon : (nearest?.lon ?? null);
  const confidence = hasEmbeddedGps
    ? 'embedded-gps'
    : withinTrack
      ? 'track-time'
      : nearestOnDay
        ? 'day-endpoint'
        : nearest
          ? 'journey-nearest'
          : 'unplaced';
  const digest = createHash('sha256')
    .update(`${basename(path)}\0${captureTime.toISOString()}`)
    .digest('hex')
    .slice(0, 10);
  const id = `${basename(path, extname(path))
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')}-${digest}`;
  if (deletionIds.has(id)) continue;
  const thumbnailPath = join(thumbsDirectory, `${id}.webp`);
  const spotlightPath = join(spotlightDirectory, `${id}.webp`);

  const image = sharp(path).rotate();
  const imageMetadata = await image.metadata();
  await Promise.all([
    image.clone().resize(360, 360, { fit: 'cover' }).webp({ quality: 76, effort: 5 }).toFile(thumbnailPath),
    image
      .clone()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82, effort: 5 })
      .toFile(spotlightPath),
  ]);

  const width = imageMetadata.autoOrient.width ?? imageMetadata.width ?? null;
  const height = imageMetadata.autoOrient.height ?? imageMetadata.height ?? null;
  placements.push({
    id,
    filename: basename(path),
    capture_date: captureDate,
    capture_time: captureTime.toISOString(),
    lat,
    lon,
    width,
    height,
    orientation:
      width && height ? (width === height ? 'square' : width > height ? 'landscape' : 'portrait') : null,
    thumbnail_path: `/photos/thumbs/${id}.webp`,
    spotlight_path: `/photos/spotlight/${id}.webp`,
    placement_confidence: confidence,
    nearest_track_seconds: nearest ? Math.round(nearest.delta / 1000) : null,
    camera_make: metadata?.Make ?? null,
    camera_model: metadata?.Model ?? null,
  });
}

placements.sort((first, second) => first.capture_time.localeCompare(second.capture_time));
await writeFile(
  privateOutput,
  `${JSON.stringify({ generated_at: new Date().toISOString(), offset_minutes: offsetMinutes, photos: placements }, null, 2)}\n`,
);
await writeFile(
  publicOutput,
  `${JSON.stringify({
    generated_at: new Date().toISOString(),
    media: placements.map(
      ({
        placement_confidence: _confidence,
        nearest_track_seconds: _seconds,
        filename: _filename,
        camera_make: _make,
        camera_model: _model,
        ...photo
      }) => ({ ...photo, media_type: 'image' }),
    ),
  })}\n`,
);

const placed = placements.filter((photo) => photo.lat !== null && photo.lon !== null).length;
console.log(
  `Imported ${placements.length} camera photos; placed ${placed} on the route with a ${offsetMinutes}-minute clock correction.`,
);

function cameraWallClockToUtc(date, correctionMinutes) {
  const japanOffsetMinutes = 9 * 60;
  return new Date(
    Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds(),
    ) +
      (correctionMinutes - japanOffsetMinutes) * 60_000,
  );
}

function toJapanDate(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function nearestRecord(records, timestamp) {
  if (!records.length) return null;
  let low = 0;
  let high = records.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (records[middle].time < timestamp) low = middle + 1;
    else high = middle;
  }
  const candidates = [records[low - 1], records[low]].filter(Boolean);
  const nearest = candidates.reduce((best, record) =>
    Math.abs(record.time - timestamp) < Math.abs(best.time - timestamp) ? record : best,
  );
  return { ...nearest, delta: Math.abs(nearest.time - timestamp) };
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function decodeFit(path) {
  const compressed = await readFile(path);
  const bytes = path.endsWith('.gz') ? gunzipSync(compressed) : compressed;
  const decoder = new Decoder(Stream.fromBuffer(bytes));
  if (!decoder.isFIT()) throw new Error(`${path} is not a FIT file.`);
  const { messages, errors } = decoder.read({ mergeHeartRates: false });
  if (errors.length) throw new Error(`Could not decode ${path}: ${errors.join('; ')}`);
  return (messages.recordMesgs ?? [])
    .filter(
      ({ positionLat, positionLong, timestamp }) =>
        Number.isFinite(positionLat) && Number.isFinite(positionLong) && timestamp instanceof Date,
    )
    .map(({ positionLat, positionLong, timestamp }) => ({
      lat: positionLat * semicirclesToDegrees,
      lon: positionLong * semicirclesToDegrees,
      time: timestamp.getTime(),
    }));
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
      }),
    )
  ).flat();
}
