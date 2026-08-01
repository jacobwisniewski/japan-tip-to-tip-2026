#!/usr/bin/env python3
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import ExifTags, Image


root = Path(sys.argv[1]).resolve()
extensions = {'.avif', '.heic', '.heif', '.jpeg', '.jpg', '.png', '.tif', '.tiff', '.webp'}
result = {}


def rational(value):
    return float(value)


def coordinate(values, reference):
    degrees, minutes, seconds = [rational(value) for value in values]
    coordinate_value = degrees + minutes / 60 + seconds / 3600
    return -coordinate_value if reference in {'S', 'W'} else coordinate_value


def capture_time(exif):
    values = {ExifTags.TAGS.get(key, key): value for key, value in exif.items()}
    raw = values.get('DateTimeOriginal') or values.get('DateTimeDigitized') or values.get('DateTime')
    if not raw:
        return None
    local = datetime.strptime(raw, '%Y:%m:%d %H:%M:%S')
    explicit_offset = values.get('OffsetTimeOriginal') or values.get('OffsetTimeDigitized') or values.get('OffsetTime')
    if explicit_offset:
        sign = 1 if explicit_offset.startswith('+') else -1
        hours, minutes = map(int, explicit_offset[1:].split(':'))
        offset = timezone(sign * timedelta(hours=hours, minutes=minutes))
    else:
        # New Zealand daylight saving ended at 03:00 local time on 2 April 2023.
        offset = timezone(timedelta(hours=12 if local >= datetime(2023, 4, 2, 3, 0, 0) else 13))
    return local.replace(tzinfo=offset).isoformat()


for path in root.rglob('*'):
    if not path.is_file() or path.suffix.lower() not in extensions:
        continue
    relative_path = os.fspath(path.relative_to(root))
    try:
        with Image.open(path) as image:
            exif = image.getexif()
            gps_ifd = exif.get_ifd(34853) if 34853 in exif else {}
            lat = coordinate(gps_ifd[2], gps_ifd.get(1)) if 2 in gps_ifd and gps_ifd.get(1) else None
            lon = coordinate(gps_ifd[4], gps_ifd.get(3)) if 4 in gps_ifd and gps_ifd.get(3) else None
            result[relative_path] = {
                'capture_time': capture_time(exif),
                'lat': lat,
                'lon': lon,
                'width': image.width,
                'height': image.height,
            }
    except Exception as error:
        result[relative_path] = {'error': str(error), 'capture_time': None, 'lat': None, 'lon': None}

print(json.dumps(result, separators=(',', ':')))
