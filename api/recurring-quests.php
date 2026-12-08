<?php
declare(strict_types=1);

/** The date in the occurrence key is local to the guild. Expiry is stored in UTC. */
function recurring_quest_period(string $kind, DateTimeImmutable $clock): array
{
    $today = $clock->setTimezone(new DateTimeZone('Asia/Tokyo'))->setTime(0, 0);
    $weekly = $kind === 'weekly';
    $start = $weekly ? $today->modify('monday this week') : $today;
    $end = $start->modify($weekly ? '+1 week' : '+1 day');
    return [$kind . ':' . $start->format('Y-m-d'),
        $end->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d H:i:s')];
}

function request_expired(array $request): bool
{
    return isset($request['expires_at'])
        && !in_array($request['status'], ['completed', 'withdrawn'], true)
        && $request['expires_at'] <= gmdate('Y-m-d H:i:s');
}

function select_daily_topics(PDO $db, array $templates, string $period): array
{
    $topics = json_decode(file_get_contents(__DIR__ . '/daily-quest-topics.json'), true, 512, JSON_THROW_ON_ERROR);
    foreach ($templates as $template) {
        if ($template['quest_kind'] !== 'daily') continue;
        $topics[] = [
            'id' => 'template:' . $template['id'],
            'title' => $template['title'],
            'category' => $template['category'],
            'description' => $template['description'],
            'difficulty' => $template['difficulty'],
            'verification_method' => $template['verification_method'],
        ];
    }
    $lastUsed = [];
    $history = $db->query('SELECT period_key, topics FROM daily_quest_days ORDER BY period_key DESC LIMIT 100');
    foreach ($history as $day) {
        foreach (json_decode($day['topics'], true, 512, JSON_THROW_ON_ERROR) as $topic) {
            $lastUsed[$topic['id']] ??= $day['period_key'];
        }
    }
    usort($topics, static fn($left, $right) =>
        [$lastUsed[$left['id']] ?? '', hash('sha256', $period . $left['id'])] <=>
        [$lastUsed[$right['id']] ?? '', hash('sha256', $period . $right['id'])]);
    $choices = [];
    foreach ($topics as $topic) {
        $choices[$topic['category']] ??= $topic;
        if (count($choices) === 3) break;
    }
    return array_values($choices);
}

function finalize_daily_quests(PDO $db, int $ownerId, string $period, string $now, string $lock): void
{
    $days = submission_query($db, 'SELECT period_key, request_id FROM daily_quest_days
        WHERE period_key < ? AND finalized_at IS NULL ORDER BY period_key', [$period])->fetchAll();
    foreach ($days as $day) {
        if ($day['request_id'] !== null) {
            $id = (int)$day['request_id'];
            $request = submission_query($db, 'SELECT status, expires_at FROM requests WHERE id = ?' . $lock, [$id])->fetch();
            if ($request && $request['expires_at'] > $now) continue;
            if ($request && $request['status'] !== 'withdrawn') {
                $assignments = submission_query($db, "SELECT id FROM assignments
                    WHERE request_id = ? AND status = 'reported' AND daily_topic_id IS NOT NULL ORDER BY id" . $lock, [$id]);
                foreach ($assignments->fetchAll(PDO::FETCH_COLUMN) as $assignmentId) {
                    submission_query($db, "UPDATE assignments SET status = 'approved', updated_at = ? WHERE id = ?", [$now, $assignmentId]);
                    log_event($db, $id, (int)$assignmentId, $ownerId, 'daily_complete', null);
                }
            }
        }
        submission_query($db, 'UPDATE daily_quest_days SET finalized_at = ? WHERE period_key = ?', [$now, $day['period_key']]);
    }
}

function generate_recurring_quests(PDO $db, DateTimeImmutable $clock): int
{
    $mysql = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
    $db->beginTransaction();
    try {
        $lock = $mysql ? ' FOR UPDATE' : '';
        // The system account serializes issuance and finalization across CLI runs.
        $ownerSql = 'INSERT INTO users (osm_user_id, display_name, created_at) VALUES (0, ?, ?)';
        $ownerSql .= $mysql ? ' ON DUPLICATE KEY UPDATE id = id' : ' ON CONFLICT (osm_user_id) DO NOTHING';
        submission_query($db, $ownerSql, ['ギルド', now()]);
        $ownerId = (int)$db->query('SELECT id FROM users WHERE osm_user_id = 0' . $lock)->fetchColumn();
        $templates = $db->query('SELECT * FROM quest_templates WHERE enabled = 1 ORDER BY id')->fetchAll();
        [$period, $expiry] = recurring_quest_period('daily', $clock);
        finalize_daily_quests($db, $ownerId, $period, $clock->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d H:i:s'), $lock);
        $created = 0;
        $dailyExists = submission_query($db, 'SELECT 1 FROM daily_quest_days WHERE period_key = ?', [$period])->fetchColumn();
        // Keep previously issued requests intact if upgrading during a live day.
        $legacyDaily = submission_query($db, 'SELECT 1 FROM quest_occurrences WHERE period_key = ? LIMIT 1', [$period])->fetchColumn();
        if (!$dailyExists && !$legacyDaily) {
            $choices = select_daily_topics($db, $templates, $period);
            $id = create_mapping_request($db, $ownerId, '本日のデイリークエスト',
                '3つのお題から1つ選び、確認した内容を報告してください。調べた結果、変更が不要だった場合も報告できます。',
                'その他', null, null);
            submission_query($db, "UPDATE requests SET quest_kind = 'daily', expires_at = ? WHERE id = ?", [$expiry, $id]);
            submission_query($db, 'INSERT INTO daily_quest_days (period_key, request_id, topics) VALUES (?, ?, ?)',
                [$period, $id, json_encode($choices, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE)]);
            $created++;
        }
        foreach ($templates as $template) {
            if ($template['quest_kind'] !== 'weekly') continue;
            [$key, $expiry] = recurring_quest_period('weekly', $clock);
            $params = [$template['id'], $key];
            if (submission_query($db, 'SELECT 1 FROM quest_occurrences WHERE template_id = ? AND period_key = ?', $params)->fetchColumn()) {
                continue;
            }
            $id = create_mapping_request($db, $ownerId, $template['title'], $template['description'],
                $template['category'], null, null, $template['difficulty']);
            submission_query($db, "UPDATE requests SET quest_kind = 'weekly', expires_at = ?, verification_method = ? WHERE id = ?",
                [$expiry, $template['verification_method'], $id]);
            submission_query($db, 'INSERT INTO quest_occurrences (template_id, period_key, request_id) VALUES (?, ?, ?)', [...$params, $id]);
            $created++;
        }
        $db->commit();
        return $created;
    } catch (Throwable $error) {
        $db->rollBack();
        throw $error;
    }
}

function route_quest_templates(PDO $db, string $method, string $route): void
{
    $base = '/admin/quests/templates';
    if ($route === $base && $method === 'GET') {
        $rows = $db->query('SELECT * FROM quest_templates ORDER BY id DESC')->fetchAll();
        foreach ($rows as &$row) {
            $row['id'] = (int)$row['id'];
            $row['enabled'] = (bool)$row['enabled'];
        }
        unset($row);
        out(['items' => $rows]);
    }

    $create = $route === $base && $method === 'POST';
    $id = $method === 'PATCH' && preg_match('#^/admin/quests/templates/([1-9][0-9]*)$#D', $route, $match)
        ? submission_id($match[1]) : null;
    if (!$create && !$id) fail(404, 'テンプレートが見つかりません');
    $body = body_json();
    foreach (['title' => 120, 'description' => 5000, 'verification_method' => 2000] as $field => $max) {
        if (!valid_text($body[$field] ?? null, 1, $max)) fail(400, 'タイトル・説明・報告の確認方法を入力してください');
    }
    if (!in_array($body['quest_kind'] ?? null, ['daily', 'weekly'], true)
        || !in_array($body['category'] ?? null, CATEGORIES, true) || !is_bool($body['enabled'] ?? null)) {
        fail(400, '周期・カテゴリ・自動発行の設定が不正です');
    }
    $values = [$body['quest_kind'], trim($body['title']), trim($body['description']), $body['category'],
        request_difficulty($body['difficulty'] ?? null), trim($body['verification_method']), (int)$body['enabled']];
    if ($create) {
        submission_query($db, 'INSERT INTO quest_templates (quest_kind, title, description, category, difficulty,
            verification_method, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)', $values);
        out(['id' => (int)$db->lastInsertId()], 201);
    }
    if (!submission_query($db, 'SELECT 1 FROM quest_templates WHERE id = ?', [$id])->fetchColumn()) {
        fail(404, 'テンプレートが見つかりません');
    }
    submission_query($db, 'UPDATE quest_templates SET quest_kind = ?, title = ?, description = ?, category = ?,
        difficulty = ?, verification_method = ?, enabled = ? WHERE id = ?', [...$values, $id]);
    out(['id' => $id]);
}
