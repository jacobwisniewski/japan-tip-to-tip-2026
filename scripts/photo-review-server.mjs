import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const interfaceDirectory = resolve(root, 'tools/photo-review');
const publicDirectory = resolve(root, 'public');
const photoManifestPath = resolve(publicDirectory, 'data/photos.json');
const reviewManifestPath = resolve(root, 'work/manifests/photo-review.json');
const host = '127.0.0.1';
const port = Number(process.env.PHOTO_REVIEW_PORT ?? 4179);
const photoManifest = JSON.parse(await readFile(photoManifestPath, 'utf8'));
const validPhotoIds = new Set(photoManifest.media.map(({ id }) => id));

await mkdir(resolve(reviewManifestPath, '..'), { recursive: true });

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${host}:${port}`);
    if (request.method === 'GET' && url.pathname === '/api/photos') {
      const review = await readReviewManifest();
      return sendJson(response, 200, { photos: photoManifest.media, decisions: review.decisions });
    }
    if (request.method === 'POST' && url.pathname === '/api/decision') {
      const body = JSON.parse(await readBody(request));
      if (!validPhotoIds.has(body.id)) return sendJson(response, 400, { error: 'Unknown photo.' });
      if (!['keep', 'delete', 'unreviewed'].includes(body.decision)) {
        return sendJson(response, 400, { error: 'Unknown decision.' });
      }
      const review = await readReviewManifest();
      if (body.decision === 'unreviewed') delete review.decisions[body.id];
      else review.decisions[body.id] = body.decision;
      await saveReviewManifest(review.decisions);
      return sendJson(response, 200, { saved: true });
    }

    const localPath =
      url.pathname === '/'
        ? resolve(interfaceDirectory, 'index.html')
        : url.pathname === '/app.js'
          ? resolve(interfaceDirectory, 'app.js')
          : url.pathname === '/style.css'
            ? resolve(interfaceDirectory, 'style.css')
            : url.pathname.startsWith('/photos/')
              ? resolve(publicDirectory, `.${url.pathname}`)
              : null;
    if (!localPath || (!localPath.startsWith(interfaceDirectory) && !localPath.startsWith(publicDirectory))) {
      response.writeHead(404).end('Not found');
      return;
    }
    const bytes = await readFile(localPath);
    response.writeHead(200, {
      'Cache-Control': url.pathname.startsWith('/photos/') ? 'public, max-age=3600' : 'no-store',
      'Content-Type': contentType(localPath),
    });
    response.end(bytes);
  } catch (error) {
    console.error(error);
    sendJson(response, 500, { error: 'Could not complete that action.' });
  }
});

server.listen(port, host, () => {
  console.log(`Photo review is ready at http://${host}:${port}`);
  console.log(`Selections are saved to ${reviewManifestPath}`);
});

async function readReviewManifest() {
  try {
    const parsed = JSON.parse(await readFile(reviewManifestPath, 'utf8'));
    return { decisions: parsed.decisions ?? {} };
  } catch (error) {
    if (error?.code === 'ENOENT') return { decisions: {} };
    throw error;
  }
}

async function saveReviewManifest(decisions) {
  const deletions = Object.entries(decisions)
    .filter(([, decision]) => decision === 'delete')
    .map(([id]) => id);
  const temporaryPath = `${reviewManifestPath}.tmp`;
  await writeFile(
    temporaryPath,
    `${JSON.stringify({ updated_at: new Date().toISOString(), decisions, deletions }, null, 2)}\n`,
  );
  await rename(temporaryPath, reviewManifestPath);
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 10_000) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function contentType(path) {
  return (
    {
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.webp': 'image/webp',
    }[extname(path)] ?? 'application/octet-stream'
  );
}
