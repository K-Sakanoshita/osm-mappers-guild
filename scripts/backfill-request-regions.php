<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli' || $argc !== 2) {
    fwrite(STDERR, "Usage: php scripts/backfill-request-regions.php /path/to/api/config.php\n");
    exit(1);
}
require_once dirname(__DIR__) . '/api/request-regions.php';

$config = require $argv[1];
$db = new PDO($config['db_dsn'], $config['db_user'] ?? '', $config['db_pass'] ?? '', [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_EMULATE_PREPARES => false,
]);
$mysql = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
$list = $db->prepare("SELECT id FROM requests WHERE id > ? AND area_geojson <> 'null' ORDER BY id LIMIT 100");
$get = $db->prepare('SELECT area_geojson FROM requests WHERE id = ?' . ($mysql ? ' FOR UPDATE' : ''));
$last = 0;
$counts = ['japan' => 0, 'overseas' => 0, 'unclassified' => 0];
try {
    while (true) {
        $list->execute([$last]);
        $ids = $list->fetchAll(PDO::FETCH_COLUMN);
        if (!$ids) break;
        foreach ($ids as $id) {
            $db->beginTransaction();
            $get->execute([$id]);
            $json = $get->fetchColumn();
            $get->closeCursor();
            if ($json !== false && $json !== 'null') {
                $area = json_decode($json, true, 512, JSON_THROW_ON_ERROR);
                $codes = classify_request_regions($area);
                replace_request_regions($db, (int)$id, $codes);
                $counts[array_key_exists($codes[0], $counts) ? $codes[0] : 'japan']++;
            }
            $db->commit();
            $last = $id;
        }
    }
} catch (Throwable $e) {
    if ($db->inTransaction()) $db->rollBack();
    fwrite(STDERR, "Stopped after request $last: " . $e->getMessage() . "\n");
    exit(1);
}
echo json_encode($counts, JSON_THROW_ON_ERROR) . PHP_EOL;
