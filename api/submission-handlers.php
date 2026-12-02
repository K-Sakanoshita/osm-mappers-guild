<?php

declare(strict_types=1);

function is_submission_admin(array $config, array $user): bool
{
    return in_array((int)$user['osm_user_id'], $config['submission_admin_osm_ids'] ?? [], true);
}

function submission_query(PDO $db, string $sql, array $params): PDOStatement
{
    $stmt = $db->prepare($sql);
    $stmt->execute($params);
    return $stmt;
}

function submission_payload(array $body, array $extra): array
{
    if (array_diff(array_keys($body), array_merge(['latitude', 'longitude', 'name', 'tags', 'source_info'], $extra))) {
        fail(400, '申請に指定できない項目があります');
    }
    foreach (['latitude' => 90, 'longitude' => 180] as $key => $max) {
        $value = $body[$key] ?? null;
        if ((!is_int($value) && !is_float($value)) || !is_finite((float)$value) || abs($value) > $max) {
            fail(400, '緯度または経度が不正です');
        }
    }
    if (!valid_text($body['name'] ?? null, 1, 120) || !valid_text($body['source_info'] ?? null, 1, 2000)) {
        fail(400, '施設名と情報源・確認情報を入力してください');
    }
    $tags = $body['tags'] ?? null;
    if (!is_array($tags) || count($tags) > 12 || !$tags) {
        fail(400, 'タグ候補を1〜12件指定してください');
    }
    foreach ($tags as $key => $value) {
        if (!preg_match('/\A[a-z][a-z0-9_:]{0,63}\z/', (string)$key) || !valid_text($value, 1, 120)
            || preg_match('/[\x00-\x1f\x7f]/', $value)) {
            fail(400, 'タグ候補の形式が不正です');
        }
        $tags[$key] = trim($value);
    }
    if (!array_intersect(array_keys($tags), ['amenity', 'shop', 'office', 'tourism', 'leisure', 'healthcare',
        'craft', 'historic', 'emergency', 'man_made', 'public_transport', 'railway', 'aeroway', 'building', 'sport'])) {
        fail(400, '施設種別のタグ候補を指定してください');
    }
    ksort($tags);
    return [$body['latitude'], $body['longitude'], trim($body['name']),
        json_encode($tags, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE), trim($body['source_info'])];
}

function submission_id($value): ?int
{
    if ((!is_int($value) && !is_string($value)) || !preg_match('/\A[1-9][0-9]{0,18}\z/', (string)$value)) {
        return null;
    }
    return filter_var($value, FILTER_VALIDATE_INT) ?: null;
}

function present_submission(array $row, bool $admin): array
{
    if (!$admin) {
        unset($row['user_id']);
    }
    $row['tags'] = json_decode($row['tags'], true, 512, JSON_THROW_ON_ERROR);
    foreach (['id', 'request_id', 'version', 'user_id'] as $key) {
        if (isset($row[$key])) {
            $row[$key] = (int)$row[$key];
        }
    }
    foreach (['osm_id', 'changeset_id'] as $key) {
        if (isset($row[$key])) {
            $row[$key] = (string)$row[$key];
        }
    }
    $row['latitude'] = (float)$row['latitude'];
    $row['longitude'] = (float)$row['longitude'];
    return $row;
}

function log_submission(PDO $db, int $id, int $userId, string $action, ?string $comment = null): void
{
    submission_query($db, 'INSERT INTO submission_events (submission_id, actor_user_id, action, comment, created_at)
        VALUES (?, ?, ?, ?, ?)', [$id, $userId, $action, $comment, now()]);
}

/** Serialize submissions by account, including requests from separate browser sessions. */
function lock_submission_sender(PDO $db, int $userId): void
{
    submission_query($db, 'UPDATE users SET id = id WHERE id = ?', [$userId]);
}

function enforce_submission_rate(PDO $db, int $userId): void
{
    $count = submission_query($db, "SELECT COUNT(*) FROM submission_events
        WHERE actor_user_id = ? AND action IN ('submit', 'resubmit') AND created_at >= ?",
        [$userId, date('Y-m-d H:i:s', time() - 3600)])->fetchColumn();
    if ($count >= 20) {
        $db->rollBack();
        header('Retry-After: 3600');
        fail(429, '申請が多すぎます。時間をおいて再試行してください');
    }
}

function create_submission(PDO $db, int $userId, array $config, string $origin): void
{
    $body = body_json();
    $fields = submission_payload($body, ['source_app', 'external_id', 'publish_consent']);
    $app = $body['source_app'] ?? null;
    $external = $body['external_id'] ?? null;
    if (!is_string($app) || !preg_match('/\A[a-z0-9_-]{1,64}\z/', $app)
        || $origin === '' || ($config['submission_apps'][$app]['origin'] ?? null) !== $origin) {
        fail(403, '申請元アプリが許可されていません');
    }
    if (!is_string($external) || !preg_match('/\A[A-Za-z0-9_.:-]{1,128}\z/', $external)
        || ($body['publish_consent'] ?? null) !== true) {
        fail(400, '外部識別子と公開への同意が必要です');
    }
    $db->beginTransaction();
    lock_submission_sender($db, $userId);
    $row = submission_query($db, 'SELECT * FROM submissions WHERE user_id = ? AND source_app = ? AND external_id = ?',
        [$userId, $app, $external])->fetch();
    if ($row) {
        $db->commit();
        out(['submission' => present_submission($row, false)]);
    }
    enforce_submission_rate($db, $userId);
    submission_query($db, "INSERT INTO submissions
        (user_id, source_app, external_id, latitude, longitude, name, tags, source_info, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)", [$userId, $app, $external, ...$fields, now(), now()]);
    $id = (int)$db->lastInsertId();
    log_submission($db, $id, $userId, 'submit');
    $row = submission_query($db, 'SELECT * FROM submissions WHERE id = ?', [$id])->fetch();
    $db->commit();
    out(['submission' => present_submission($row, false)], 201);
}

function publish_submission_request(PDO $db, int $owner, array $fields): int
{
    [$lat, $lon, $name, $tags] = $fields;
    $point = "https://www.openstreetmap.org/?mlat=$lat&mlon=$lon#map=19/$lat/$lon";
    $description = "施設の登録・既存地物の確認をお願いします。\n現地や利用可能な情報源で確認し、既存地物があれば重複登録を避けてください。\n"
        . "位置 $point\nタグ候補 $tags";
    $area = null;
    if (abs($lat) <= 85) {
        [$w, $s, $e, $n] = [max(-180, $lon - 0.001), max(-85, $lat - 0.001),
            min(180, $lon + 0.001), min(85, $lat + 0.001)];
        $area = ['type' => 'Polygon', 'coordinates' => [[[$w, $s], [$e, $s], [$e, $n], [$w, $n], [$w, $s]]]];
    }
    return create_mapping_request($db, $owner, $name, $description, '店舗・施設', null, $area);
}

function submission_osm_element(string $type, int $id): array
{
    [$code, $data] = http_get_json("https://api.openstreetmap.org/api/0.6/$type/$id.json");
    if (in_array($code, [404, 410], true)) {
        fail(422, 'OSM地物が存在しません');
    }
    if ($code !== 200) {
        fail(502, 'OSM地物を確認できませんでした');
    }
    $element = $data['elements'][0] ?? [];
    if (($element['type'] ?? '') !== $type || (string)($element['id'] ?? '') !== (string)$id
        || ($element['visible'] ?? true) !== true) {
        fail(422, 'OSM地物が存在しません');
    }
    return $element;
}

function change_submission(PDO $db, int $userId, array $row, bool $admin): void
{
    $body = body_json();
    $action = $body['action'] ?? '';
    $transitions = $admin ? [
        'edit' => ['pending' => 'pending'],
        'return' => ['pending' => 'returned'],
        'reject' => ['pending' => 'rejected'],
        'approve' => ['pending' => 'approved'],
        'complete' => ['pending' => 'completed', 'approved' => 'completed'],
    ] : [
        'resubmit' => ['returned' => 'pending'],
        'cancel' => ['pending' => 'cancelled', 'returned' => 'cancelled'],
    ];
    if (!is_string($action) || !isset($transitions[$action])) {
        fail(400, '操作が不正です');
    }
    $next = $transitions[$action][$row['status']] ?? null;
    if ($next === null || ($body['version'] ?? null) !== (int)$row['version']) {
        fail(409, '申請状態が変わりました。再読み込みしてください');
    }
    $comment = $body['comment'] ?? null;
    if (($comment !== null || in_array($action, ['return', 'reject', 'complete'], true)) && !valid_text($comment, 1, 2000)) {
        fail(400, '審査コメントを1〜2000文字で入力してください');
    }
    $allowed = ['action', 'version', 'comment'];
    $fields = [$row['latitude'], $row['longitude'], $row['name'], $row['tags'], $row['source_info']];
    if (in_array($action, ['edit', 'resubmit', 'approve'], true)) {
        $fields = submission_payload($body, $allowed);
    } elseif (array_diff(array_keys($body), $action === 'complete'
        ? [...$allowed, 'osm_type', 'osm_id', 'changeset_id', 'match_confirmed'] : $allowed)) {
        fail(400, '操作に指定できない項目があります');
    }
    $osmType = $osmId = $changeset = null;
    if ($action === 'complete') {
        $osmType = $body['osm_type'] ?? null;
        $osmId = submission_id($body['osm_id'] ?? null);
        $changeset = submission_id($body['changeset_id'] ?? null);
        if (!in_array($osmType, ['node', 'way', 'relation'], true) || !$osmId
            || (isset($body['changeset_id']) && !$changeset) || ($body['match_confirmed'] ?? null) !== true) {
            fail(400, 'OSM型・IDと対象施設との照合確認が必要です');
        }
        submission_osm_element($osmType, $osmId);
    }
    $id = (int)$row['id'];
    $db->beginTransaction();
    if ($action === 'resubmit') {
        lock_submission_sender($db, $userId);
        enforce_submission_rate($db, $userId);
    }
    $update = submission_query($db, 'UPDATE submissions SET latitude = ?, longitude = ?, name = ?, tags = ?,
        source_info = ?, status = ?, review_comment = ?, osm_type = ?, osm_id = ?, changeset_id = ?,
        updated_at = ?, version = version + 1 WHERE id = ? AND version = ?',
        [...$fields, $next, $admin ? $comment : $row['review_comment'], $osmType, $osmId, $changeset, now(), $id, $row['version']]);
    if ($update->rowCount() !== 1) {
        $db->rollBack();
        fail(409, '申請状態が変わりました。再読み込みしてください');
    }
    if ($action === 'approve') {
        $requestId = publish_submission_request($db, $userId, $fields);
        submission_query($db, 'UPDATE submissions SET request_id = ? WHERE id = ?', [$requestId, $id]);
    }
    log_submission($db, $id, $userId, $action, $comment);
    $result = submission_query($db, 'SELECT * FROM submissions WHERE id = ?', [$id])->fetch();
    $db->commit();
    out(['submission' => present_submission($result, $admin)]);
}

function route_submissions(PDO $db, array $config, string $method, string $route): void
{
    header('Cache-Control: no-store');
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    $admin = str_starts_with($route, '/admin/');
    $guildOrigins = $config['frontend_origins'] ?? [];
    $origins = $admin ? $guildOrigins : array_merge($guildOrigins, array_column($config['submission_apps'] ?? [], 'origin'));
    if ($origin !== '' && !in_array($origin, $origins, true)) {
        fail(403, '許可されていないオリジンです');
    }

    $user = require_login($db);
    $userId = (int)$user['id'];
    if ($admin && !is_submission_admin($config, $user)) {
        fail(403, '管理者権限が必要です');
    }
    if ($method !== 'GET') {
        require_csrf();
    }
    $base = $admin ? '/admin/submissions' : '/submissions';
    if ($route === $base && $method === 'POST' && !$admin) {
        create_submission($db, $userId, $config, $origin);
    }
    $where = $admin ? '1 = 1' : 'user_id = ?';
    $params = $admin ? [] : [$userId];
    foreach (($admin ? [] : ($config['submission_apps'] ?? [])) as $app => $settings) {
        if ($origin !== '' && $origin === $settings['origin']) {
            $where .= ' AND source_app = ?';
            $params[] = $app;
            break;
        }
    }
    if ($route === $base && $method === 'GET') {
        if (isset($_GET['before'])) {
            $before = submission_id($_GET['before']);
            if (!$before) {
                fail(400, 'before が不正です');
            }
            $where .= ' AND id < ?';
            $params[] = $before;
        }
        $status = $_GET['status'] ?? null;
        if ($status !== null) {
            if (!in_array($status, ['pending', 'returned', 'rejected', 'approved', 'completed', 'cancelled'], true)) {
                fail(400, 'status が不正です');
            }
            $where .= ' AND status = ?';
            $params[] = $status;
        }
        $rows = submission_query($db, "SELECT * FROM submissions WHERE $where ORDER BY id DESC LIMIT 51", $params)->fetchAll();
        $more = count($rows) > 50;
        if ($more) {
            array_pop($rows);
        }
        out(['submissions' => array_map(fn($row) => present_submission($row, $admin), $rows),
            'next_before' => $more ? (int)end($rows)['id'] : null]);
    }
    if (preg_match('#^' . $base . '/([1-9][0-9]*)$#D', $route, $match) && ($id = submission_id($match[1]))) {
        $row = submission_query($db, "SELECT * FROM submissions WHERE $where AND id = ?", [...$params, $id])->fetch();
        if (!$row) {
            fail(404, '申請が見つかりません');
        }
        if ($method === 'PATCH') {
            change_submission($db, $userId, $row, $admin);
        }
        if ($method === 'GET') {
            $result = ['submission' => present_submission($row, $admin)];
            if ($admin) {
                $result['history'] = submission_query($db, 'SELECT * FROM submission_events WHERE submission_id = ? ORDER BY id', [$id])->fetchAll();
                $result['nearby'] = submission_query($db, "SELECT id, name, status, osm_type, osm_id FROM submissions
                    WHERE id <> ? AND status IN ('pending', 'returned', 'approved', 'completed')
                    AND latitude BETWEEN ? AND ? AND (ABS(longitude - ?) <= 0.002 OR ABS(longitude - ?) >= 359.998)
                    ORDER BY id DESC LIMIT 20", [$id, $row['latitude'] - 0.002, $row['latitude'] + 0.002,
                    $row['longitude'], $row['longitude']])->fetchAll();
            }
            out($result);
        }
    }
    fail(404, 'not found');
}
