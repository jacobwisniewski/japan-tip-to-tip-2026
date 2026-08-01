import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
const source = resolve(root, 'data/official/TeAraroaTrail_2025_26.gpx');
const output = resolve(root, 'public/data/official-route.geojson');

const xml = await readFile(source, 'utf8');
const waypointPattern = /<wpt\s+lat="([^"]+)"\s+lon="([^"]+)"[^>]*>([\s\S]*?)<\/wpt>/g;
const markerPattern = /<name>([\d,.]+)\s*km<\/name>/;

const radians = (value) => (value * Math.PI) / 180;
const distance = (a, b) => {
  const dLat = radians(b[1] - a[1]);
  const dLon = radians(b[0] - a[0]);
  const lat1 = radians(a[1]);
  const lat2 = radians(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

const rawWaypoints = [];
let waypoint;
while ((waypoint = waypointPattern.exec(xml))) {
  rawWaypoints.push({
    lat: Number(waypoint[1]),
    lon: Number(waypoint[2]),
    markerKm: Number(markerPattern.exec(waypoint[3])?.[1].replace(',', '') ?? Number.NaN),
  });
}

const waypoints = z
  .array(
    z.object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      markerKm: z.number().nonnegative(),
    }),
  )
  .min(2)
  .parse(rawWaypoints);

// The national marker sequence jumps across Cook Strait. The first point after
// that discontinuity is Ship Cove, the northern terminus of the South Island leg.
const southIslandStartIndex = waypoints.findIndex(
  (point, index) =>
    index > 0 &&
    point.lat < -41 &&
    point.lon < 174.5 &&
    distance([waypoints[index - 1].lon, waypoints[index - 1].lat], [point.lon, point.lat]) > 25,
);

if (southIslandStartIndex < 0) {
  throw new Error('Could not locate the Cook Strait boundary; refusing to build an unscoped route.');
}

const southIsland = waypoints.slice(southIslandStartIndex);
const start = southIsland[0];
const finish = southIsland.at(-1);

if (Math.abs(start.lat - -41.095) > 0.02 || Math.abs(start.lon - 174.233) > 0.02) {
  throw new Error('The scoped route does not begin at Ship Cove.');
}
if (Math.abs(finish.lat - -46.613) > 0.05 || Math.abs(finish.lon - 168.356) > 0.05) {
  throw new Error('The scoped route does not finish at Bluff.');
}

const distanceKm = Math.round(finish.markerKm - start.markerKm);
const coordinates = southIsland.map(({ lon, lat }) => [lon, lat]);

const payload = {
  type: 'FeatureCollection',
  metadata: {
    title: 'Te Araroa — South Island',
    edition: '2025–26 (v44)',
    routeKind: 'official-reference',
    scope: 'south-island-only',
    start: 'Ship Cove',
    finish: 'Bluff',
    distanceKm,
    source: 'Te Araroa Trust / Herenga ā Nuku Aotearoa',
  },
  features: [
    {
      type: 'Feature',
      properties: { kind: 'official-reference', scope: 'south-island-only' },
      geometry: { type: 'MultiLineString', coordinates: [coordinates] },
    },
  ],
};

await mkdir(resolve(root, 'public/data'), { recursive: true });
await writeFile(output, `${JSON.stringify(payload)}\n`);
console.log(`Built Ship Cove–Bluff route (${payload.metadata.distanceKm.toLocaleString()} km).`);
