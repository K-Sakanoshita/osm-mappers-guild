<?php

declare(strict_types=1);

function is_submission_admin(array $config, array $user): bool
{
    if (isset($user['guild_admin'])) {
        return (bool)(int)$user['guild_admin'];
    }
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
    $row['request_id'] = $row['request_id'] ?? $row['quest_request_id'];
    unset($row['quest_request_id'], $row['anonymous_external_id']);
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

// アプリの許可オリジン一覧を返す。設定の 'origin' は文字列でも配列でもよい
// （本番オリジンに加えてローカル開発環境のオリジンを許可するため）。
function submission_app_origins(array $settings): array
{
    $origin = $settings['origin'] ?? [];
    return is_array($origin) ? array_values($origin) : [$origin];
}

// 全アプリ分の許可オリジンを平らな一覧で返す。
function all_submission_app_origins(array $config): array
{
    $origins = [];
    foreach ($config['submission_apps'] ?? [] as $settings) {
        $origins = array_merge($origins, submission_app_origins($settings));
    }
    return $origins;
}

function create_submission(PDO $db, int $userId, array $config, string $origin): void
{
    $body = body_json();
    $fields = submission_payload($body, ['source_app', 'external_id', 'publish_consent']);
    $app = $body['source_app'] ?? null;
    $external = $body['external_id'] ?? null;
    if (!is_string($app) || !preg_match('/\A[a-z0-9_-]{1,64}\z/', $app)
        || $origin === '' || !in_array($origin, submission_app_origins($config['submission_apps'][$app] ?? []), true)) {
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
        if ($row['status'] === 'deleted') fail(410, 'この申請は削除されています');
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

function external_submission_id($value): bool
{
    return is_string($value) && preg_match('/\A[A-Za-z0-9_.:-]{1,128}\z/', $value) === 1;
}

function mapping_source(array $config, $app): string
{
    if (!is_string($app) || !isset($config['submission_apps'][$app])) {
        fail(400, '未登録の source_app です');
    }
    return $app;
}

function present_mapping(array $row): array
{
    return ['external_id' => $row['external_id'], 'osm_type' => $row['osm_type'],
        'osm_id' => isset($row['osm_id']) ? (string)$row['osm_id'] : null, 'version' => (string)$row['version']];
}

function resolve_submissions(PDO $db, array $config): void
{
    $body = body_json(16384, true);
    $app = mapping_source($config, $body['source_app'] ?? null);
    $ids = $body['external_ids'] ?? null;
    if (array_diff(array_keys($body), ['source_app', 'external_ids'])
        || !is_array($ids) || !array_is_list($ids) || !$ids || count($ids) > 100) {
        fail(400, 'external_ids を1〜100件指定してください');
    }
    foreach ($ids as $id) {
        if (!external_submission_id($id)) fail(400, 'external_ids に不正なIDがあります');
    }
    $ids = array_values(array_unique($ids, SORT_STRING));
    $placeholders = implode(',', array_fill(0, count($ids), '?'));
    $rows = submission_query($db, "SELECT external_id, osm_type, osm_id, version FROM submission_mappings
        WHERE source_app = ? AND external_id IN ($placeholders)
            AND osm_type IN ('node','way','relation') AND osm_id > 0", [$app, ...$ids])->fetchAll();
    $mappings = array_column($rows, null, 'external_id');
    $result = [];
    foreach ($ids as $id) {
        if (isset($mappings[$id])) $result[] = present_mapping($mappings[$id]);
    }
    out(['mappings' => $result]);
}

function log_mapping(PDO $db, string $app, string $external, int $version, ?string $type,
    ?int $osmId, int $actor, ?string $reason): void
{
    submission_query($db, 'INSERT INTO submission_mapping_history
        (source_app, external_id, version, osm_type, osm_id, actor_user_id, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [$app, $external, $version, $type, $osmId, $actor, $reason, now()]);
}

function save_anonymous_mapping(PDO $db, array $row, string $type, int $osmId, int $actor, ?string $comment): void
{
    $external = $row['anonymous_external_id'];
    if ($external === null) return;
    submission_query($db, 'INSERT INTO submission_mappings
        (source_app, external_id, receipt_id, osm_type, osm_id, version) VALUES (?, ?, ?, ?, ?, 1)',
        [$row['source_app'], $external, $row['id'], $type, $osmId]);
    log_mapping($db, $row['source_app'], $external, 1, $type, $osmId, $actor, $comment);
}

function admin_submission_mapping(PDO $db, array $config, int $actor, string $method): void
{
    $body = $method === 'GET' ? $_GET : body_json(16384);
    $app = mapping_source($config, $body['source_app'] ?? null);
    $id = $body['external_id'] ?? null;
    if (!external_submission_id($id)) fail(400, 'external_id が不正です');
    $row = submission_query($db, 'SELECT external_id, osm_type, osm_id, version FROM submission_mappings
        WHERE source_app = ? AND external_id = ?', [$app, $id])->fetch();
    if (!$row) fail(404, '確定済みの対応が見つかりません');
    if ($method === 'GET') out(['mapping' => present_mapping($row)]);
    $version = submission_id($body['version'] ?? null);
    if (!$version || (string)$version !== (string)$row['version']) {
        fail(409, '対応が更新されました。再読み込みしてください');
    }
    $reason = $body['reason'] ?? null;
    $action = $body['action'] ?? null;
    if (!valid_text($reason, 1, 2000) || !in_array($action, ['correct', 'invalidate'], true)) {
        fail(400, '訂正または無効化の理由を入力してください');
    }
    $type = $osmId = null;
    if ($action === 'correct') {
        $type = $body['osm_type'] ?? null;
        $osmId = submission_id($body['osm_id'] ?? null);
        if (!in_array($type, ['node', 'way', 'relation'], true) || !$osmId) fail(400, 'OSM型とIDを指定してください');
        submission_osm_element($type, $osmId);
    }
    $db->beginTransaction();
    $updated = submission_query($db, 'UPDATE submission_mappings SET osm_type = ?, osm_id = ?, version = version + 1
        WHERE source_app = ? AND external_id = ? AND version = ?', [$type, $osmId, $app, $id, $version]);
    if ($updated->rowCount() !== 1) {
        $db->rollBack();
        fail(409, '対応が更新されました。再読み込みしてください');
    }
    log_mapping($db, $app, $id, $version + 1, $type, $osmId, $actor, trim($reason));
    submission_query($db, "UPDATE submissions SET osm_type = ?, osm_id = ?, changeset_id = NULL, version = version + 1, updated_at = ?
        WHERE source_app = ? AND anonymous_external_id = ? AND status = 'completed'", [$type, $osmId, now(), $app, $id]);
    $db->commit();
    out(['mapping' => present_mapping(['external_id' => $id, 'osm_type' => $type, 'osm_id' => $osmId, 'version' => $version + 1])]);
}

function receive_anonymous_submission(PDO $db): void
{
    header('X-Robots-Tag: noindex, nofollow');
    header('Referrer-Policy: no-referrer');
    $query = $_GET;
    $app = $query['source_app'] ?? null;
    $external = $query['external_id'] ?? null;
    if (!is_string($app) || !preg_match('/\A[a-z0-9_-]{1,64}\z/', $app)
        || !is_string($external) || !preg_match('/\A[A-Za-z0-9_.:-]{1,128}\z/', $external)
        || ($query['publish_consent'] ?? null) !== '1') {
        fail(400, '申請元・外部識別子・公開への同意を指定してください');
    }
    foreach (['latitude', 'longitude'] as $key) {
        $value = $query[$key] ?? null;
        if (!is_string($value) || !is_numeric($value)) {
            fail(400, '緯度または経度が不正です');
        }
        $query[$key] = (float)$value;
    }
    $tags = $query['tags'] ?? null;
    $query['tags'] = is_string($tags) ? json_decode($tags, true) : null;
    $fields = submission_payload($query, ['source_app', 'external_id', 'publish_consent']);
    $receipt = submission_query($db, 'SELECT receipt_id FROM submission_mappings WHERE source_app = ? AND external_id = ?',
        [$app, $external])->fetchColumn();
    if ($receipt !== false) out(['submission_id' => (int)$receipt]);
    $conflict = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite'
        ? 'ON CONFLICT(source_app, anonymous_external_id) DO NOTHING'
        : 'ON DUPLICATE KEY UPDATE id = id';
    $insert = submission_query($db, "INSERT INTO submissions
        (source_app, external_id, anonymous_external_id, latitude, longitude, name, tags, source_info, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) $conflict",
        [$app, $external, $external, ...$fields, now(), now()]);
    $id = submission_query($db, 'SELECT id FROM submissions WHERE source_app = ? AND anonymous_external_id = ?',
        [$app, $external])->fetchColumn();
    out(['submission_id' => (int)$id], $insert->rowCount() ? 201 : 200);
}

function create_submission_quest(PDO $db, int $owner): void
{
    $body = body_json();
    $items = $body['submissions'] ?? null;
    if (!is_array($items) || !array_is_list($items) || !$items || count($items) > 50
        || !valid_text($body['title'] ?? null, 1, 120)
        || !valid_text($body['description'] ?? null, 1, 5000)
        || !in_array($body['category'] ?? null, CATEGORIES, true)) {
        fail(400, '申請1〜50件とタイトル・説明・カテゴリを指定してください');
    }
    $reward = $body['reward_text'] ?? null;
    if ($reward !== null && !valid_text($reward, 1, 300)) {
        fail(400, '報酬・謝礼欄は300文字以内で入力してください');
    }
    $difficulty = request_difficulty($body['difficulty'] ?? null);
    $difficultyFactors = request_difficulty_factors(array_key_exists('difficulty_factors', $body) ? $body['difficulty_factors'] : []);
    $versions = [];
    foreach ($items as $item) {
        $id = submission_id($item['id'] ?? null);
        $version = $item['version'] ?? null;
        if (!$id || !is_int($version) || $version < 1 || isset($versions[$id])) {
            fail(400, '申請のIDとバージョンを重複なしで指定してください');
        }
        $versions[$id] = $version;
    }
    $ids = array_keys($versions);
    sort($ids, SORT_NUMERIC);
    $placeholders = implode(', ', array_fill(0, count($ids), '?'));
    $rows = submission_query($db, "SELECT * FROM submissions WHERE id IN ($placeholders) ORDER BY id", $ids)->fetchAll();
    if (count($rows) !== count($ids)) {
        fail(409, '申請一覧を開き直してください');
    }
    $description = trim($body['description'])."\n\n対象施設";
    foreach ($rows as $row) {
        $lat = $row['latitude'];
        $lon = $row['longitude'];
        $description .= "\n・{$row['name']} https://www.openstreetmap.org/?mlat=$lat&mlon=$lon#map=19/$lat/$lon\n  タグ候補 {$row['tags']}";
    }
    if (!valid_text($description, 1, 5000)) {
        fail(400, '対象施設を含む説明が5000文字を超えます。説明を短くするか、対象施設を減らしてください');
    }
    $area = submission_request_area(array_column($rows, 'latitude'), array_column($rows, 'longitude'));
    $db->beginTransaction();
    $requestId = create_mapping_request($db, $owner, trim($body['title']), $description, $body['category'], $reward !== null ? trim($reward) : null,
        $area, $difficulty, $difficultyFactors);
    foreach ($ids as $id) {
        $updated = submission_query($db, "UPDATE submissions SET status = 'approved', quest_request_id = ?, updated_at = ?,
            version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?",
            [$requestId, now(), $id, $versions[$id]]);
        if ($updated->rowCount() !== 1) {
            $db->rollBack();
            fail(409, '申請状態が変わりました。申請一覧を開き直してください');
        }
        log_submission($db, $id, $owner, 'quest');
    }
    $db->commit();
    out(['request_id' => $requestId, 'submission_ids' => $ids], 201);
}

function submission_request_area(array $latitudes, array $longitudes): ?array
{
    if (min($latitudes) < -85 || max($latitudes) > 85 || max($longitudes) - min($longitudes) > 180) {
        return null;
    }
    [$w, $s, $e, $n] = [max(-180, min($longitudes) - 0.001), max(-85, min($latitudes) - 0.001),
        min(180, max($longitudes) + 0.001), min(85, max($latitudes) + 0.001)];
    return ['type' => 'Polygon', 'coordinates' => [[[$w, $s], [$e, $s], [$e, $n], [$w, $n], [$w, $s]]]];
}

function publish_submission_request(PDO $db, int $owner, array $fields): int
{
    [$lat, $lon, $name, $tags] = $fields;
    $point = "https://www.openstreetmap.org/?mlat=$lat&mlon=$lon#map=19/$lat/$lon";
    $description = "施設の登録・既存地物の確認をお願いします。\n現地や利用可能な情報源で確認し、既存地物があれば重複登録を避けてください。\n"
        . "位置 $point\nタグ候補 $tags";
    $area = submission_request_area([$lat], [$lon]);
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

function change_submission(PDO $db, int $userId, array $row, bool $admin, array $body): void
{
    $action = $body['action'] ?? '';
    $transitions = $admin ? [
        'edit' => ['pending' => 'pending'],
        'return' => ['pending' => 'returned'],
        'reject' => ['pending' => 'rejected'],
        'approve' => ['pending' => 'approved'],
        'complete' => ['pending' => 'completed'],
    ] : [
        'resubmit' => ['returned' => 'pending'],
        'cancel' => ['pending' => 'cancelled', 'returned' => 'cancelled'],
    ];
    if (!is_string($action) || !isset($transitions[$action])) {
        fail(400, '操作が不正です');
    }
    $next = $transitions[$action][$row['status']] ?? null;
    if ($action === 'return' && $row['user_id'] === null) {
        fail(409, '匿名申請は差し戻せません');
    }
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
    if ($action === 'complete') save_anonymous_mapping($db, $row, $osmType, $osmId, $userId, $comment);
    log_submission($db, $id, $userId, $action, $comment);
    $result = submission_query($db, 'SELECT * FROM submissions WHERE id = ?', [$id])->fetch();
    $db->commit();
    out(['submission' => present_submission($result, $admin)]);
}

function change_scrapbook_record(PDO $db, int $actor, array $row, array $body): void
{
    if ($row['source_app'] !== 'machi-scrapbook') fail(404, 'スクラップブックの申請が見つかりません');
    if (($body['version'] ?? null) !== (int)$row['version']) fail(409, '申請状態が変わりました。再読み込みしてください');
    $delete = $body['action'] === 'delete_record';
    $allowed = ['action', 'version'];
    if ($delete && array_diff(array_keys($body), $allowed)) fail(400, '削除操作に指定できない項目があります');

    // 再送時の重複防止に必要な受付IDは残し、申請の内容とクエストへの参照を除去する。
    $fields = $delete ? [0, 0, '', '{}', ''] : submission_payload($body, $allowed);
    $retire = $delete ? ", status = 'deleted', request_id = NULL, quest_request_id = NULL,
        osm_type = NULL, osm_id = NULL, changeset_id = NULL, review_comment = NULL" : '';
    $db->beginTransaction();
    try {
        $updated = submission_query($db, "UPDATE submissions SET latitude = ?, longitude = ?, name = ?, tags = ?,
            source_info = ?, updated_at = ?, version = version + 1 $retire
            WHERE id = ? AND version = ? AND status <> 'deleted'", [...$fields, now(), $row['id'], $row['version']]);
        if ($updated->rowCount() !== 1) {
            $db->rollBack();
            fail(409, '申請状態が変わりました。再読み込みしてください');
        }
        if ($delete) {
            submission_query($db, 'UPDATE submission_events SET comment = NULL WHERE submission_id = ?', [$row['id']]);
        }
        log_submission($db, (int)$row['id'], $actor, $body['action']);
        $db->commit();
    } catch (Throwable $error) {
        if ($db->inTransaction()) $db->rollBack();
        throw $error;
    }
    out(['ok' => true]);
}

function quest_facilities(PDO $db, int $requestId): array
{
    return submission_query($db, 'SELECT id, name, status FROM submissions WHERE request_id = ? OR quest_request_id = ? ORDER BY id',
        [$requestId, $requestId])->fetchAll();
}

function quest_review_candidates(PDO $db, int $requestId): array
{
    $candidates = submission_query($db, "SELECT id, name, source_app, external_id, latitude, longitude, tags FROM submissions
        WHERE (request_id = ? OR quest_request_id = ?) AND status = 'approved' AND external_id <> '' ORDER BY id",
        [$requestId, $requestId])->fetchAll();
    foreach ($candidates as &$candidate) {
        $candidate['tags'] = json_decode($candidate['tags'], false, 512, JSON_THROW_ON_ERROR);
    }
    return $candidates;
}

function can_review_request(array $config, ?array $viewer, array $request, array $facilities): bool
{
    if (!$viewer || isset($request['daily_topics'])) return false;
    return ($facilities || isset($request['expires_at'])) ? is_submission_admin($config, $viewer) : (int)$viewer['id'] === (int)$request['user_id'];
}

function fetch_changeset_xml(int $id): string
{
    $curl = curl_init("https://api.openstreetmap.org/api/0.6/changeset/$id/download");
    curl_setopt_array($curl, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 15, CURLOPT_USERAGENT => 'OSM Mappers Guild']);
    $body = curl_exec($curl);
    $code = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    if ($code === 404) fail(422, '報告されたChangesetが見つかりません');
    if ($code !== 200 || !is_string($body)) fail(502, 'Changesetを取得できませんでした');
    return $body;
}

function changeset_objects(int $id): array
{
    $xml = simplexml_load_string(fetch_changeset_xml($id), SimpleXMLElement::class, LIBXML_NONET | LIBXML_NOERROR | LIBXML_NOWARNING);
    if (!$xml || $xml->getName() !== 'osmChange') fail(502, 'Changesetの内容を読み取れませんでした');
    $objects = [];
    foreach ($xml->children() as $action) {
        foreach ($action->children() as $element) {
            $key = $element->getName() . '/' . (string)$element['id'];
            $version = (int)$element['version'];
            if (!isset($objects[$key]) || $version >= $objects[$key]['version']) {
                $objects[$key] = ['version' => $version, 'deleted' => $action->getName() === 'delete'];
            }
        }
    }
    return $objects;
}

function review_quest_links($links, array $changesets): array
{
    if (!is_array($links) || !array_is_list($links) || !$links || count($links) > 50) {
        fail(400, '地図から施設候補に紐づける地物を選択してください');
    }
    $objects = [];
    $results = [];
    foreach ($links as $link) {
        $id = submission_id($link['submission_id'] ?? null);
        $type = $link['osm_type'] ?? null;
        $osmId = submission_id($link['osm_id'] ?? null);
        $changeset = submission_id($link['changeset_id'] ?? null);
        if (!$id || isset($results[$id]) || !in_array($type, ['node', 'way', 'relation'], true) || !$osmId
            || !$changeset || !in_array($changeset, $changesets, true)) {
            fail(400, '施設候補と報告されたChangesetの地物を指定してください');
        }
        $objects[$changeset] ??= changeset_objects($changeset);
        $object = $objects[$changeset]["$type/$osmId"] ?? null;
        if (!$object || $object['deleted']) {
            fail(422, '指定した地物は報告されたChangesetの追加・変更地物ではありません');
        }
        $results[$id] = [$type, $osmId, $changeset];
    }
    ksort($results);
    return $results;
}

function record_quest_results(PDO $db, int $requestId, int $actor, array $links, ?string $comment): void
{
    foreach ($links as $id => [$type, $osmId, $changeset]) {
        $updated = submission_query($db, "UPDATE submissions SET status = 'completed', osm_type = ?, osm_id = ?,
            changeset_id = ?, review_comment = ?, updated_at = ?, version = version + 1
            WHERE id = ? AND (request_id = ? OR quest_request_id = ?) AND status = 'approved'",
            [$type, $osmId, $changeset, $comment, now(), $id, $requestId, $requestId]);
        if ($updated->rowCount() !== 1) {
            $db->rollBack();
            fail(409, '候補の状態が変わりました。画面を開き直してください');
        }
        $candidate = submission_query($db, 'SELECT id, source_app, anonymous_external_id FROM submissions WHERE id = ?', [$id])->fetch();
        save_anonymous_mapping($db, $candidate, $type, $osmId, $actor, $comment);
        log_submission($db, $id, $actor, 'complete', $comment);
    }
}

function nearby_submissions(PDO $db, array $row): array
{
    $lat = (float)$row['latitude'];
    $lon = (float)$row['longitude'];
    $radius = 300;
    $metersPerDegree = 111195;
    $longitudeScale = cos(deg2rad($lat)) * $metersPerDegree;
    $latitudeDelta = $radius / $metersPerDegree;
    $rows = submission_query($db, "SELECT distances.* FROM (
        SELECT candidates.*,
            dy * dy + CASE WHEN dx > 180 THEN 360 - dx ELSE dx END
                    * CASE WHEN dx > 180 THEN 360 - dx ELSE dx END * ? * ? AS distance_squared
        FROM (
            SELECT id, name, status, osm_type, osm_id, latitude, longitude, tags, source_info, source_app,
                (latitude - ?) * ? AS dy, ABS(longitude - ?) AS dx
            FROM submissions
            WHERE id <> ? AND status IN ('pending', 'returned', 'approved', 'completed')
                AND latitude BETWEEN ? AND ?
        ) candidates
    ) distances
    WHERE distance_squared <= CAST(? AS SIGNED)
    ORDER BY distance_squared ASC, id ASC LIMIT 20",
        [$longitudeScale, $longitudeScale, $lat, $metersPerDegree, $lon, $row['id'],
            $lat - $latitudeDelta, $lat + $latitudeDelta, $radius * $radius])->fetchAll();
    foreach ($rows as &$candidate) {
        $candidate['distance_m'] = round(sqrt((float)$candidate['distance_squared']));
        $candidate['tags'] = json_decode($candidate['tags'], true, 512, JSON_THROW_ON_ERROR);
        unset($candidate['distance_squared'], $candidate['dx'], $candidate['dy']);
    }
    return $rows;
}

function is_local_submission_origin(string $origin, string $route): bool
{
    return in_array($route, ['/submissions/intake', '/submissions/resolve'], true)
        && preg_match('#\Ahttps?://(?:localhost|127\.0\.0\.1)(?::([1-9][0-9]{0,4}))?\z#', $origin, $match)
        && (!isset($match[1]) || (int)$match[1] <= 65535);
}

function route_submissions(PDO $db, array $config, string $method, string $route): void
{
    header('Cache-Control: no-store');
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    $admin = str_starts_with($route, '/admin/');
    $guildOrigins = $config['frontend_origins'] ?? [];
    $origins = $admin ? $guildOrigins : array_merge($guildOrigins, all_submission_app_origins($config));
    if ($origin !== '' && !in_array($origin, $origins, true) && !is_local_submission_origin($origin, $route)) {
        fail(403, '許可されていないオリジンです');
    }

    if ($route === '/submissions/resolve') {
        if ($method !== 'POST') {
            header('Allow: POST, OPTIONS');
            fail(405, 'POSTで照会してください');
        }
        resolve_submissions($db, $config);
    }

    if ($route === '/submissions/intake') {
        if ($method !== 'GET') {
            header('Allow: GET, OPTIONS');
            fail(405, 'GETで申請してください');
        }
        receive_anonymous_submission($db);
    }

    $user = require_login($db);
    $userId = (int)$user['id'];
    if ($admin && !is_submission_admin($config, $user)) {
        fail(403, '管理者権限が必要です');
    }
    if ($method !== 'GET') {
        require_csrf();
    }
    if ($route === '/admin/submissions/mapping' && in_array($method, ['GET', 'PATCH'], true)) {
        admin_submission_mapping($db, $config, $userId, $method);
    }
    if ($route === '/admin/submissions/quest' && $method === 'POST') {
        create_submission_quest($db, $userId);
    }
    $base = $admin ? '/admin/submissions' : '/submissions';
    if ($route === $base && $method === 'POST' && !$admin) {
        create_submission($db, $userId, $config, $origin);
    }
    $where = $admin ? "status <> 'deleted'" : "status <> 'deleted' AND user_id = ?";
    $params = $admin ? [] : [$userId];
    foreach (($admin ? [] : ($config['submission_apps'] ?? [])) as $app => $settings) {
        if ($origin !== '' && in_array($origin, submission_app_origins($settings), true)) {
            $where .= ' AND source_app = ?';
            $params[] = $app;
            break;
        }
    }
    if ($route === $base && $method === 'GET') {
        if ($admin && isset($_GET['source_app'])) {
            $source = $_GET['source_app'];
            if (!is_string($source) || !preg_match('/^[a-z0-9][a-z0-9_-]{0,63}$/D', $source)) {
                fail(400, 'source_app が不正です');
            }
            $where .= ' AND source_app = ?';
            $params[] = $source;
        }
        if (isset($_GET['before'])) {
            $before = submission_id($_GET['before']);
            if (!$before) {
                fail(400, 'before が不正です');
            }
            $where .= ' AND id < ?';
            $params[] = $before;
        }
        $status = $_GET['status'] ?? null;
        if ($admin && $status === 'published') {
            $where .= ' AND (request_id IS NOT NULL OR quest_request_id IS NOT NULL)';
        } elseif ($status !== null) {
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
            $body = body_json();
            if ($admin && in_array($body['action'] ?? null, ['edit_record', 'delete_record'], true)) {
                change_scrapbook_record($db, $userId, $row, $body);
            }
            change_submission($db, $userId, $row, $admin, $body);
        }
        if ($method === 'GET') {
            $result = ['submission' => present_submission($row, $admin)];
            if ($admin) {
                $result['history'] = submission_query($db, 'SELECT * FROM submission_events WHERE submission_id = ? ORDER BY id', [$id])->fetchAll();
                $result['nearby'] = nearby_submissions($db, $row);

            }
            out($result);
        }
    }
    fail(404, 'not found');
}
