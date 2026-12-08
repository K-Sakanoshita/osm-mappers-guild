#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

test_dir=$(mktemp -d)
cleanup() {
    if [[ -n ${server_pid:-} ]]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
    fi
    rm -rf -- "$test_dir"
}
trap cleanup EXIT

mkdir -p "$test_dir/www/api" "$test_dir/sessions"
cp -R api/index.php api/submission-handlers.php api/request-regions.php api/recurring-quests.php api/daily-quest-topics.json api/region-data "$test_dir/www/api/"
# Replace only the upstream transport in the temporary API copy. The tests
# exercise the result validation and transitions without depending on OSM.
sed -i 's/\[\$code, \$data\] = http_get_json("https:\/\/api.openstreetmap.org\/api\/0.6\/\$type\/\$id.json");/[$code, $data] = match ($id) { 1, 9007199254740993 => [200, ["elements" => [["type" => $type, "id" => $id]]]], 2 => [410, []], default => [503, []] };/' "$test_dir/www/api/submission-handlers.php"
if ! grep -Fq 'match ($id)' "$test_dir/www/api/submission-handlers.php"; then
    echo "OSM transport fixture could not be installed" >&2
    exit 1
fi
sed -i '/curl_init("https:\/\/api.openstreetmap.org\/api\/0.6\/changeset\/\$id\/download")/i\    return match ($id) { 9 => \x27<osmChange><delete><node id="2" version="2"/></delete></osmChange>\x27, 10 => \x27<osmChange><create><node id="1" version="1"/><way id="9007199254740993" version="1"/></create></osmChange>\x27, default => \x27<osmChange/>\x27 };' "$test_dir/www/api/submission-handlers.php"
sed -i 's/generate_recurring_quests($db, new DateTimeImmutable())/generate_recurring_quests($db, new DateTimeImmutable($argv[2] ?? "now"))/' "$test_dir/www/api/index.php"
cat > "$test_dir/www/api/config.php" <<'PHP'
<?php
return [
    // 旧設定が残っていても開発用ログインは無効であることを確認する。
    'app_env' => 'dev',
    'db_dsn' => 'sqlite:' . dirname(__DIR__, 2) . '/guild.sqlite',
    'db_user' => '',
    'db_pass' => '',
    'cookie_samesite' => 'Lax',
    'osm_client_id' => 'test-client',
    'hidden_guild_names' => ['非表示サンプル'],
    'submission_admin_osm_ids' => [1001, 3003],
    'submission_apps' => [
        'other-app' => ['origin' => 'https://other.example'],
        'machi-scrapbook' => [
            'origin' => ['https://machi-scrapbook.openacrossbase.net'],
            'return_url' => 'https://machi-scrapbook.openacrossbase.net/',
        ],
    ],
];
PHP

: > "$test_dir/server.log"
php -d "session.save_path=$test_dir/sessions" -S 127.0.0.1:8099 -t "$test_dir/www" > "$test_dir/server.log" 2>&1 &
server_pid=$!
for ((attempt = 0; attempt < 50; attempt++)); do
    if [[ $(<"$test_dir/server.log") == *"Development Server "*" started"* ]]; then
        break
    fi
    if ! kill -0 "$server_pid" 2>/dev/null; then
        break
    fi
    sleep 0.1
done
if [[ $(<"$test_dir/server.log") != *"Development Server "*" started"* ]] || ! python3 tests/smoke_test.py "$test_dir"; then
    cat "$test_dir/server.log" >&2
    exit 1
fi
