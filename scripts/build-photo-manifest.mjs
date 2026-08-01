import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
const privateManifestPath = resolve(root, 'work/manifests/google-photos.json');
const publicManifestPath = resolve(root, 'public/data/photos.json');
const excludedPhotoFilenames = new Set([
  'IMG_0194.HEIC',
  'IMG_0197.HEIC',
  'IMG_0203.HEIC',
  'IMG_0205.HEIC',
  'IMG_0749.HEIC',
]);

const privatePhotoSchema = z.object({
  filename: z.string().min(1),
  capture_time: z.iso.datetime({ offset: true }),
  lat: z.number().min(-90).max(90).nullable(),
  lon: z.number().min(-180).max(180).nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  media_type: z.enum(['image', 'video']),
  orientation: z.enum(['square', 'landscape', 'portrait']).nullable(),
  thumbnail_path: z.string().startsWith('/photos/thumbs/').nullable(),
  spotlight_path: z.string().startsWith('/photos/spotlight/').nullable(),
});

const privateManifestSchema = z.object({
  media: z.array(privatePhotoSchema),
});

const publicPhotoSchema = z.object({
  id: z.string().min(1),
  capture_date: z.iso.date(),
  capture_time: z.iso.datetime(),
  lat: z.number().min(-90).max(90).nullable(),
  lon: z.number().min(-180).max(180).nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  media_type: z.enum(['image', 'video']),
  orientation: z.enum(['square', 'landscape', 'portrait']).nullable(),
  thumbnail_path: z.string().startsWith('/photos/thumbs/'),
  spotlight_path: z.string().startsWith('/photos/spotlight/'),
});

const publicManifestSchema = z.object({
  generated_at: z.iso.datetime(),
  media: z.array(publicPhotoSchema),
});

try {
  await access(privateManifestPath);
} catch {
  const existing = publicManifestSchema.parse(JSON.parse(await readFile(publicManifestPath, 'utf8')));
  console.log(`Validated committed photo manifest (${existing.media.length} web derivatives).`);
  process.exit(0);
}

const privateManifest = privateManifestSchema.parse(JSON.parse(await readFile(privateManifestPath, 'utf8')));
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Pacific/Auckland',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const imageStems = new Set(
  privateManifest.media
    .filter((photo) => photo.media_type === 'image')
    .map((photo) => basename(photo.filename, extname(photo.filename)).toLowerCase()),
);
const livePhotoCompanions = privateManifest.media.filter((photo) => {
  const stem = basename(photo.filename, extname(photo.filename)).toLowerCase();
  return photo.media_type === 'video' && imageStems.has(stem);
});
const excludedPhotos = privateManifest.media.filter((photo) => excludedPhotoFilenames.has(photo.filename));

const media = privateManifest.media.flatMap((photo) => {
  if (!photo.thumbnail_path || !photo.spotlight_path) return [];
  if (excludedPhotoFilenames.has(photo.filename)) return [];
  const stem = basename(photo.filename, extname(photo.filename)).toLowerCase();
  if (photo.media_type === 'video' && imageStems.has(stem)) return [];
  const id = basename(photo.thumbnail_path, '.webp');
  return [
    publicPhotoSchema.parse({
      id,
      capture_date: dateFormatter.format(new Date(photo.capture_time)),
      capture_time: new Date(photo.capture_time).toISOString(),
      lat: photo.lat,
      lon: photo.lon,
      width: photo.width,
      height: photo.height,
      media_type: photo.media_type,
      orientation: photo.orientation,
      thumbnail_path: photo.thumbnail_path,
      spotlight_path: photo.spotlight_path,
    }),
  ];
});

const payload = publicManifestSchema.parse({ generated_at: new Date().toISOString(), media });
await mkdir(resolve(publicManifestPath, '..'), { recursive: true });
await writeFile(publicManifestPath, `${JSON.stringify(payload)}\n`);
const publicRoot = resolve(root, 'public');
await Promise.all(
  [...livePhotoCompanions, ...excludedPhotos].flatMap((photo) =>
    [photo.thumbnail_path, photo.spotlight_path].flatMap((publicPath) => {
      if (!publicPath) return [];
      const derivativePath = resolve(publicRoot, publicPath.slice(1));
      if (!derivativePath.startsWith(`${resolve(publicRoot, 'photos')}/`))
        throw new Error(`Refusing to prune a path outside public photos: ${derivativePath}`);
      return [rm(derivativePath, { force: true })];
    }),
  ),
);
console.log(
  `Built public photo manifest (${media.length} web derivatives; omitted ${livePhotoCompanions.length} Live Photo video companions and ${excludedPhotos.length} excluded photos).`,
);
