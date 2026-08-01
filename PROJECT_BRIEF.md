# Japan, tip to tip — project brief

## Journey scope

Jacob cycled Japan from Cape Sata in Kyushu to Cape Soya in Hokkaido during May and June 2026. The recorded experience contains 31 Strava activities over the journey, including short approach, night, and aftermath rides. The application is deployed independently at `japan.jacobwisniewski.dev`.

## Visual direction

The interface should feel like a contemporary Japanese travel journal: warm washi-toned paper, sumi-like ink, restrained vermilion accents, square photographic frames, and precise editorial typography. Avoid decorative clichés, faux brush lettering, and overuse of Japanese motifs. The route and photographs remain the focus.

## Photo placement

Camera photographs do not need embedded GPS coordinates. Their EXIF capture time is aligned to the timestamped FIT activity tracks in Japan Standard Time. A configurable clock offset corrects camera drift. Photos taken while riding are interpolated along the matching track; off-bike photos are assigned to the closest route endpoint on the same date and flagged with lower placement confidence. Originals remain private and only WebP derivatives are published.

## Interaction

Selecting a ride opens the same non-modal detail drawer and elevation profile interaction as the Te Araroa application. Multiple recordings on a single date remain separate ride segments. Photo thumbnails open into a full-screen journey lightbox.
