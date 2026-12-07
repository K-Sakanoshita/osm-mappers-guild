#!/usr/bin/env python3
"""Index the pinned GeoJSON sources described in docs/REGIONS.md."""
import argparse
import gzip
import json
from pathlib import Path


def polygons(feature):
    geometry = feature["geometry"]
    if geometry["type"] == "Polygon":
        return [geometry["coordinates"]]
    if geometry["type"] == "MultiPolygon":
        return geometry["coordinates"]
    raise ValueError(f"Unexpected geometry: {geometry['type']}")


def write_polygons(output, code, shapes):
    bounds = []
    with (output / f"{code}.jsonl.gz").open("wb") as handle:
        with gzip.GzipFile(fileobj=handle, mode="wb", filename="", mtime=0) as stream:
            for polygon in shapes:
                rings = [[[round(x, 7), round(y, 7)] for x, y in ring] for ring in polygon]
                xs, ys = zip(*rings[0])
                bbox = [min(xs), min(ys), max(xs), max(ys)]
                bounds.append(bbox)
                line = json.dumps(rings, separators=(",", ":"))
                stream.write((json.dumps(bbox, separators=(",", ":")) + "\t" + line + "\n").encode())
    return [min(b[0] for b in bounds), min(b[1] for b in bounds),
            max(b[2] for b in bounds), max(b[3] for b in bounds)]


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("japan", type=Path)
parser.add_argument("world", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
prefectures = {}
for feature in json.loads(args.japan.read_bytes())["features"]:
    prefix, code = feature["properties"]["shapeISO"].split("-")
    if prefix != "JP" or code in prefectures:
        raise ValueError(f"Unexpected or duplicate prefecture: {prefix}-{code}")
    prefectures[code] = polygons(feature)
if set(prefectures) != {f"{number:02}" for number in range(1, 48)}:
    raise ValueError("Expected precisely the 47 prefectures")

args.output.mkdir(parents=True, exist_ok=True)
index = {code: write_polygons(args.output, code, shapes)
         for code, shapes in sorted(prefectures.items())}
foreign = (polygon for feature in json.loads(args.world.read_bytes())["features"]
           if feature["properties"]["ADM0_A3"] != "JPN" for polygon in polygons(feature))
index["overseas"] = write_polygons(args.output, "overseas", foreign)
(args.output / "index.json").write_text(json.dumps(index, indent=2) + "\n")
