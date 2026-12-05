import { z } from 'zod';

type Coordinate = [number, number];
type ElevationPoint = [number, number, number, number];

export type Photo = {
  id: string;
  capture_date: string;
  capture_time: string;
  lat: number | null;
  lon: number | null;
  width: number | null;
  height: number | null;
  media_type: 'image' | 'video';
  orientation: 'square' | 'landscape' | 'portrait' | null;
  thumbnail_path: string;
  spotlight_path: string;
};

const coordinateLinesSchema = z.custom<Coordinate[][]>((value) => Array.isArray(value) && value.length > 0);
const elevationProfileSchema = z.custom<ElevationPoint[]>((value) => Array.isArray(value));
const photoArraySchema = z.custom<Photo[]>(
  (value) =>
    Array.isArray(value) &&
    (value.length === 0 || (typeof value[0] === 'object' && value[0] !== null && 'id' in value[0])),
);

export const activityIdSchema = z.string().regex(/^\d+$/);
export const walkDateSchema = z.iso.date();

export const activityPropertiesSchema = z.object({
  activity_id: z.string().min(1),
  date: z.string().min(1),
  title: z.string().min(1),
  distance_km: z.number().nonnegative(),
  elevation_gain_m: z.number().nonnegative(),
  min_elevation_m: z.number().nullable(),
  max_elevation_m: z.number().nullable(),
  elevation_profile: elevationProfileSchema,
  canonical_strava_url: z.string().min(1),
  source_activity_ids: z.array(z.string().min(1)).optional(),
  canonical_strava_urls: z.array(z.string().min(1)).optional(),
});

export const recordedRouteSchema = z.object({
  type: z.literal('FeatureCollection'),
  metadata: z.object({
    title: z.string(),
    routeKind: z.literal('recorded'),
    scope: z.literal('tip-to-tip-japan'),
    start: z.string(),
    finish: z.string(),
    distanceKm: z.number().positive(),
    elevationGainM: z.number().nonnegative(),
    activityCount: z.number().int().positive(),
    started: z.string().min(1),
    finished: z.string().min(1),
    source: z.string(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  }),
  features: z.array(
    z.object({
      type: z.literal('Feature'),
      id: z.union([z.string(), z.number()]),
      properties: activityPropertiesSchema,
      geometry: z.object({
        type: z.literal('MultiLineString'),
        coordinates: coordinateLinesSchema,
      }),
    }),
  ),
});

export const photoManifestSchema = z.object({
  generated_at: z.string().min(1),
  media: photoArraySchema,
});

export type Activity = z.infer<typeof activityPropertiesSchema>;
export type RecordedRoute = z.infer<typeof recordedRouteSchema>;

export async function fetchAndParse<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not load ${path}.`);
  return schema.parse(await response.json());
}
