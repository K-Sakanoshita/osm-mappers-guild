<?php
declare(strict_types=1);

function region_bounds_intersect(array $a, array $b): bool
{
    return $a[0] <= $b[2] && $a[2] >= $b[0] && $a[1] <= $b[3] && $a[3] >= $b[1];
}

/** Clip a segment against the closed rectangle, including touches. */
function region_segment_intersects(array $a, array $b, array $rect): bool
{
    $first = 0.0;
    $last = 1.0;
    for ($axis = 0; $axis < 2; $axis++) {
        $start = $a[$axis];
        $end = $b[$axis];
        $low = $rect[$axis];
        $high = $rect[$axis + 2];
        if (max($start, $end) < $low || min($start, $end) > $high) return false;
        if ($start == $end) continue;
        $enter = ($low - $start) / ($end - $start);
        $leave = ($high - $start) / ($end - $start);
        $first = max($first, min($enter, $leave));
        $last = min($last, max($enter, $leave));
        if ($first > $last) return false;
    }
    return true;
}

function region_polygon_intersects(array $rings, array $rect): bool
{
    [$x, $y] = $rect;
    $filled = false;
    foreach ($rings as $ring) {
        $inside = false;
        $a = end($ring);
        foreach ($ring as $b) {
            if (region_segment_intersects($a, $b, $rect)) return true;
            if (($a[1] > $y) !== ($b[1] > $y)
                && $x < ($b[0] - $a[0]) * ($y - $a[1]) / ($b[1] - $a[1]) + $a[0]) {
                $inside = !$inside;
            }
            $a = $b;
        }
        // Crossing a hole toggles containment. With no edge hit the whole
        // rectangle is on the same side as this corner.
        if ($inside) $filled = !$filled;
    }
    return $filled;
}

function region_file_intersects(string $filename, array $rect): bool
{
    $stream = gzopen($filename, 'rb');
    if (!$stream) throw new RuntimeException('Cannot open region boundaries');
    try {
        while (($line = gzgets($stream)) !== false) {
            [$bounds, $rings] = explode("\t", $line, 2);
            if (region_bounds_intersect(json_decode($bounds, true, 512, JSON_THROW_ON_ERROR), $rect)
                && region_polygon_intersects(json_decode($rings, true, 512, JSON_THROW_ON_ERROR), $rect)) {
                return true;
            }
        }
        if (!gzeof($stream)) throw new RuntimeException('Cannot read region boundaries');
        return false;
    } finally {
        gzclose($stream);
    }
}

/** Return ISO 3166-2 suffixes, overseas, or unclassified for a located request. */
function classify_request_regions(array $area): array
{
    static $index = null;
    $directory = __DIR__ . '/region-data';
    if ($index === null) {
        $manifest = file_get_contents("$directory/index.json");
        if ($manifest === false) throw new RuntimeException('Region boundaries are unavailable');
        $data = json_decode($manifest, true, 512, JSON_THROW_ON_ERROR);
        $required = array_map(fn($n) => sprintf('%02d', $n), range(1, 47));
        $required[] = 'overseas';
        foreach ($required as $code) {
            if (!isset($data[$code]) || !is_readable("$directory/$code.jsonl.gz")) {
                throw new RuntimeException("Missing region boundaries: $code");
            }
        }
        $index = $data;
    }
    $xs = array_column($area['coordinates'][0], 0);
    $ys = array_column($area['coordinates'][0], 1);
    $rect = [min($xs), min($ys), max($xs), max($ys)];
    $codes = [];
    foreach ($index as $code => $bounds) {
        if ($code === 'overseas') continue;
        if (region_bounds_intersect($bounds, $rect) && region_file_intersects("$directory/$code.jsonl.gz", $rect)) {
            $codes[] = (string)$code;
        }
    }
    if ($codes) return $codes;
    return [region_file_intersects("$directory/overseas.jsonl.gz", $rect) ? 'overseas' : 'unclassified'];
}

function replace_request_regions(PDO $db, int $id, array $codes): void
{
    $db->prepare('DELETE FROM request_regions WHERE request_id = ?')->execute([$id]);
    $insert = $db->prepare('INSERT INTO request_regions (request_id, region_code) VALUES (?, ?)');
    foreach ($codes as $code) $insert->execute([$id, $code]);
}
