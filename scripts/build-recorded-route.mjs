import { access, readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Decoder, Stream } from '@garmin/fitsdk';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '..');
const manifestPath = resolve(root, 'work/manifests/japan-2026-activities.json');
const activityContextPath = resolve(root, 'data/activity-context.json');
const activityRoot = resolve(root, 'work/incoming/strava/archive/activities');
const output = resolve(root, 'public/data/recorded-route.geojson');
const semicirclesToDegrees = 180 / 2 ** 31;
const simplifyToleranceMetres = 12;
const elevationSampleCount = 96;
const activityManifestSchema = z.object({
  activity_count: z.literal(31),
  activities: z
    .array(
      z.object({
        activity_id: z.string().min(1),
        date: z.iso.date(),
        title: z.string().min(1),
        distance_m: z.number().positive(),
        elevation_gain_m: z.number().nonnegative(),
        file_path: z.string().min(1),
        canonical_strava_url: z.url().refine((value) => new URL(value).hostname === 'www.strava.com'),
      }),
    )
    .length(31),
});
const activityContextSchema = z.record(
  z.string(),
  z.object({ from: z.string().min(1), to: z.string().min(1) }),
);

try {
  await Promise.all([access(manifestPath), access(activityRoot), access(activityContextPath)]);
} catch {
  const existing = JSON.parse(await readFile(output, 'utf8'));
  const metadata = existing.metadata ?? {};
  if (
    existing.features?.length !== 29 ||
    metadata.distanceKm !== 3173.83 ||
    metadata.elevationGainM !== 28149 ||
    metadata.scope !== 'tip-to-tip-japan' ||
    existing.features.some((feature) => !Array.isArray(feature.properties?.elevation_profile))
  ) {
    throw new Error(
      'Private Strava inputs are unavailable and the committed recorded route failed validation.',
    );
  }
  console.log('Validated committed recorded route (29 stages, 3,173.83 km / 28,149 m).');
  process.exit(0);
}

const radians = (value) => (value * Math.PI) / 180;
const haversineKm = (a, b) => {
  const dLat = radians(b[1] - a[1]);
  const dLon = radians(b[0] - a[0]);
  const lat1 = radians(a[1]);
  const lat2 = radians(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

const pointSegmentDistanceSquared = (point, start, finish) => {
  const latitude = radians((start[1] + finish[1]) / 2);
  const project = ([lon, lat]) => [lon * 111_320 * Math.cos(latitude), lat * 110_540];
  const [px, py] = project(point);
  const [ax, ay] = project(start);
  const [bx, by] = project(finish);
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0 && dy === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx ** 2 + dy ** 2)));
  return (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2;
};

const simplify = (points, toleranceMetres) => {
  if (points.length <= 2) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const toleranceSquared = toleranceMetres ** 2;

  while (stack.length) {
    const [start, finish] = stack.pop();
    let furthestIndex = -1;
    let furthestDistance = toleranceSquared;
    for (let index = start + 1; index < finish; index += 1) {
      const distanceSquared = pointSegmentDistanceSquared(points[index], points[start], points[finish]);
      if (distanceSquared > furthestDistance) {
        furthestDistance = distanceSquared;
        furthestIndex = index;
      }
    }
    if (furthestIndex !== -1) {
      keep[furthestIndex] = 1;
      stack.push([start, furthestIndex], [furthestIndex, finish]);
    }
  }
  return points.filter((_, index) => keep[index]);
};

const splitTrack = (records) => {
  const lines = [[]];
  let previous;
  for (const record of records) {
    if (previous) {
      const gapMinutes =
        record.timestamp && previous.timestamp
          ? (record.timestamp.getTime() - previous.timestamp.getTime()) / 60_000
          : 0;
      const gapKm = haversineKm(previous.coordinate, record.coordinate);
      if (gapKm > 5 || (gapMinutes > 45 && gapKm > 0.5)) lines.push([]);
    }
    const current = lines.at(-1);
    if (
      !current.length ||
      current.at(-1)[0] !== record.coordinate[0] ||
      current.at(-1)[1] !== record.coordinate[1]
    ) {
      current.push(record.coordinate);
    }
    previous = record;
  }
  return lines.filter((line) => line.length > 1).map((line) => simplify(line, simplifyToleranceMetres));
};

const buildElevationProfile = (records, activityDistanceKm) => {
  const points = [];
  let calculatedDistanceKm = 0;
  let previous;

  for (const record of records) {
    if (previous) {
      const stepKm = haversineKm(previous.coordinate, record.coordinate);
      if (stepKm < 5) calculatedDistanceKm += stepKm;
    }
    const distanceKm = Number.isFinite(record.distance) ? record.distance / 1000 : calculatedDistanceKm;
    if (Number.isFinite(record.elevation) && Number.isFinite(distanceKm)) {
      points.push({ distanceKm, elevationM: record.elevation, coordinate: record.coordinate });
    }
    previous = record;
  }

  if (!points.length) return { profile: [], minimum: null, maximum: null };
  const recordedDistanceKm = points.at(-1).distanceKm || calculatedDistanceKm || activityDistanceKm;
  const scale = recordedDistanceKm > 0 ? activityDistanceKm / recordedDistanceKm : 1;
  const targetCount = Math.min(elevationSampleCount, points.length);
  const sampled = Array.from({ length: targetCount }, (_, index) => {
    const sourceIndex = targetCount === 1 ? 0 : Math.round((index / (targetCount - 1)) * (points.length - 1));
    const point = points[sourceIndex];
    return [
      Number((point.distanceKm * scale).toFixed(2)),
      Math.round(point.elevationM),
      Number(point.coordinate[0].toFixed(6)),
      Number(point.coordinate[1].toFixed(6)),
    ];
  }).filter(
    (point, index, array) =>
      index === 0 || point[0] !== array[index - 1][0] || point[1] !== array[index - 1][1],
  );
  const elevations = points.map((point) => point.elevationM);
  return {
    profile: sampled,
    minimum: Math.round(Math.min(...elevations)),
    maximum: Math.round(Math.max(...elevations)),
  };
};

const buildTrack = (records, activityDistanceKm) => ({
  lines: splitTrack(records),
  elevation: buildElevationProfile(records, activityDistanceKm),
  started: records.find((record) => record.timestamp instanceof Date)?.timestamp ?? null,
});

const toJapanDate = (date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

const decodeFit = async (path, activityDistanceKm) => {
  const compressed = await readFile(path);
  const bytes = path.endsWith('.gz') ? gunzipSync(compressed) : compressed;
  const decoder = new Decoder(Stream.fromBuffer(bytes));
  if (!decoder.isFIT()) throw new Error(`${path} is not a FIT file.`);
  const { messages, errors } = decoder.read({ mergeHeartRates: false });
  if (errors.length) throw new Error(`Could not decode ${path}: ${errors.join('; ')}`);
  const records = (messages.recordMesgs ?? [])
    .filter(({ positionLat, positionLong }) => Number.isFinite(positionLat) && Number.isFinite(positionLong))
    .map(({ positionLat, positionLong, timestamp, distance, enhancedAltitude, altitude }) => ({
      coordinate: [positionLong * semicirclesToDegrees, positionLat * semicirclesToDegrees],
      timestamp,
      distance,
      elevation: Number.isFinite(enhancedAltitude) ? enhancedAltitude : altitude,
    }));
  return buildTrack(records, activityDistanceKm);
};

const decodeGpx = async (path, activityDistanceKm) => {
  const compressed = await readFile(path);
  const xml = (path.endsWith('.gz') ? gunzipSync(compressed) : compressed).toString('utf8');
  const segments = [...xml.matchAll(/<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/gi)].map((match) => match[1]);
  const records = segments.flatMap((segment) =>
    [
      ...segment.matchAll(
        /<trkpt\b[^>]*lat=["']([^"']+)["'][^>]*lon=["']([^"']+)["'][^>]*>([\s\S]*?)<\/trkpt>/gi,
      ),
    ]
      .map((match) => ({
        coordinate: [Number(match[2]), Number(match[1])],
        elevation: Number(/<ele>([^<]+)<\/ele>/i.exec(match[3])?.[1]),
        timestamp: new Date(/<time>([^<]+)<\/time>/i.exec(match[3])?.[1] ?? 0),
      }))
      .filter(({ coordinate }) => coordinate.every(Number.isFinite)),
  );
  return buildTrack(records, activityDistanceKm);
};

const decodeTcx = async (path, activityDistanceKm) => {
  const compressed = await readFile(path);
  const xml = (path.endsWith('.gz') ? gunzipSync(compressed) : compressed).toString('utf8');
  const records = [...xml.matchAll(/<Track\b[^>]*>([\s\S]*?)<\/Track>/gi)].flatMap((track) => {
    return [...track[1].matchAll(/<Trackpoint\b[^>]*>([\s\S]*?)<\/Trackpoint>/gi)].flatMap((point) => {
      const lat = Number(/<LatitudeDegrees>([^<]+)<\/LatitudeDegrees>/i.exec(point[1])?.[1]);
      const lon = Number(/<LongitudeDegrees>([^<]+)<\/LongitudeDegrees>/i.exec(point[1])?.[1]);
      return Number.isFinite(lon) && Number.isFinite(lat)
        ? [
            {
              coordinate: [lon, lat],
              elevation: Number(/<AltitudeMeters>([^<]+)<\/AltitudeMeters>/i.exec(point[1])?.[1]),
              distance: Number(/<DistanceMeters>([^<]+)<\/DistanceMeters>/i.exec(point[1])?.[1]),
              timestamp: new Date(/<Time>([^<]+)<\/Time>/i.exec(point[1])?.[1] ?? 0),
            },
          ]
        : [];
    });
  });
  return buildTrack(records, activityDistanceKm);
};

const decodeTrack = async (path, activityDistanceKm) => {
  const uncompressedPath = path.endsWith('.gz') ? path.slice(0, -3) : path;
  switch (extname(uncompressedPath).toLowerCase()) {
    case '.fit':
      return decodeFit(path, activityDistanceKm);
    case '.gpx':
      return decodeGpx(path, activityDistanceKm);
    case '.tcx':
      return decodeTcx(path, activityDistanceKm);
    default:
      throw new Error(`Unsupported activity file: ${path}`);
  }
};

const manifest = activityManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
const activityContext = activityContextSchema.parse(JSON.parse(await readFile(activityContextPath, 'utf8')));
if (Object.keys(activityContext).length !== manifest.activities.length) {
  throw new Error('Every recorded activity must have one contextual start/finish label.');
}

const sourceFeatures = [];
let publicPointCount = 0;
for (const activity of manifest.activities) {
  const context = activityContext[activity.activity_id];
  if (!context) throw new Error(`Missing contextual title for activity ${activity.activity_id}.`);
  const sourcePath = resolve(root, activity.file_path);
  if (!sourcePath.startsWith(`${activityRoot}/`))
    throw new Error(`Activity source escaped the private activity folder: ${sourcePath}`);
  const activityDistanceKm = activity.distance_m / 1000;
  const { lines, elevation, started } = await decodeTrack(sourcePath, activityDistanceKm);
  if (!lines.length) throw new Error(`No usable GPS coordinates in activity ${activity.activity_id}.`);
  publicPointCount += lines.reduce((sum, line) => sum + line.length, 0);
  sourceFeatures.push({
    type: 'Feature',
    id: activity.activity_id,
    properties: {
      activity_id: activity.activity_id,
      date: started ? toJapanDate(started) : activity.date,
      title: `${context.from} → ${context.to}`,
      distance_km: Number((activity.distance_m / 1000).toFixed(2)),
      elevation_gain_m: activity.elevation_gain_m,
      min_elevation_m: elevation.minimum,
      max_elevation_m: elevation.maximum,
      elevation_profile: elevation.profile,
      canonical_strava_url: activity.canonical_strava_url,
      source_activity_ids: [activity.activity_id],
      canonical_strava_urls: [activity.canonical_strava_url],
    },
    geometry: { type: 'MultiLineString', coordinates: lines },
  });
}

const combinedStartId = '18379909592';
const combinedDaytimeId = '18383078827';
const combinedNighttimeId = '18385321821';
const startFeature = sourceFeatures.find((feature) => feature.properties.activity_id === combinedStartId);
const daytimeFeature = sourceFeatures.find((feature) => feature.properties.activity_id === combinedDaytimeId);
const nighttimeFeature = sourceFeatures.find(
  (feature) => feature.properties.activity_id === combinedNighttimeId,
);
if (!startFeature || !daytimeFeature || !nighttimeFeature) {
  throw new Error('Could not find all three May 5 recordings to combine.');
}
const combinedDistanceKm = Number(
  (
    startFeature.properties.distance_km +
    daytimeFeature.properties.distance_km +
    nighttimeFeature.properties.distance_km
  ).toFixed(2),
);
const shiftedDaytimeElevation = daytimeFeature.properties.elevation_profile.map(
  ([distance, elevation, lon, lat]) => [
    Number((distance + startFeature.properties.distance_km).toFixed(2)),
    elevation,
    lon,
    lat,
  ],
);
const shiftedNighttimeElevation = nighttimeFeature.properties.elevation_profile.map(
  ([distance, elevation, lon, lat]) => [
    Number(
      (distance + startFeature.properties.distance_km + daytimeFeature.properties.distance_km).toFixed(2),
    ),
    elevation,
    lon,
    lat,
  ],
);
const combinedMayFiveFeature = {
  ...startFeature,
  properties: {
    ...startFeature.properties,
    title: `${activityContext[combinedStartId].from} → ${activityContext[combinedNighttimeId].to}`,
    distance_km: combinedDistanceKm,
    elevation_gain_m:
      startFeature.properties.elevation_gain_m +
      daytimeFeature.properties.elevation_gain_m +
      nighttimeFeature.properties.elevation_gain_m,
    min_elevation_m: Math.min(
      startFeature.properties.min_elevation_m,
      daytimeFeature.properties.min_elevation_m,
      nighttimeFeature.properties.min_elevation_m,
    ),
    max_elevation_m: Math.max(
      startFeature.properties.max_elevation_m,
      daytimeFeature.properties.max_elevation_m,
      nighttimeFeature.properties.max_elevation_m,
    ),
    elevation_profile: [
      ...startFeature.properties.elevation_profile,
      ...shiftedDaytimeElevation.slice(1),
      ...shiftedNighttimeElevation.slice(1),
    ],
    source_activity_ids: [combinedStartId, combinedDaytimeId, combinedNighttimeId],
    canonical_strava_urls: [
      startFeature.properties.canonical_strava_url,
      daytimeFeature.properties.canonical_strava_url,
      nighttimeFeature.properties.canonical_strava_url,
    ],
  },
  geometry: {
    ...startFeature.geometry,
    coordinates: [
      ...startFeature.geometry.coordinates,
      ...daytimeFeature.geometry.coordinates,
      ...nighttimeFeature.geometry.coordinates,
    ],
  },
};
const features = sourceFeatures.flatMap((feature) => {
  if (feature.properties.activity_id === combinedStartId) return [combinedMayFiveFeature];
  if ([combinedDaytimeId, combinedNighttimeId].includes(feature.properties.activity_id)) return [];
  return [feature];
});

const coordinates = features.flatMap((feature) => feature.geometry.coordinates.flat());
const longitudes = coordinates.map(([lon]) => lon);
const latitudes = coordinates.map(([, lat]) => lat);
const distanceKm = Number(
  (manifest.activities.reduce((sum, activity) => sum + activity.distance_m, 0) / 1000).toFixed(2),
);
const elevationGainM = manifest.activities.reduce((sum, activity) => sum + activity.elevation_gain_m, 0);
if (distanceKm !== 3173.83 || elevationGainM !== 28149) {
  throw new Error(`Manifest totals changed unexpectedly (${distanceKm} km / ${elevationGainM} m).`);
}

const payload = {
  type: 'FeatureCollection',
  metadata: {
    title: 'Japan — recorded tip-to-tip ride',
    routeKind: 'recorded',
    scope: 'tip-to-tip-japan',
    start: 'Cape Sata, Kyushu',
    finish: 'Cape Soya, Hokkaido',
    started: features[0].properties.date,
    finished: features.at(-1).properties.date,
    activityCount: features.length,
    distanceKm,
    elevationGainM,
    source: 'Jacob Wisniewski / Strava activity recordings, May–June 2026',
    bbox: [Math.min(...longitudes), Math.min(...latitudes), Math.max(...longitudes), Math.max(...latitudes)],
  },
  features,
};

await mkdir(resolve(root, 'public/data'), { recursive: true });
await writeFile(output, `${JSON.stringify(payload)}\n`);
console.log(
  `Built ${features.length} recorded activities (${distanceKm.toLocaleString()} km / ${elevationGainM.toLocaleString()} m, ${publicPointCount.toLocaleString()} public points).`,
);
