import { readdir, rename, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
const spotlightDirectory = resolve(root, 'public/photos/spotlight');
const fileNameSchema = z.string().regex(/^[a-z0-9-]+\.webp$/);
const fileNames = z.array(fileNameSchema).parse(await readdir(spotlightDirectory));
const concurrency = 6;
let beforeBytes = 0;
let afterBytes = 0;

for (let start = 0; start < fileNames.length; start += concurrency) {
  const batch = fileNames.slice(start, start + concurrency);
  const sizes = await Promise.all(
    batch.map(async (fileName) => {
      const sourcePath = join(spotlightDirectory, fileName);
      const temporaryPath = `${sourcePath}.optimized`;
      const before = (await stat(sourcePath)).size;
      await sharp(sourcePath)
        .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78, effort: 5 })
        .toFile(temporaryPath);
      await rename(temporaryPath, sourcePath);
      const after = (await stat(sourcePath)).size;
      return { before, after };
    }),
  );
  beforeBytes += sizes.reduce((total, size) => total + size.before, 0);
  afterBytes += sizes.reduce((total, size) => total + size.after, 0);
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
console.log(
  `Optimized ${fileNames.length} spotlight images (${megabytes(beforeBytes)} → ${megabytes(afterBytes)}).`,
);
