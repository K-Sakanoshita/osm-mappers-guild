<?php
/**
 * OSM Mappers Guild API (Phase 1 MVP)
 *
 * 単一ファイルのフロントコントローラ。Apache では .htaccess により
 * すべてのリクエストがここへ集約される。開発時は PHP 組み込みサーバで
 * /api/index.php/<route> の形でもアクセスできる。
 *
 * 認証: OSM OAuth 2.0（認可コードフロー）。セッションはCookieで管理し、
 * 状態変更系APIは CSRF トークン（/api/me で配布、X-CSRF-Token ヘッダ）を必須とする。
 */

declare(strict_types=1);

// ---------------------------------------------------------------- bootstrap

$configFile = __DIR__ . '/config.php';
if (!file_exists($configFile)) {
    $configFile = __DIR__ . '/config.sample.php';
}
$config = require $configFile;

require_once __DIR__ . '/submission-handlers.php';
require_once __DIR__ . '/request-regions.php';
require_once __DIR__ . '/recurring-quests.php';

$generateRecurring = PHP_SAPI === 'cli' && ($argv[1] ?? '') === 'generate-recurring';

header('Content-Type: application/json; charset=utf-8');
header('Vary: Origin');

$uriPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$script = $_SERVER['SCRIPT_NAME'] ?? '/index.php';
if (str_starts_with($uriPath, $script)) {
    $route = substr($uriPath, strlen($script));
} else {
    $base = rtrim(dirname($script), '/');
    $route = str_starts_with($uriPath, $base) ? substr($uriPath, strlen($base)) : $uriPath;
}
$route = '/' . trim($route, '/');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

// CORS: 許可オリジンからの credentialed リクエストのみ通す
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$allowedOrigins = array_merge($config['frontend_origins'] ?? [], all_submission_app_origins($config));
$localSubmissionOrigin = is_local_submission_origin($origin, $route);
$externalOrigin = $origin !== '' && in_array($origin, $allowedOrigins, true)
    && !in_array($origin, $config['frontend_origins'] ?? [], true);
if ($localSubmissionOrigin || ($origin !== '' && in_array($origin, $allowedOrigins, true))) {
    header('Access-Control-Allow-Origin: ' . $origin);
    if (!$localSubmissionOrigin) header('Access-Control-Allow-Credentials: true');
    if (!$localSubmissionOrigin && !$externalOrigin && ($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
        header('Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS');
        header('Access-Control-Allow-Headers: Content-Type, X-CSRF-Token');
        header('Access-Control-Max-Age: 86400');
        http_response_code(204);
        exit;
    }
}

if ($localSubmissionOrigin && $method === 'OPTIONS') {
    header('Access-Control-Allow-Methods: ' . ($route === '/submissions/intake' ? 'GET' : 'POST') . ', OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type');
    http_response_code(204);
    exit;
}

if ($externalOrigin) {
    $publicSubmissionRoute = preg_match('#^/submissions(?:/intake|/resolve|/[1-9][0-9]*)?$#D', $route);
    if (!$publicSubmissionRoute && !($route === '/me' && in_array($method, ['GET', 'OPTIONS'], true))) {
        fail(403, 'このオリジンで利用できるAPIではありません');
    }
    if ($method === 'OPTIONS') {
        header('Access-Control-Allow-Methods: GET, POST, PATCH, OPTIONS');
        header('Access-Control-Allow-Headers: Content-Type, X-CSRF-Token');
        http_response_code(204);
        exit;
    }
}

// セッション（クロスオリジン運用を想定し SameSite は設定値に従う）
if (!$generateRecurring && !in_array($route, ['/submissions/intake', '/submissions/resolve'], true)) {
    $samesite = $config['cookie_samesite'] ?? 'Lax';
    session_set_cookie_params([
        'lifetime' => 0,
        'path' => '/',
        'secure' => $samesite === 'None' || (($_SERVER['HTTPS'] ?? '') !== '' && ($_SERVER['HTTPS'] ?? '') !== 'off'),
        'httponly' => true,
        'samesite' => $samesite,
    ]);
    session_name('MGSESSID');
    session_start();
    if (empty($_SESSION['csrf'])) {
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
    }
}

try {
    $db = new PDO($config['db_dsn'], $config['db_user'] ?: null, $config['db_pass'] ?: null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
    if (str_starts_with($config['db_dsn'], 'sqlite:')) {
        $db->exec('PRAGMA foreign_keys = ON');
    }
} catch (Throwable $e) {
    error_log('DB connect failed: ' . $e->getMessage());
    if ($generateRecurring) exit(1);
    fail(500, 'データベースに接続できません');
}

// ------------------------------------------------------------------ helpers

function fail(int $code, string $message): void
{
    http_response_code($code);
    echo json_encode(['error' => $message], JSON_UNESCAPED_UNICODE);
    exit;
}

function out($data, int $code = 200): void
{
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function now(): string
{
    return date('Y-m-d H:i:s');
}

function body_json(int $limit = 1024 * 1024, bool $requireObject = false): array
{
    $raw = file_get_contents('php://input', false, null, 0, $limit + 1);
    if ($raw !== false && strlen($raw) > $limit) {
        fail(413, 'リクエストが大きすぎます');
    }
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    $data = json_decode($raw, !$requireObject);
    if ($requireObject && $data instanceof stdClass) return (array)$data;
    if ($requireObject || !is_array($data)) {
        fail(400, 'JSONの形式が正しくありません');
    }
    return $data;
}

function current_user(PDO $db): ?array
{
    $id = $_SESSION['user_id'] ?? null;
    if (!$id) {
        return null;
    }
    $stmt = $db->prepare('SELECT id, osm_user_id, display_name, guild_name, created_at, guild_admin FROM users WHERE id = ?');
    $stmt->execute([$id]);
    $user = $stmt->fetch();
    return $user ?: null;
}

function require_login(PDO $db): array
{
    $user = current_user($db);
    if (!$user) {
        fail(401, 'ログインが必要です');
    }
    return $user;
}

function require_csrf(): void
{
    $token = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if ($token === '' || !hash_equals($_SESSION['csrf'] ?? '', $token)) {
        fail(403, 'CSRFトークンが一致しません');
    }
}

function str_len(string $s): int
{
    return mb_strlen($s, 'UTF-8');
}

function valid_text($v, int $min, int $max): bool
{
    return is_string($v) && str_len(trim($v)) >= $min && str_len($v) <= $max;
}

const CATEGORIES = ['建物', '道路・交通', '公園・緑地', '店舗・施設', '住所', '自然・水系', 'その他'];
const REQUEST_STATUSES = ['open', 'in_progress', 'awaiting_review', 'changes_requested', 'completed', 'withdrawn'];

/** 矩形ポリゴン（GeoJSON）であることを検証する。 */
function valid_rectangle($area): bool
{
    if (!is_array($area) || ($area['type'] ?? '') !== 'Polygon') {
        return false;
    }
    $rings = $area['coordinates'] ?? null;
    if (!is_array($rings) || count($rings) !== 1 || !is_array($rings[0]) || count($rings[0]) !== 5) {
        return false;
    }
    $lngs = [];
    $lats = [];
    foreach ($rings[0] as $pt) {
        if (!is_array($pt) || count($pt) !== 2 || !is_numeric($pt[0]) || !is_numeric($pt[1])) {
            return false;
        }
        [$lng, $lat] = [(float)$pt[0], (float)$pt[1]];
        if ($lng < -180 || $lng > 180 || $lat < -85 || $lat > 85) {
            return false;
        }
        $lngs[] = $lng;
        $lats[] = $lat;
    }
    // 始点と終点が一致し、経度・緯度がそれぞれ2値ずつ = 軸平行な矩形
    if ($rings[0][0] !== $rings[0][4]) {
        return false;
    }
    return count(array_unique($lngs)) === 2 && count(array_unique($lats)) === 2;
}

function request_bbox($value): array
{
    if (!is_string($value) || strlen($value) > 128) {
        fail(400, 'bbox の値が不正です');
    }
    $parts = explode(',', $value);
    if (count($parts) !== 4) {
        fail(400, 'bbox の値が不正です');
    }
    foreach ($parts as $part) {
        if (!preg_match('/\A[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\z/', $part)
            || !is_finite((float)$part)) {
            fail(400, 'bbox の値が不正です');
        }
    }
    [$west, $south, $east, $north] = array_map('floatval', $parts);
    if (abs($west) > 180 || abs($east) > 180 || $south < -90 || $north > 90
        || $south >= $north || $west === $east || ($west === 180.0 && $east === -180.0)) {
        fail(400, 'bbox の範囲が不正です');
    }
    return [$west, $south, $east, $north];
}

function rectangle_edge_sql(bool $sqlite, int $axis, bool $lower): string
{
    $points = [];
    for ($corner = 0; $corner < 4; $corner++) {
        $point = "JSON_EXTRACT(r.area_geojson, '$.coordinates[0][$corner][$axis]')";
        $points[] = $sqlite ? "CAST($point AS REAL)" : '(JSON_UNQUOTE(' . $point . ') + 0e0)';
    }
    $aggregate = $sqlite ? ($lower ? 'MIN' : 'MAX') : ($lower ? 'LEAST' : 'GREATEST');
    return $aggregate . '(' . implode(', ', $points) . ')';
}

function request_cursor($value): array
{
    if (!is_string($value) || !preg_match('/\A(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|([1-9][0-9]{0,18})\z/', $value, $matches)
        || filter_var($matches[2], FILTER_VALIDATE_INT) === false) {
        fail(400, 'cursor の値が不正です');
    }
    $date = DateTimeImmutable::createFromFormat('!Y-m-d H:i:s', $matches[1]);
    if (!$date || $date->format('Y-m-d H:i:s') !== $matches[1]) {
        fail(400, 'cursor の値が不正です');
    }
    return [$matches[1], $matches[2]];
}

function log_event(PDO $db, int $requestId, ?int $assignmentId, int $actorId, string $type, ?string $comment): void
{
    $stmt = $db->prepare('INSERT INTO review_events (request_id, assignment_id, actor_user_id, event_type, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    $stmt->execute([$requestId, $assignmentId, $actorId, $type, $comment, now()]);
}

/** 参加状況から依頼ステータスを再計算する（completed と withdrawn は維持）。 */
function request_difficulty($value): ?string
{
    if ($value !== null && !in_array($value, ['beginner', 'intermediate', 'advanced'], true)) {
        fail(400, '難易度が不正です');
    }
    return $value;
}

function request_difficulty_factors($value): array
{
    $allowed = ['high_volume', 'field_survey', 'expert_knowledge'];
    if (!is_array($value) || !array_is_list($value) || array_filter($value, fn($factor) => !in_array($factor, $allowed, true))) {
        fail(400, '難しさの理由が不正です');
    }
    return array_values(array_intersect($allowed, $value));
}

function create_mapping_request(
    PDO $db,
    int $ownerId,
    string $title,
    string $description,
    string $category,
    ?string $reward,
    ?array $area,
    ?string $difficulty = null,
    array $difficultyFactors = []
): int {
    $regions = request_region_codes($area);
    $ownTransaction = !$db->inTransaction();
    if ($ownTransaction) $db->beginTransaction();
    try {
        $stmt = $db->prepare('INSERT INTO requests
            (user_id, title, description, category, difficulty, difficulty_factors, reward_text, area_geojson, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        $stmt->execute([$ownerId, $title, $description, $category, $difficulty, json_encode($difficultyFactors, JSON_THROW_ON_ERROR), $reward,
            json_encode($area, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), 'open', now(), now()]);
        $id = (int)$db->lastInsertId();
        replace_request_regions($db, $id, $regions);
        log_event($db, $id, null, $ownerId, 'create', null);
        if ($ownTransaction) $db->commit();
        return $id;
    } catch (Throwable $e) {
        if ($ownTransaction && $db->inTransaction()) $db->rollBack();
        throw $e;
    }
}

function recompute_status(PDO $db, int $requestId): void
{
    $stmt = $db->prepare('SELECT status FROM requests WHERE id = ?');
    $stmt->execute([$requestId]);
    $req = $stmt->fetch();
    if (!$req || in_array($req['status'], ['completed', 'withdrawn'], true)) {
        return;
    }
    $stmt = $db->prepare('SELECT COUNT(*) FROM assignments WHERE request_id = ?');
    $stmt->execute([$requestId]);
    $next = ((int)$stmt->fetchColumn()) > 0 ? 'in_progress' : 'open';
    $stmt = $db->prepare('UPDATE requests SET status = ?, updated_at = ? WHERE id = ?');
    $stmt->execute([$next, now(), $requestId]);
}

function request_region_codes(?array $area): array
{
    if ($area === null) return [];
    try {
        return classify_request_regions($area);
    } catch (Throwable $e) {
        error_log($e->getMessage());
        fail(503, '地域データを読み込めません。時間をおいてお試しください。');
    }
}

function fetch_request(PDO $db, int $id): ?array
{
    $stmt = $db->prepare(
        'SELECT r.*, u.display_name AS owner_name, u.osm_user_id AS owner_osm_id,
                (SELECT topics FROM daily_quest_days WHERE request_id = r.id) AS daily_topics,
                (SELECT GROUP_CONCAT(rr.region_code) FROM request_regions rr WHERE rr.request_id = r.id) AS region_codes,
                (SELECT COUNT(*) FROM likes rs WHERE rs.request_id = r.id) AS support_count,
                (SELECT COUNT(*) FROM assignments a WHERE a.request_id = r.id) AS participant_count
         FROM requests r JOIN users u ON u.id = r.user_id WHERE r.id = ?'
    );
    $stmt->execute([$id]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/** 1件の依頼の assignments を状態別に集計する。 */
function request_assignment_counts(PDO $db, int $requestId): array
{
    $stmt = $db->prepare('SELECT status, COUNT(*) AS n FROM assignments WHERE request_id = ? GROUP BY status');
    $stmt->execute([$requestId]);
    $counts = [];
    foreach ($stmt->fetchAll() as $row) {
        $counts[$row['status']] = (int)$row['n'];
    }
    return $counts;
}

/** 複数の依頼の assignments を1クエリで状態別に集計する。 */
function list_assignment_counts(PDO $db, array $requestIds): array
{
    $out = [];
    if ($requestIds === []) {
        return $out;
    }
    $ph = implode(',', array_fill(0, count($requestIds), '?'));
    $stmt = $db->prepare("SELECT request_id, status, COUNT(*) AS n FROM assignments WHERE request_id IN ($ph) GROUP BY request_id, status");
    $stmt->execute($requestIds);
    foreach ($stmt->fetchAll() as $row) {
        $out[(int)$row['request_id']][$row['status']] = (int)$row['n'];
    }
    return $out;
}

function present_request(array $row, array $counts = []): array
{
    $row['expired'] = request_expired($row);
    if (isset($row['daily_topics'])) $row['daily_topics'] = json_decode($row['daily_topics'], true, 512, JSON_THROW_ON_ERROR);
    $row['difficulty_factors'] = json_decode($row['difficulty_factors'] ?? '[]', true);
    $row['area'] = json_decode($row['area_geojson'], true);
    $regions = $row['region_codes'] ?? '';
    $row['prefectures'] = preg_split('/,/', $regions, -1, PREG_SPLIT_NO_EMPTY);
    $row['region_status'] = $row['area'] === null ? 'worldwide' :
        (in_array($regions, ['', 'overseas', 'unclassified'], true) ? ($regions ?: 'pending') : 'japan');
    if ($row['region_status'] !== 'japan') $row['prefectures'] = [];
    sort($row['prefectures'], SORT_STRING);
    unset($row['area_geojson'], $row['region_codes']);
    $row['id'] = (int)$row['id'];
    $row['user_id'] = (int)$row['user_id'];
    $row['owner_osm_id'] = (int)$row['owner_osm_id'];
    if (isset($row['participant_count'])) {
        $row['participant_count'] = (int)$row['participant_count'];
    }
    if (isset($row['support_count'])) {
        $row['support_count'] = (int)$row['support_count'];
    }
    $reported = (int)($counts['reported'] ?? 0);
    $approved = (int)($counts['approved'] ?? 0);
    $changes = (int)($counts['changes_requested'] ?? 0);
    $joined = (int)($counts['joined'] ?? 0);
    $row['reported_count'] = $reported;
    $row['approved_count'] = $approved;
    $row['working_count'] = $joined + $changes;
    $row['changes_requested_count'] = $changes;
    $row['has_pending_reports'] = $reported > 0;
    if (isset($row['registration_closed'])) {
        $row['registration_closed'] = (bool)(int)$row['registration_closed'];
    }
    $participants = isset($row['participant_count'])
        ? $row['participant_count']
        : $joined + $reported + $changes + $approved;
    $row['all_approved'] = $participants > 0 && $approved === $participants;
    return $row;
}

function public_api_url(array $config): string
{
    if (!empty($config['public_api_url'])) {
        return rtrim($config['public_api_url'], '/');
    }
    $scheme = (($_SERVER['HTTPS'] ?? '') !== '' && ($_SERVER['HTTPS'] ?? '') !== 'off') ? 'https' : 'http';
    $host = $_SERVER['HTTP_HOST'] ?? 'localhost';
    $dir = rtrim(dirname($_SERVER['SCRIPT_NAME'] ?? '/index.php'), '/');
    return $scheme . '://' . $host . $dir;
}

function http_post_form(string $url, array $params): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => http_build_query($params),
        CURLOPT_HTTPHEADER => ['Accept: application/json'],
        CURLOPT_TIMEOUT => 30,
    ]);
    $res = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    $data = is_string($res) ? json_decode($res, true) : null;
    return [$code, is_array($data) ? $data : []];
}

function http_get_json(string $url, ?string $bearer = null): array
{
    $headers = ['Accept: application/json'];
    if ($bearer !== null) {
        $headers[] = 'Authorization: Bearer ' . $bearer;
    }
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_TIMEOUT => 30,
    ]);
    $res = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    $data = is_string($res) ? json_decode($res, true) : null;
    return [$code, is_array($data) ? $data : []];
}

function upsert_user(PDO $db, int $osmId, string $displayName): array
{
    $stmt = $db->prepare('SELECT id FROM users WHERE osm_user_id = ?');
    $stmt->execute([$osmId]);
    $row = $stmt->fetch();
    if ($row) {
        $stmt = $db->prepare('UPDATE users SET display_name = ? WHERE id = ?');
        $stmt->execute([$displayName, $row['id']]);
        $id = (int)$row['id'];
    } else {
        $stmt = $db->prepare('INSERT INTO users (osm_user_id, display_name, created_at) VALUES (?, ?, ?)');
        $stmt->execute([$osmId, $displayName, now()]);
        $id = (int)$db->lastInsertId();
    }
    $stmt = $db->prepare('SELECT id, osm_user_id, display_name, created_at FROM users WHERE id = ?');
    $stmt->execute([$id]);
    return $stmt->fetch();
}

// ------------------------------------------------------------------- router

try {
    if ($generateRecurring) {
        $created = generate_recurring_quests($db, new DateTimeImmutable());
        echo "Generated quests: $created" . PHP_EOL;
        exit(0);
    }
    route($db, $config, $method, $route);
} catch (Throwable $e) {
    if ($db->inTransaction()) {
        $db->rollBack();
    }
    error_log('API error: ' . $e->getMessage());
    if ($generateRecurring) exit(1);
    fail(500, 'サーバ内部でエラーが発生しました');
}

function route_guild_admin(PDO $db, array $config, string $method, string $route): void
{
    $me = require_login($db);
    if (!is_submission_admin($config, $me)) {
        fail(403, '管理者権限が必要です');
    }
    header('Cache-Control: private, no-store');
    if ($method !== 'GET') require_csrf();

    if (preg_match('#^/admin/quests/templates(?:/|$)#D', $route)) {
        route_quest_templates($db, $method, $route);
    }

    if ($method === 'GET' && in_array($route, ['/admin/quests', '/admin/mappers'], true)) {
        $quests = $route === '/admin/quests';
        $where = $quests ? [] : ['osm_user_id > 0'];
        $params = [];
        if (isset($_GET['before'])) {
            $before = submission_id($_GET['before']);
            if (!$before) fail(400, '一覧の取得位置が不正です');
            $where[] = $quests ? 'r.id < ?' : 'id < ?';
            $params[] = $before;
        }
        $query = $_GET['q'] ?? '';
        if (!is_string($query) || str_len($query) > 120) fail(400, '検索語が不正です');
        $query = trim($query);
        if ($query !== '') {
            $where[] = $quests
                ? '(INSTR(LOWER(r.title), LOWER(?)) > 0 OR INSTR(LOWER(r.description), LOWER(?)) > 0
                    OR INSTR(LOWER(u.display_name), LOWER(?)) > 0 OR r.id = ?)'
                : '(INSTR(LOWER(display_name), LOWER(?)) > 0 OR osm_user_id = ?)';
            $numericId = submission_id($query) ?? 0;
            $params = array_merge($params, $quests ? [$query, $query, $query, $numericId] : [$query, $numericId]);
        }
        $status = $_GET['status'] ?? '';
        if ($quests && $status !== '') {
            if (!in_array($status, REQUEST_STATUSES, true)) fail(400, '状態が不正です');
            $where[] = 'r.status = ?';
            $params[] = $status;
        }
        $filter = $where ? ' WHERE ' . implode(' AND ', $where) : '';
        $sql = $quests
            ? 'SELECT r.id, r.title, r.status, r.category, r.quest_kind, r.expires_at, u.display_name AS owner_name FROM requests r
               JOIN users u ON u.id = r.user_id' . $filter . ' ORDER BY r.id DESC LIMIT 51'
            : 'SELECT id, osm_user_id, display_name, guild_admin FROM users' . $filter . ' ORDER BY id DESC LIMIT 51';
        $rows = submission_query($db, $sql, $params)->fetchAll();
        $more = count($rows) > 50;
        if ($more) array_pop($rows);
        foreach ($rows as &$row) {
            $row['id'] = (int)$row['id'];
            if ($quests) {
                $row['expired'] = request_expired($row);
            } else {
                $row['is_admin'] = is_submission_admin($config, $row);
                $row['is_self'] = $row['id'] === (int)$me['id'];
                unset($row['guild_admin']);
            }
        }
        unset($row);
        out(['items' => $rows, 'next_before' => $more ? end($rows)['id'] : null]);
    }

    if ($method === 'PATCH' && preg_match('#^/admin/mappers/([1-9][0-9]*)$#D', $route, $match)) {
        $id = submission_id($match[1]);
        if (!$id) fail(404, 'マッパーが見つかりません');
        $body = body_json();
        $enabled = $body['is_admin'] ?? null;
        if (!is_bool($enabled)) fail(400, '管理者権限の指定が不正です');
        if (!$enabled && $id === (int)$me['id']) fail(403, '自分の管理者権限は解除できません');

        $db->beginTransaction();
        try {
            // MySQLでは操作する管理者と変更対象を同じ順序でロックする。
            $lock = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? ' FOR UPDATE' : '';
            $users = submission_query($db, 'SELECT id, osm_user_id, guild_admin FROM users
                WHERE id IN (?, ?) ORDER BY id' . $lock, [$me['id'], $id])->fetchAll();
            $byId = array_column($users, null, 'id');
            if (!isset($byId[$me['id']]) || !is_submission_admin($config, $byId[$me['id']])) {
                $db->rollBack();
                fail(403, '管理者権限が必要です');
            }
            if (!isset($byId[$id]) || (int)$byId[$id]['osm_user_id'] <= 0) {
                $db->rollBack();
                fail(404, 'マッパーが見つかりません');
            }
            submission_query($db, 'UPDATE users SET guild_admin = ? WHERE id = ?', [(int)$enabled, $id]);
            $db->commit();
        } catch (Throwable $error) {
            $db->rollBack();
            throw $error;
        }
        out(['ok' => true]);
    }

    if ($method === 'DELETE' && preg_match('#^/admin/quests/([1-9][0-9]*)$#D', $route, $match)) {
        $id = submission_id($match[1]);
        if (!$id) fail(404, 'クエストが見つかりません');
        $db->beginTransaction();
        try {
            // 外部システムから受け取った候補と確定済みOSM対応は保持する。
            foreach (['request_id', 'quest_request_id'] as $column) {
                submission_query($db, "UPDATE submissions SET $column = NULL, updated_at = ?, version = version + 1
                    WHERE $column = ?", [now(), $id]);
            }
            if (!submission_query($db, 'DELETE FROM requests WHERE id = ?', [$id])->rowCount()) {
                $db->rollBack();
                fail(404, 'クエストが見つかりません');
            }
            $db->commit();
        } catch (Throwable $error) {
            $db->rollBack();
            throw $error;
        }
        out(['ok' => true]);
    }
    fail(404, 'APIが見つかりません');
}

function guild_name_input($value): ?string
{
    if ($value === null) return null;
    if (!is_string($value) || strlen($value) > 512 || !mb_check_encoding($value, 'UTF-8')) {
        fail(400, 'ギルド名の形式が正しくありません');
    }
    $name = preg_replace('/^\p{Z}+|\p{Z}+$/u', '', $value);
    if (str_len($name) > 40 || preg_match('/[\p{C}<>]/u', $name)) {
        fail(400, 'ギルド名は使用できる文字で40文字以内にしてください');
    }
    return $name === '' ? null : $name;
}

function list_guild_names(PDO $db, array $blocked): void
{
    $query = guild_name_input($_GET['q'] ?? null);
    $after = guild_name_input($_GET['after'] ?? null);
    $limit = filter_var($_GET['limit'] ?? 20, FILTER_VALIDATE_INT, [
        'options' => ['min_range' => 1, 'max_range' => 20],
    ]);
    if ($limit === false) fail(400, '表示件数が正しくありません');
    $where = ['osm_user_id > 0', 'guild_name IS NOT NULL'];
    $params = [];
    if ($query !== null) {
        // MySQLの大文字・小文字等の同一視を避け、SQLiteと同じ完全一致の部分検索にする。
        $value = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? 'BINARY guild_name' : 'guild_name';
        $where[] = "INSTR($value, ?) > 0";
        $params[] = $query;
    }
    if ($after !== null) {
        $where[] = 'guild_name > ?';
        $params[] = $after;
    }
    if ($blocked) {
        $where[] = 'guild_name NOT IN (' . implode(', ', array_fill(0, count($blocked), '?')) . ')';
        $params = array_merge($params, $blocked);
    }
    $sql = 'SELECT DISTINCT guild_name FROM users WHERE ' . implode(' AND ', $where)
        . ' ORDER BY guild_name LIMIT ' . ($limit + 1);
    $items = submission_query($db, $sql, $params)->fetchAll(PDO::FETCH_COLUMN);
    $more = count($items) > $limit;
    if ($more) array_pop($items);
    out(['items' => $items, 'next_after' => $more ? end($items) : null]);
}

function update_guild_name(PDO $db, array $blocked): void
{
    $user = require_login($db);
    require_csrf();
    $body = body_json(2048, true);
    if (array_keys($body) !== ['guild_name']) fail(400, 'ギルド名を指定してください');
    $name = guild_name_input($body['guild_name']);
    if ($name !== null && in_array($name, $blocked, true)) fail(400, 'このギルド名は使用できません');
    if ($name !== $user['guild_name']) {
        if ($name === null) {
            submission_query($db, 'UPDATE users SET guild_name = NULL WHERE id = ?', [$user['id']]);
        } else {
            $cutoff = date('Y-m-d H:i:s', time() - 10);
            $updated = submission_query($db, 'UPDATE users SET guild_name = ?, guild_name_updated_at = ? WHERE id = ?
                AND (guild_name_updated_at IS NULL OR guild_name_updated_at <= ?)', [$name, now(), $user['id'], $cutoff]);
            if (!$updated->rowCount()) {
                header('Retry-After: 10');
                fail(429, 'ギルド名の変更は10秒ほど待ってからお試しください');
            }
        }
    }
    out(['guild_name' => $name]);
}

function route(PDO $db, array $config, string $method, string $route): void
{
    if ($route === '/daily-quest' && $method === 'GET') {
        header('Cache-Control: no-store');
        [$period] = recurring_quest_period('daily', new DateTimeImmutable());
        $id = submission_query($db, 'SELECT request_id FROM daily_quest_days WHERE period_key = ?', [$period])->fetchColumn();
        $request = $id ? fetch_request($db, (int)$id) : null;
        out(['request' => $request && $request['status'] !== 'withdrawn'
            ? present_request($request, request_assignment_counts($db, (int)$id)) : null]);
    }

    if ($route === '/mapper-achievements' && $method === 'GET') {
        header('Cache-Control: no-store');
        $stmt = $db->query("SELECT u.display_name AS mapper_name, COUNT(*) AS approved_count
                            FROM assignments a JOIN users u ON u.id = a.user_id
                            WHERE a.status = 'approved'
                            GROUP BY a.user_id ORDER BY approved_count DESC, mapper_name ASC LIMIT 30");
        $rows = $stmt->fetchAll();
        foreach ($rows as &$row) {
            $row['approved_count'] = (int)$row['approved_count'];
        }
        unset($row);
        out(['mappers' => $rows]);
    }

    if ($route === '/rumors' && $method === 'GET') {
        header('Cache-Control: no-store');
        $viewer = current_user($db);
        $limit = min(50, max(1, (int)($_GET['limit'] ?? 20)));
        $sql = "SELECT u.display_name AS mapper_name, r.id AS request_id, r.title AS request_title, e.created_at AS approved_at
                FROM review_events e
                JOIN assignments a ON a.id = e.assignment_id
                JOIN users u ON u.id = a.user_id
                JOIN requests r ON r.id = e.request_id
                WHERE e.event_type = 'approve'";
        $args = [];
        if ($viewer) {
            $sql .= ' AND a.user_id != ?';
            $args[] = (int)$viewer['id'];
        }
        $sql .= ' ORDER BY e.created_at DESC, e.id DESC LIMIT ' . $limit;
        $stmt = $db->prepare($sql);
        $stmt->execute($args);
        $rows = $stmt->fetchAll();
        foreach ($rows as &$row) {
            $row['request_id'] = (int)$row['request_id'];
        }
        unset($row);
        out(['rumors' => $rows]);
    }

    if ($route === '/health' && $method === 'GET') {
        out(['ok' => true]);
    }

    if (preg_match('#^/(?:admin/)?submissions(?:/|$)#', $route)) {
        route_submissions($db, $config, $method, $route);
    }

    if (preg_match('#^/admin/(?:quests|mappers)(?:/|$)#', $route)) {
        route_guild_admin($db, $config, $method, $route);
    }

    if ($route === '/guild-names' && $method === 'GET') {
        header('Cache-Control: no-store');
        list_guild_names($db, $config['hidden_guild_names'] ?? []);
    }

    if ($route === '/me/guild-name' && $method === 'PATCH') {
        header('Cache-Control: no-store');
        update_guild_name($db, $config['hidden_guild_names'] ?? []);
    }

    if ($route === '/me' && $method === 'GET') {
        header('Cache-Control: no-store');
        $user = current_user($db);
        out([
            'user' => $user ? [
                'id' => (int)$user['id'],
                'osm_user_id' => (int)$user['osm_user_id'],
                'display_name' => $user['display_name'],
                'guild_name' => $user['guild_name'],
            ] : null,
            'csrf_token' => $_SESSION['csrf'],
            'categories' => CATEGORIES,
            'submission_admin' => $user ? is_submission_admin($config, $user) : false,
        ]);
    }

    // ------------------------------------------------------------- auth
    if ($route === '/auth/login' && $method === 'GET') {
        if (empty($config['osm_client_id'])) {
            fail(500, 'OSM OAuth が未設定です（osm_client_id）');
        }
        $returnApp = $_GET['return_app'] ?? null;
        if ($returnApp !== null && (!is_string($returnApp) || !isset($config['submission_apps'][$returnApp]['return_url']))) {
            fail(400, 'OAuthの復帰先が不正です');
        }
        $_SESSION['oauth_return_app'] = $returnApp;
        $state = bin2hex(random_bytes(16));
        $_SESSION['oauth_state'] = $state;
        $redirectUri = public_api_url($config) . '/auth/callback';
        $url = 'https://www.openstreetmap.org/oauth2/authorize?' . http_build_query([
            'response_type' => 'code',
            'client_id' => $config['osm_client_id'],
            'redirect_uri' => $redirectUri,
            'scope' => 'read_prefs',
            'state' => $state,
        ]);
        header('Location: ' . $url);
        exit;
    }

    if ($route === '/auth/callback' && $method === 'GET') {
        $code = $_GET['code'] ?? '';
        $state = $_GET['state'] ?? '';
        if (!is_string($code) || $code === '' || !is_string($state) || empty($_SESSION['oauth_state']) || !hash_equals($_SESSION['oauth_state'], $state)) {
            fail(400, 'OAuthの状態が一致しません');
        }
        $returnApp = $_SESSION['oauth_return_app'] ?? null;
        unset($_SESSION['oauth_state'], $_SESSION['oauth_return_app']);
        [$tcode, $token] = http_post_form('https://www.openstreetmap.org/oauth2/token', [
            'grant_type' => 'authorization_code',
            'code' => $code,
            'redirect_uri' => public_api_url($config) . '/auth/callback',
            'client_id' => $config['osm_client_id'],
            'client_secret' => $config['osm_client_secret'],
        ]);
        if ($tcode !== 200 || empty($token['access_token'])) {
            fail(502, 'OSMからアクセストークンを取得できませんでした');
        }
        [$ucode, $details] = http_get_json('https://api.openstreetmap.org/api/0.6/user/details.json', $token['access_token']);
        $osmUser = $details['user'] ?? null;
        if ($ucode !== 200 || !$osmUser || !isset($osmUser['id'])) {
            fail(502, 'OSMのユーザー情報を取得できませんでした');
        }
        $user = upsert_user($db, (int)$osmUser['id'], (string)($osmUser['display_name'] ?? ('user' . $osmUser['id'])));
        session_regenerate_id(true);
        $_SESSION['user_id'] = (int)$user['id'];
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
        header('Location: ' . ($config['submission_apps'][$returnApp]['return_url'] ?? (rtrim($config['frontend_url'], '/') . '/')));
        exit;
    }

    if ($route === '/auth/logout' && $method === 'POST') {
        require_csrf();
        unset($_SESSION['user_id']);
        out(['ok' => true]);
    }

    // ---------------------------------------------------------- requests
    if ($route === '/requests' && $method === 'GET') {
        $where = [];
        $args = [];
        $activePeriod = '(r.expires_at IS NULL OR r.expires_at > ?)';
        $utcNow = gmdate('Y-m-d H:i:s');
        if (($_GET['board'] ?? '') === '1') {
            $where[] = "(r.status <> 'completed' OR COALESCE(
                (SELECT MAX(e.created_at) FROM review_events e WHERE e.request_id = r.id AND e.event_type = 'complete'),
                r.updated_at) >= ?)";
            $args[] = date('Y-m-d H:i:s', time() - 7 * 86400);
            $where[] = "(r.status IN ('completed', 'withdrawn') OR $activePeriod)";
            $args[] = $utcNow;
        }
        $status = $_GET['status'] ?? '';
        if (is_string($status) && $status !== '') {
            if ($status === 'accepting' || $status === 'registration_closed') {
                $where[] = "r.status NOT IN ('completed', 'withdrawn') AND r.registration_closed = ? AND $activePeriod";
                array_push($args, (int)($status === 'registration_closed'), $utcNow);
            } elseif ($status === 'awaiting_review') {
                // awaiting_review は仮想フィルタ: 未確認の報告（reported）が1件以上ある依頼を返す。
                $where[] = "EXISTS (SELECT 1 FROM assignments a WHERE a.request_id = r.id AND a.status = 'reported')";
            } elseif (in_array($status, REQUEST_STATUSES, true)) {
                $where[] = 'r.status = ?';
                $args[] = $status;
            } else {
                fail(400, 'status の値が不正です');
            }
        }
        $category = $_GET['category'] ?? '';
        if (is_string($category) && $category !== '') {
            if (!in_array($category, CATEGORIES, true)) {
                fail(400, 'category の値が不正です');
            }
            $where[] = 'r.category = ?';
            $args[] = $category;
        }
        if (isset($_GET['quest_kind'])) {
            $kind = $_GET['quest_kind'];
            if (!in_array($kind, ['single', 'daily', 'weekly', 'monthly'], true)) {
                fail(400, 'quest_kind の値が不正です');
            }
            $where[] = 'r.quest_kind = ?';
            $args[] = $kind;
        }
        if (isset($_GET['q'])) {
            if (!valid_text($_GET['q'], 1, 120)) fail(400, '検索語は1〜120文字で指定してください');
            $where[] = "r.title LIKE ? ESCAPE '!'";
            $args[] = '%' . strtr(trim($_GET['q']), ['!' => '!!', '%' => '!%', '_' => '!_']) . '%';
        }
        $area = $_GET['area'] ?? '';
        if (isset($_GET['bbox'])) {
            if ($area !== '' && $area !== 'located') {
                fail(400, 'bbox は地域の依頼にのみ指定できます');
            }
            $area = 'located';
            [$west, $south, $east, $north] = request_bbox($_GET['bbox']);
            $sqlite = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite';
            // PDO binds execute() values as strings. Cast the bounds explicitly for SQLite.
            $bound = $sqlite ? 'CAST(? AS REAL)' : '(? + 0e0)';
            // Valid request rectangles lie between -85 and 85 degrees.
            if ($south > -85.0 || $north < 85.0) {
                $minLat = rectangle_edge_sql($sqlite, 1, true);
                $maxLat = rectangle_edge_sql($sqlite, 1, false);
                $where[] = "$minLat <= $bound AND $maxLat >= $bound";
                array_push($args, $north, $south);
            }
            if ($west !== -180.0 || $east !== 180.0) {
                $minLng = rectangle_edge_sql($sqlite, 0, true);
                $maxLng = rectangle_edge_sql($sqlite, 0, false);
                $join = $west > $east ? 'OR' : 'AND';
                $longitude = "($minLng <= $bound $join $maxLng >= $bound)";
                // The two representations of the dateline are the same edge.
                if ($west === -180.0) {
                    $longitude = "($longitude OR $maxLng = 180)";
                }
                if ($east === 180.0) {
                    $longitude = "($longitude OR $minLng = -180)";
                }
                $where[] = $longitude;
                array_push($args, $east, $west);
            }
        }
        if ($area === 'worldwide') {
            $where[] = "r.area_geojson = 'null'";
        } elseif ($area === 'located') {
            $where[] = "r.area_geojson <> 'null'";
        } elseif ($area !== '') {
            fail(400, 'area の値が不正です');
        }
        if (isset($_GET['prefecture'])) {
            $region = $_GET['prefecture'];
            if ($region === 'worldwide') {
                $where[] = "r.area_geojson = 'null'";
            } else {
                $districts = [
                    'hokkaido-tohoku' => [1, 7],
                    'kanto' => [8, 14],
                    'chubu' => [15, 23],
                    'kinki' => [24, 30],
                    'chugoku' => [31, 35],
                    'shikoku' => [36, 39],
                    'kyushu-okinawa' => [40, 47],
                ];
                if (is_string($region) && isset($districts[$region])) {
                    [$first, $last] = $districts[$region];
                    $codes = array_map(fn($n) => sprintf('%02d', $n), range($first, $last));
                } elseif ($region === 'overseas' ||
                    (is_string($region) && preg_match('/\A(?:0[1-9]|[1-3][0-9]|4[0-7])\z/', $region))) {
                    $codes = [$region];
                } else {
                    fail(400, 'prefecture の値が不正です');
                }
                $placeholders = implode(', ', array_fill(0, count($codes), '?'));
                $where[] = "EXISTS (SELECT 1 FROM request_regions rr WHERE rr.request_id = r.id AND rr.region_code IN ($placeholders))";
                array_push($args, ...$codes);
            }
        }
        $participating = ($_GET['participating'] ?? '') === 'me';
        $owned = ($_GET['owner'] ?? '') === 'me';
        $assignmentStatus = $_GET['assignment_status'] ?? null;
        if ($assignmentStatus !== null && (!$participating ||
            !in_array($assignmentStatus, ['joined', 'reported', 'changes_requested', 'approved', 'left'], true))) {
            fail(400, 'assignment_status は participating=me と有効な参加状態を指定してください');
        }
        if ($owned || $participating) {
            $me = require_login($db);
            header('Cache-Control: private, no-store');
            if ($owned) {
                $where[] = 'r.user_id = ?';
                $args[] = $me['id'];
            }
            if ($participating) {
                if ($assignmentStatus === 'left') {
                    $where[] = "EXISTS (SELECT 1 FROM review_events e WHERE e.request_id = r.id AND e.actor_user_id = ? AND e.event_type = 'leave')
                                AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.request_id = r.id AND a.user_id = ?)";
                    $args[] = $me['id'];
                    $args[] = $me['id'];
                } else {
                    $match = 'a.request_id = r.id AND a.user_id = ?';
                    $args[] = $me['id'];
                    if ($assignmentStatus !== null) {
                        $match .= ' AND a.status = ?';
                        $args[] = $assignmentStatus;
                    }
                    $where[] = "EXISTS (SELECT 1 FROM assignments a WHERE $match)";
                }
            }
        }
        $paginated = isset($_GET['limit']) || isset($_GET['cursor']);
        $limit = $paginated ? 30 : 100;
        if (isset($_GET['limit'])) {
            $value = $_GET['limit'];
            if (!is_string($value) || !preg_match('/\A(?:[1-9][0-9]?|100)\z/', $value)) {
                fail(400, 'limit は1〜100の整数で指定してください');
            }
            $limit = (int)$value;
        }
        if (isset($_GET['cursor'])) {
            [$updatedAt, $id] = request_cursor($_GET['cursor']);
            $where[] = '(r.updated_at < ? OR (r.updated_at = ? AND r.id < ?))';
            array_push($args, $updatedAt, $updatedAt, $id);
        }
        $pageSql = 'SELECT r.* FROM requests r';
        if ($where) {
            $pageSql .= ' WHERE ' . implode(' AND ', $where);
        }
        $pageSql .= ' ORDER BY r.updated_at DESC, r.id DESC LIMIT ' . ($limit + (int)$paginated);
        // Count reactions and participants only for the selected page.
        $myStatusColumn = '';
        if ($participating && $assignmentStatus === 'left') {
            $myStatusColumn = ", 'left' AS my_assignment_status, (SELECT MAX(e.created_at) FROM review_events e WHERE e.request_id = r.id AND e.actor_user_id = " . (int)$me['id'] . " AND e.event_type = 'leave') AS my_assignment_updated_at";
        } elseif ($participating) {
            $myStatusColumn = ', mine.status AS my_assignment_status, mine.updated_at AS my_assignment_updated_at';
        }
        $myAssignmentJoin = $participating ? ' LEFT JOIN assignments mine ON mine.request_id = r.id AND mine.user_id = ?' : '';
        if ($participating) $args[] = $me['id'];
        $sql = 'SELECT r.*, u.display_name AS owner_name, u.osm_user_id AS owner_osm_id,
                (SELECT GROUP_CONCAT(rr.region_code) FROM request_regions rr WHERE rr.request_id = r.id) AS region_codes,
                       (SELECT COUNT(*) FROM assignments a WHERE a.request_id = r.id) AS participant_count,
                       (SELECT COUNT(*) FROM likes rs WHERE rs.request_id = r.id) AS support_count' . $myStatusColumn . '
                FROM (' . $pageSql . ') r JOIN users u ON u.id = r.user_id' . $myAssignmentJoin . '
                ORDER BY r.updated_at DESC, r.id DESC';
        $stmt = $db->prepare($sql);
        $stmt->execute($args);
        $rows = $stmt->fetchAll();
        $nextCursor = null;
        if (count($rows) > $limit) {
            array_pop($rows);
            $last = end($rows);
            $nextCursor = $last['updated_at'] . '|' . $last['id'];
        }
        $countsByRequest = list_assignment_counts($db, array_map(fn($r) => (int)$r['id'], $rows));
        $data = ['requests' => array_map(fn($r) => present_request($r, $countsByRequest[(int)$r['id']] ?? []), $rows)];
        if ($paginated) {
            $data['next_cursor'] = $nextCursor;
        }
        out($data);
    }

    if ($route === '/requests' && $method === 'POST') {
        $me = require_login($db);
        require_csrf();
        $b = body_json();
        if (!valid_text($b['title'] ?? null, 1, 120)) {
            fail(400, 'タイトルは1〜120文字で入力してください');
        }
        if (!valid_text($b['description'] ?? null, 1, 5000)) {
            fail(400, '説明は1〜5000文字で入力してください');
        }
        if (!in_array($b['category'] ?? '', CATEGORIES, true)) {
            fail(400, 'カテゴリが不正です');
        }
        $reward = $b['reward_text'] ?? null;
        if ($reward !== null && !valid_text($reward, 1, 300)) {
            fail(400, '報酬・謝礼欄は300文字以内で入力してください');
        }
        // 場所指定なしは既存の NOT NULL 列に JSON の null として保存する。
        $area = $b['area'] ?? null;
        if ($area !== null && !valid_rectangle($area)) {
            fail(400, '対象エリアは矩形（ポリゴン）で指定してください');
        }
        $id = create_mapping_request($db, (int)$me['id'], trim($b['title']), $b['description'], $b['category'],
            $reward !== null ? trim($reward) : null, $area, request_difficulty($b['difficulty'] ?? null),
            request_difficulty_factors(array_key_exists('difficulty_factors', $b) ? $b['difficulty_factors'] : []));
        out(['request' => present_request(fetch_request($db, $id))], 201);
    }

    if (preg_match('#^/requests/(\d+)$#', $route, $m)) {
        $id = (int)$m[1];
        if ($method === 'GET') {
            $req = fetch_request($db, $id);
            if (!$req) {
                fail(404, '依頼が見つかりません');
            }
            $stmt = $db->prepare(
                'SELECT a.*, u.display_name AS user_name, u.osm_user_id AS user_osm_id
                 FROM assignments a JOIN users u ON u.id = a.user_id
                 WHERE a.request_id = ? ORDER BY a.created_at ASC'
            );
            $stmt->execute([$id]);
            $assignments = $stmt->fetchAll();
            $viewer = current_user($db);
            $reportStmt = $db->prepare("SELECT MAX(id) FROM review_events WHERE assignment_id = ? AND event_type = 'report'");
            $csStmt = $db->prepare('SELECT changeset_id FROM assignment_changesets WHERE assignment_id = ? ORDER BY changeset_id ASC');
            $likeCountStmt = $db->prepare('SELECT COUNT(*) FROM likes WHERE assignment_id = ?');
            $myLikeStmt = $db->prepare('SELECT 1 FROM likes WHERE assignment_id = ? AND user_id = ?');
            foreach ($assignments as &$a) {
                $csStmt->execute([$a['id']]);
                $reportStmt->execute([$a['id']]);
                $a['report_version'] = ($reportId = $reportStmt->fetchColumn()) ? (string)$reportId : null;
                $a['changeset_ids'] = array_map('intval', array_column($csStmt->fetchAll(), 'changeset_id'));
                $a['id'] = (int)$a['id'];
                $a['user_id'] = (int)$a['user_id'];
                $a['user_osm_id'] = (int)$a['user_osm_id'];
                $likeCountStmt->execute([$a['id']]);
                $a['like_count'] = (int)$likeCountStmt->fetchColumn();
                $a['liked_by_me'] = false;
                if ($viewer) {
                    $myLikeStmt->execute([$a['id'], $viewer['id']]);
                    $a['liked_by_me'] = (bool)$myLikeStmt->fetchColumn();
                }
            }
            unset($a);
            $stmt = $db->prepare(
                'SELECT e.*, u.display_name AS actor_name FROM review_events e
                 JOIN users u ON u.id = e.actor_user_id
                 WHERE e.request_id = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 100'
            );
            $stmt->execute([$id]);
            $events = $stmt->fetchAll();
            $supportedByMe = false;
            if ($viewer) {
                $supportStmt = $db->prepare('SELECT 1 FROM likes WHERE request_id = ? AND user_id = ?');
                $supportStmt->execute([$id, $viewer['id']]);
                $supportedByMe = (bool)$supportStmt->fetchColumn();
            }
            $facilities = quest_facilities($db, $id);
            $canReview = can_review_request($config, $viewer, $req, $facilities);
            header('Cache-Control: private, no-store');
            out([
                'request' => present_request($req, request_assignment_counts($db, $id)),
                'quest_facilities' => $facilities,
                'can_review' => $canReview,
                'review_candidates' => $canReview && $facilities ? quest_review_candidates($db, $id) : [],
                'assignments' => $assignments,
                'events' => $events,
                'supported_by_me' => $supportedByMe,
            ]);
        }
        if ($method === 'PATCH') {
            $me = require_login($db);
            require_csrf();
            $req = fetch_request($db, $id);
            if (!$req) {
                fail(404, '依頼が見つかりません');
            }
            $admin = is_submission_admin($config, $me);
            if (!$admin && (int)$req['user_id'] !== (int)$me['id']) {
                fail(403, '自分の依頼のみ編集できます');
            }
            if (!$admin && $req['status'] === 'withdrawn') {
                fail(409, '取り下げ済みの依頼は編集できません');
            }
            $b = body_json();
            $fields = [];
            $args = [];
            if (array_key_exists('title', $b)) {
                if (!valid_text($b['title'], 1, 120)) {
                    fail(400, 'タイトルは1〜120文字で入力してください');
                }
                $fields[] = 'title = ?';
                $args[] = trim($b['title']);
            }
            if (array_key_exists('description', $b)) {
                if (!valid_text($b['description'], 1, 5000)) {
                    fail(400, '説明は1〜5000文字で入力してください');
                }
                $fields[] = 'description = ?';
                $args[] = $b['description'];
            }
            if (array_key_exists('category', $b)) {
                if (!in_array($b['category'], CATEGORIES, true)) {
                    fail(400, 'カテゴリが不正です');
                }
                $fields[] = 'category = ?';
                $args[] = $b['category'];
            }
            if (array_key_exists('difficulty', $b)) {
                $fields[] = 'difficulty = ?';
                $args[] = request_difficulty($b['difficulty']);
            }
            if (array_key_exists('difficulty_factors', $b)) {
                $fields[] = 'difficulty_factors = ?';
                $args[] = json_encode(request_difficulty_factors($b['difficulty_factors']), JSON_THROW_ON_ERROR);
            }
            if (array_key_exists('reward_text', $b)) {
                if ($b['reward_text'] !== null && !valid_text($b['reward_text'], 1, 300)) {
                    fail(400, '報酬・謝礼欄は300文字以内で入力してください');
                }
                $fields[] = 'reward_text = ?';
                $args[] = $b['reward_text'] !== null ? trim($b['reward_text']) : null;
            }
            $regions = null;
            if (array_key_exists('area', $b)) {
                if ($b['area'] !== null && !valid_rectangle($b['area'])) {
                    fail(400, '対象エリアは矩形（ポリゴン）で指定してください');
                }
                $regions = request_region_codes($b['area']);
                $fields[] = 'area_geojson = ?';
                $args[] = json_encode($b['area'], JSON_UNESCAPED_UNICODE);
            }
            if (!$fields) {
                fail(400, '変更項目がありません');
            }
            $fields[] = 'updated_at = ?';
            $args[] = now();
            $args[] = $id;
            $stmt = $db->prepare('UPDATE requests SET ' . implode(', ', $fields) . ' WHERE id = ?');
            $db->beginTransaction();
            try {
                $stmt->execute($args);
                if ($regions !== null) replace_request_regions($db, $id, $regions);
                log_event($db, $id, null, (int)$me['id'], 'edit', null);
                $db->commit();
            } catch (Throwable $e) {
                $db->rollBack();
                throw $e;
            }
            out(['request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }
    }

    // 依頼へのいいね（同じユーザーは1件につき1回、ON/OFFは冪等）
    if (preg_match('#^/requests/(\d+)/support$#', $route, $m) && $method === 'POST') {
        $me = require_login($db);
        require_csrf();
        $id = (int)$m[1];
        $req = fetch_request($db, $id);
        if (!$req) {
            fail(404, '依頼が見つかりません');
        }
        $b = body_json();
        if (!isset($b['active']) || !is_bool($b['active'])) {
            fail(400, 'active は真偽値で指定してください');
        }
        if ((int)$req['user_id'] === (int)$me['id']) {
            fail(403, '自分の依頼にはいいねできません');
        }
        if ($b['active'] && $req['status'] === 'withdrawn') {
            fail(409, '取り下げ済みの依頼にはいいねできません');
        }
        if ($b['active']) {
            $insertSql = str_starts_with($config['db_dsn'], 'sqlite:')
                ? 'INSERT OR IGNORE INTO likes (request_id, user_id, created_at) VALUES (?, ?, ?)'
                : 'INSERT IGNORE INTO likes (request_id, user_id, created_at) VALUES (?, ?, ?)';
            $db->prepare($insertSql)->execute([$id, $me['id'], now()]);
        } else {
            $db->prepare('DELETE FROM likes WHERE request_id = ? AND user_id = ?')->execute([$id, $me['id']]);
        }
        $stmt = $db->prepare('SELECT COUNT(*) FROM likes WHERE request_id = ?');
        $stmt->execute([$id]);
        out(['support_count' => (int)$stmt->fetchColumn(), 'supported_by_me' => $b['active']]);
    }

    // Phase 2: 承認済み成果へのいいね（自己評価は禁止）
    if (preg_match('#^/assignments/(\d+)/like$#', $route, $m) && $method === 'POST') {
        $me = require_login($db);
        require_csrf();
        $id = (int)$m[1];
        $stmt = $db->prepare(
            'SELECT a.id, a.user_id, a.status, r.status AS request_status
             FROM assignments a JOIN requests r ON r.id = a.request_id WHERE a.id = ?'
        );
        $stmt->execute([$id]);
        $assignment = $stmt->fetch();
        if (!$assignment) {
            fail(404, '成果が見つかりません');
        }
        if ((int)$assignment['user_id'] === (int)$me['id']) {
            fail(403, '自分の成果にはいいねできません');
        }
        $b = body_json();
        if (!isset($b['active']) || !is_bool($b['active'])) {
            fail(400, 'active は真偽値で指定してください');
        }
        if ($b['active'] && ($assignment['status'] !== 'approved' || $assignment['request_status'] === 'withdrawn')) {
            fail(409, '承認済みの成果にのみいいねできます');
        }
        if ($b['active']) {
            $insertSql = str_starts_with($config['db_dsn'], 'sqlite:')
                ? 'INSERT OR IGNORE INTO likes (assignment_id, user_id, created_at) VALUES (?, ?, ?)'
                : 'INSERT IGNORE INTO likes (assignment_id, user_id, created_at) VALUES (?, ?, ?)';
            $db->prepare($insertSql)->execute([$id, $me['id'], now()]);
        } else {
            $db->prepare('DELETE FROM likes WHERE assignment_id = ? AND user_id = ?')->execute([$id, $me['id']]);
        }
        $stmt = $db->prepare('SELECT COUNT(*) FROM likes WHERE assignment_id = ?');
        $stmt->execute([$id]);
        out(['like_count' => (int)$stmt->fetchColumn(), 'liked_by_me' => $b['active']]);
    }

    // 参加受付の締め切り（依頼者のみ。冪等。status は変更しない）
    if (preg_match('#^/requests/(\d+)/close-registration$#', $route, $m) && $method === 'POST') {
        $me = require_login($db);
        require_csrf();
        $id = (int)$m[1];
        $req = fetch_request($db, $id);
        if (!$req) {
            fail(404, '依頼が見つかりません');
        }
        if ((int)$req['user_id'] !== (int)$me['id']) {
            fail(403, '依頼者のみ参加受付を締め切れます');
        }
        if (in_array($req['status'], ['completed', 'withdrawn'], true)) {
            fail(409, $req['status'] === 'withdrawn' ? '取り下げ済みの依頼は参加受付を締め切れません' : '完了済みの依頼は参加受付を締め切れません');
        }
        if (!(int)$req['registration_closed']) {
            $stmt = $db->prepare('UPDATE requests SET registration_closed = 1, updated_at = ? WHERE id = ?');
            $stmt->execute([now(), $id]);
            log_event($db, $id, null, (int)$me['id'], 'registration_closed', null);
        }
        out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
    }

    if (preg_match('#^/requests/(\d+)/(withdraw|join|leave|report|review|complete)$#', $route, $m) && $method === 'POST') {
        $id = (int)$m[1];
        $action = $m[2];
        $me = require_login($db);
        require_csrf();
        $req = fetch_request($db, $id);
        if (!$req) {
            fail(404, '依頼が見つかりません');
        }
        $isOwner = (int)$req['user_id'] === (int)$me['id'];

        $myAssignment = null;
        $stmt = $db->prepare('SELECT * FROM assignments WHERE request_id = ? AND user_id = ?');
        $stmt->execute([$id, $me['id']]);
        $myAssignment = $stmt->fetch() ?: null;

        if ($action === 'withdraw') {
            if (!$isOwner) {
                fail(403, '依頼者のみ取り下げできます');
            }
            if ($req['status'] === 'withdrawn') {
                fail(409, 'すでに取り下げ済みです');
            }
            $stmt = $db->prepare('UPDATE requests SET status = ?, updated_at = ? WHERE id = ?');
            $stmt->execute(['withdrawn', now(), $id]);
            log_event($db, $id, null, (int)$me['id'], 'withdraw', null);
            out(['request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }

        if ($action === 'join') {
            if (request_expired($req)) fail(409, 'このクエストの参加期限は終了しました');
            if (in_array($req['status'], ['completed', 'withdrawn'], true)) {
                fail(409, 'この依頼は参加を受け付けていません');
            }
            if ((int)($req['registration_closed'] ?? 0) === 1) {
                fail(409, '参加受付は締め切られました');
            }
            if ($myAssignment) {
                fail(409, 'すでに参加しています');
            }
            if (isset($req['daily_topics'])) {
                $utc = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? 'UTC_TIMESTAMP()' : 'CURRENT_TIMESTAMP';
                $stmt = submission_query($db, "INSERT INTO assignments (request_id, user_id, status, created_at, updated_at)
                    SELECT id, ?, 'joined', ?, ? FROM requests WHERE id = ? AND expires_at > $utc
                    AND registration_closed = 0 AND status NOT IN ('withdrawn', 'completed')", [$me['id'], now(), now(), $id]);
                if (!$stmt->rowCount()) fail(409, 'このクエストの参加期限は終了しました');
            } else {
                submission_query($db, 'INSERT INTO assignments (request_id, user_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
                    [$id, $me['id'], 'joined', now(), now()]);
            }
            $assignmentId = (int)$db->lastInsertId();
            log_event($db, $id, $assignmentId, (int)$me['id'], 'join', null);
            recompute_status($db, $id);
            out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }

        if ($action === 'leave') {
            if (!$myAssignment) {
                fail(409, '参加していません');
            }
            if (!in_array($myAssignment['status'], ['joined', 'changes_requested'], true)) {
                fail(409, '報告済み・承認済みの参加は解除できません');
            }
            $stmt = $db->prepare('DELETE FROM assignment_changesets WHERE assignment_id = ?');
            $stmt->execute([$myAssignment['id']]);
            $stmt = $db->prepare('DELETE FROM assignments WHERE id = ?');
            $stmt->execute([$myAssignment['id']]);
            log_event($db, $id, null, (int)$me['id'], 'leave', null);
            recompute_status($db, $id);
            out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }

        if ($action === 'report') {
            if (!$myAssignment) {
                fail(403, '参加しているマッパーのみ報告できます');
            }
            if (in_array($req['status'], ['withdrawn', 'completed'], true)) {
                fail(409, $req['status'] === 'withdrawn' ? '取り下げ済みの依頼には報告できません' : '完了済みの依頼には報告できません');
            }
            if (!in_array($myAssignment['status'], ['joined', 'changes_requested'], true)) {
                fail(409, 'この参加はすでに報告済みです');
            }
            $b = body_json();
            $dailyTopic = null;
            if (isset($req['daily_topics'])) {
                if (request_expired($req)) fail(409, 'デイリークエストの報告期限は終了しました');
                $dailyTopic = $b['daily_topic_id'] ?? null;
                $choices = json_decode($req['daily_topics'], true, 512, JSON_THROW_ON_ERROR);
                if (!in_array($dailyTopic, array_column($choices, 'id'), true)) {
                    fail(400, '今日のお題を1つ選んでください');
                }
            } elseif (array_key_exists('daily_topic_id', $b)) {
                fail(400, 'この依頼にはデイリーのお題を指定できません');
            }
            $facilities = quest_facilities($db, $id);
            $comment = $b['comment'] ?? null;
            if ($facilities && is_string($comment) && trim($comment) === '') $comment = null;
            if ((!$facilities || $comment !== null) && !valid_text($comment, 1, 2000)) {
                fail(400, '報告コメントは1〜2000文字で入力してください');
            }
            $changesets = $b['changeset_ids'] ?? [];
            if (!is_array($changesets) || (!isset($req['expires_at']) && count($changesets) < 1) || count($changesets) > 50) {
                fail(400, isset($req['expires_at']) ? 'Changeset ID は50件まで指定できます' : 'Changeset ID を1〜50件指定してください');
            }
            $csIds = [];
            foreach ($changesets as $c) {
                $ci = filter_var($c, FILTER_VALIDATE_INT);
                if ($ci === false || $ci <= 0) {
                    fail(400, 'Changeset ID は正の整数で指定してください');
                }
                $csIds[(int)$ci] = true;
            }
            $db->beginTransaction();
            try {
                if ($dailyTopic !== null) {
                    $mysql = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
                    if ($mysql) submission_query($db, 'SELECT id FROM requests WHERE id = ? FOR UPDATE', [$id])->fetchColumn();
                    $utc = $mysql ? 'UTC_TIMESTAMP()' : 'CURRENT_TIMESTAMP';
                    $stmt = submission_query($db, "UPDATE assignments SET status = 'reported', updated_at = ?, daily_topic_id = ?
                        WHERE id = ? AND status = ? AND EXISTS (
                            SELECT 1 FROM requests WHERE id = ? AND expires_at > $utc AND status NOT IN ('withdrawn', 'completed')
                        )", [now(), $dailyTopic, $myAssignment['id'], $myAssignment['status'], $id]);
                } else {
                    $stmt = submission_query($db, 'UPDATE assignments SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
                        ['reported', now(), $myAssignment['id'], $myAssignment['status']]);
                }
                if ($stmt->rowCount() !== 1) {
                    $db->rollBack();
                    fail(409, '報告状態が変わったか、報告期限が終了しました');
                }
                if ($facilities) {
                    submission_query($db, 'DELETE FROM assignment_changesets WHERE assignment_id = ?', [$myAssignment['id']]);
                }
                $insert = str_starts_with($config['db_dsn'], 'sqlite:') ? 'INSERT OR IGNORE' : 'INSERT IGNORE';
                $ins = $db->prepare($insert . ' INTO assignment_changesets (assignment_id, changeset_id, created_at) VALUES (?, ?, ?)');
                foreach (array_keys($csIds) as $ci) {
                    $ins->execute([$myAssignment['id'], $ci, now()]);
                }
                log_event($db, $id, (int)$myAssignment['id'], (int)$me['id'], 'report', $comment !== null ? trim($comment) : null);
                recompute_status($db, $id);
                $db->commit();
            } catch (Throwable $e) {
                $db->rollBack();
                throw $e;
            }
            out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }

        if ($action === 'review') {
            if (isset($req['daily_topics'])) fail(403, 'デイリークエストは日付が変わると自動で完了します');
            $facilities = quest_facilities($db, $id);
            if (!can_review_request($config, $me, $req, $facilities)) {
                fail(403, '依頼者のみ確認できます');
            }
            $b = body_json();
            $assignmentId = filter_var($b['assignment_id'] ?? null, FILTER_VALIDATE_INT);
            $act = $b['action'] ?? '';
            if ($assignmentId === false || !in_array($act, ['approve', 'request_changes'], true)) {
                fail(400, 'assignment_id と action（approve / request_changes）が必要です');
            }
            $comment = $b['comment'] ?? null;
            if ($comment !== null && !valid_text($comment, 1, 2000)) {
                fail(400, 'コメントは2000文字以内で入力してください');
            }
            $stmt = $db->prepare('SELECT * FROM assignments WHERE id = ? AND request_id = ?');
            $stmt->execute([(int)$assignmentId, $id]);
            $target = $stmt->fetch();
            if (!$target) {
                fail(404, '対象の参加が見つかりません');
            }
            $selfReview = (int)$target['user_id'] === (int)$me['id'];
            if ($selfReview && (!$isOwner || $act !== 'approve')) {
                fail(409, '自分の報告は、依頼者として承認する場合のみ操作できます');
            }
            if ($target['status'] !== 'reported') {
                fail(409, '報告済みの参加のみ確認できます');
            }
            $version = null;
            $links = [];
            if ($facilities || isset($b['report_version'])) {
                $version = submission_id($b['report_version'] ?? null);
                if (!$version || (int)submission_query($db, "SELECT MAX(id) FROM review_events WHERE assignment_id = ? AND event_type = 'report'",
                    [$target['id']])->fetchColumn() !== $version) {
                    fail(409, '報告が更新されました。再読み込みしてください');
                }
                if ($act === 'approve' && $facilities &&
                    (!empty($b['links']) || quest_review_candidates($db, $id))) {
                    $changesets = submission_query($db, 'SELECT changeset_id FROM assignment_changesets WHERE assignment_id = ?',
                        [$target['id']])->fetchAll(PDO::FETCH_COLUMN);
                    $links = review_quest_links($b['links'] ?? null, array_map('intval', $changesets));
                }
            }
            $comment = $comment !== null ? trim($comment) : null;
            $next = $act === 'approve' ? 'approved' : 'changes_requested';
            $db->beginTransaction();
            $updated = submission_query($db, "UPDATE assignments SET status = ?, updated_at = ?
                WHERE id = ? AND status = 'reported'", [$next, now(), $target['id']]);
            if ($updated->rowCount() !== 1 || ($version && (int)submission_query($db,
                "SELECT MAX(id) FROM review_events WHERE assignment_id = ? AND event_type = 'report'", [$target['id']])->fetchColumn() !== $version)) {
                $db->rollBack();
                fail(409, '報告状態が変わりました');
            }
            if ($links) {
                record_quest_results($db, $id, (int)$me['id'], $links, $comment);
            }
            log_event($db, $id, (int)$target['id'], (int)$me['id'], $act, $comment);
            recompute_status($db, $id);
            $db->commit();
            out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id))]);
        }

        if ($action === 'complete') {
            if (!$isOwner) {
                fail(403, '依頼者のみ完了にできます');
            }
            if (in_array($req['status'], ['completed', 'withdrawn'], true)) {
                fail(409, $req['status'] === 'withdrawn' ? '取り下げ済みの依頼は完了にできません' : 'すでに完了済みです');
            }
            $stmt = $db->prepare('UPDATE requests SET status = ?, updated_at = ? WHERE id = ?');
            $stmt->execute(['completed', now(), $id]);
            log_event($db, $id, null, (int)$me['id'], 'complete', null);
            $stmt = $db->prepare(
                "SELECT a.user_id, a.status, u.display_name
                 FROM assignments a JOIN users u ON u.id = a.user_id
                 WHERE a.request_id = ? AND a.status IN ('joined', 'changes_requested', 'reported')
                 ORDER BY a.id"
            );
            $stmt->execute([$id]);
            $pending = [];
            foreach ($stmt->fetchAll() as $row) {
                $pending[] = ['user_id' => (int)$row['user_id'], 'display_name' => $row['display_name'], 'status' => $row['status']];
            }
            out(['ok' => true, 'request' => present_request(fetch_request($db, $id), request_assignment_counts($db, $id)), 'pending_participants' => ['count' => count($pending), 'participants' => $pending]]);
        }
    }

    fail(404, 'not found');
}
