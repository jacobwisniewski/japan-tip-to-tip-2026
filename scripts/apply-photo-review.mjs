import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const publicRoot = resolve(root, 'public');
const photoManifestPath = resolve(publicRoot, 'data/photos.json');
const reviewManifestPath = resolve(root, 'work/manifests/photo-review.json');
const manifest = JSON.parse(await readFile(photoManifestPath, 'utf8'));
const review = JSON.parse(await readFile(reviewManifestPath, 'utf8'));
const deletionIds = new Set(review.deletions ?? []);
const removed = manifest.media.filter(({ id }) => deletionIds.has(id));
const retained = manifest.media.filter(({ id }) => !deletionIds.has(id));

for (const photo of removed) {
  for (const publicPath of [photo.thumbnail_path, photo.spotlight_path]) {
    const derivativePath = resolve(publicRoot, publicPath.slice(1));
    if (!derivativePath.startsWith(`${resolve(publicRoot, 'photos')}/`)) {
      throw new Error(`Refusing to remove a path outside public photos: ${derivativePath}`);
    }
    await rm(derivativePath, { force: true });
  }
}

await writeFile(
  photoManifestPath,
  `${JSON.stringify({ generated_at: new Date().toISOString(), media: retained })}\n`,
);
await writeFile(
  reviewManifestPath,
  `${JSON.stringify({ ...review, applied_at: new Date().toISOString() }, null, 2)}\n`,
);

console.log(
  `Applied photo review: removed ${removed.length} public photos and retained ${retained.length}. Camera originals were not changed.`,
);
