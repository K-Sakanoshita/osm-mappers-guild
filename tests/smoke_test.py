#!/usr/bin/env python3
"""OSM Mappers Guild API スモークテスト（tests/run_smoke_test.sh から実行）。"""
import json, sys, urllib.request, urllib.error, http.cookiejar
from urllib.parse import urlencode
from pathlib import Path
from datetime import datetime, timedelta, timezone
import sqlite3
import subprocess

BASE = "http://127.0.0.1:8099/api/index.php"
TEST_DIR = Path(sys.argv[1])
passed = failed = 0

def client():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def authenticated_client(user_id):
    session_id = subprocess.check_output([
        "php", "-d", f"session.save_path={TEST_DIR / 'sessions'}",
        "-r", 'session_start(); $_SESSION["user_id"] = (int)$argv[1]; '
              'session_write_close(); echo session_id();',
        str(user_id),
    ], text=True)
    opener = client()
    opener.addheaders.append(("Cookie", f"MGSESSID={session_id}"))
    return opener

def call(op, method, path, body=None, csrf=None, raw_headers=None):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if csrf:
        req.add_header("X-CSRF-Token", csrf)
    if raw_headers:
        for k, v in raw_headers.items():
            req.add_header(k, v)
    try:
        with op.open(req) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        payload = e.read().decode()
        try:
            return e.code, json.loads(payload or "{}")
        except json.JSONDecodeError:
            return e.code, {"raw": payload}

def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok  {name}")
    else:
        failed += 1
        print(f"FAIL  {name} {extra}")

def rectangle(west, south, east, north):
    return {"type": "Polygon", "coordinates": [[
        [west, south], [east, south], [east, north], [west, north], [west, south],
    ]]}


RECT = {"type": "Polygon", "coordinates": [[[135.49, 34.68], [135.52, 34.68], [135.52, 34.71], [135.49, 34.71], [135.49, 34.68]]]}

with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    schema = Path(__file__).resolve().parents[1] / "db/schema.sqlite.sql"
    db.executescript(schema.read_text(encoding="utf-8"))
    db.executemany(
        "INSERT INTO users (id, osm_user_id, display_name, created_at) VALUES (?, ?, ?, datetime('now'))",
        [(1, 1001, "依頼者A"), (2, 2002, "マッパーB"), (3, 3003, "マッパーC"), (4, 4004, "マッパーD")],
    )
db.close()

# --- health / me
anon = client()
s, d = call(anon, "GET", "/health")
check("health", s == 200 and d.get("ok") is True, str(d))
s, d = call(anon, "GET", "/me")
check("me (logged out)", s == 200 and d.get("user") is None and "dev_login_enabled" not in d, str(d))
s, d = call(anon, "POST", "/auth/dev-login",
            {"osm_user_id": 1001, "display_name": "依頼者A"}, d["csrf_token"])
check("removed login route -> 404", s == 404, str(d))

# --- 未ログインの変更は401
s, d = call(anon, "POST", "/requests", {"title": "x"})
check("POST while logged out -> 401", s == 401, str(s))

# --- 依頼者Aのテストセッション
A = authenticated_client(1)
s, d = call(A, "GET", "/me"); csrfA = d["csrf_token"]
check("me A", d["user"]["osm_user_id"] == 1001, str(d))

# ログイン済みでもCSRFトークンなしの変更は403
s, d = call(A, "POST", "/requests", {
    "title": "CSRFなし", "description": "x", "category": "建物", "area": RECT})
check("POST without CSRF (logged in) -> 403", s == 403, str(s))

# --- 依頼作成（正常・異常）
s, d = call(A, "POST", "/requests", {
    "title": "三国駅周辺の店舗を確認", "description": "駅前の店舗の営業時間を確認してください",
    "category": "店舗・施設", "reward_text": "交通費実費", "area": RECT}, csrfA)
check("create request", s == 201 and d["request"]["status"] == "open", str(d))
req_id = d["request"]["id"]

s, d = call(A, "POST", "/requests", {
    "title": "不正な範囲", "description": "x", "category": "建物",
    "area": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}}, csrfA)
check("create with bad area -> 400", s == 400, str(s))

s, d = call(A, "POST", "/requests", {
    "title": "カテゴリ不正", "description": "x", "category": "存在しない", "area": RECT}, csrfA)
check("create with bad category -> 400", s == 400, str(s))

# 2件目（同時参加テスト用）
s, d = call(A, "POST", "/requests", {
    "title": "公園の遊具を点検", "description": "遊具の有無を確認", "category": "公園・緑地", "area": RECT}, csrfA)
req2_id = d["request"]["id"]
check("create request 2", s == 201, str(d))

# --- マッパーBのテストセッション
B = authenticated_client(2)
s, d = call(B, "GET", "/me"); csrfB = d["csrf_token"]
check("me B", d["user"]["osm_user_id"] == 2002, str(d))

# --- ギルド名は本人のプロフィールに保存し、候補には名前だけを公開
def guild_names(**params):
    return call(anon, "GET", "/guild-names?" + urllib.parse.urlencode(params))

def set_guild(op, csrf, name, **extra):
    return call(op, "PATCH", "/me/guild-name", {"guild_name": name, **extra}, csrf)

check("guild names initially empty", guild_names() == (200, {"items": [], "next_after": None}))
check("guild setting requires login", set_guild(anon, None, "北摂マッパーズ")[0] == 401)
check("guild setting requires CSRF", set_guild(A, None, "北摂マッパーズ")[0] == 403)
check("guild setting rejects other user ID", set_guild(A, csrfA, "北摂マッパーズ", user_id=2)[0] == 400)
for bad in ["<script>", "abc\u202e", "あ" * 41, ["名前"], "非表示サンプル"]:
    check(f"invalid guild name {bad!r}", set_guild(A, csrfA, bad)[0] == 400)
check("guild setting trims spaces", set_guild(A, csrfA, "　北摂マッパーズ ") == (200, {"guild_name": "北摂マッパーズ"}))
check("another user can use the same name", set_guild(B, csrfB, "北摂マッパーズ")[0] == 200)
check("duplicate guild names are collapsed", guild_names(q="マッパー") == (200, {"items": ["北摂マッパーズ"], "next_after": None}))
check("guild search with no results", guild_names(q="存在しない") == (200, {"items": [], "next_after": None}))
check("guild setting rate limit", set_guild(A, csrfA, "関西地図師")[0] == 429)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.execute("UPDATE users SET guild_name_updated_at = '2000-01-01 00:00:00' WHERE id = 1")
    db.execute("UPDATE users SET guild_name = '非表示サンプル' WHERE id = 3")
check("guild name can be renamed", set_guild(A, csrfA, "関西地図師")[0] == 200)
s, d = call(B, "GET", "/me")
check("guild rename preserves the other user and OSM display name",
      s == 200 and d["user"]["guild_name"] == "北摂マッパーズ" and d["user"]["display_name"] == "マッパーB")
s, d = guild_names(limit=1)
check("guild name first page carries a cursor", s == 200 and d == {"items": ["北摂マッパーズ"], "next_after": "北摂マッパーズ"}, str(d))
check("guild name cursor and moderation", guild_names(after=d["next_after"], limit=1) == (200, {"items": ["関西地図師"], "next_after": None}))
check("guild name can be cleared", set_guild(B, csrfB, None) == (200, {"guild_name": None}))
check("unused guild name disappears", guild_names() == (200, {"items": ["関西地図師"], "next_after": None}))
set_guild(A, csrfA, None)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.execute("UPDATE users SET guild_name = NULL WHERE id = 3")

# --- 参加フロー
s, d = call(B, "POST", f"/requests/{req_id}/join", {}, csrfB)
check("B join", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(B, "POST", f"/requests/{req_id}/join", {}, csrfB)
check("B join twice -> 409", s == 409, str(s))
s, d = call(B, "POST", f"/requests/{req2_id}/join", {}, csrfB)
check("B join second request (multi)", s == 200, str(d))

# --- 報告フロー
s, d = call(A, "POST", f"/requests/{req_id}/report", {"comment": "やりました", "changeset_ids": [1]}, csrfA)
check("non-participant report -> 403", s == 403, str(s))
s, d = call(B, "POST", f"/requests/{req_id}/report", {"comment": "報告", "changeset_ids": []}, csrfB)
check("empty changesets -> 400", s == 400, str(d))
s, d = call(B, "POST", f"/requests/{req_id}/report", {"comment": "報告", "changeset_ids": [0]}, csrfB)
check("invalid changeset -> 400", s == 400, str(d))
s, d = call(A, "GET", f"/requests/{req_id}")
check("invalid reports leave assignment unchanged", d["assignments"][0]["status"] == "joined" and not d["assignments"][0]["changeset_ids"], str(d))
s, d = call(B, "POST", f"/requests/{req_id}/report",
            {"comment": "駅前の店舗3件を確認・更新しました", "changeset_ids": [123456, 123457]}, csrfB)
check("B report", s == 200 and d["request"]["status"] == "in_progress"
      and d["request"]["reported_count"] == 1 and d["request"]["has_pending_reports"] is True, str(d))
s, d = call(B, "POST", f"/requests/{req_id}/report", {"comment": "再報告", "changeset_ids": []}, csrfB)
check("B double report -> 409", s == 409, str(s))

# --- 確認フロー（修正依頼→再報告→承認）
s, d = call(B, "POST", f"/requests/{req_id}/review", {"assignment_id": 1, "action": "approve"}, csrfB)
check("non-owner review -> 403", s == 403, str(s))
s, d = call(A, "GET", f"/requests/{req_id}")
aid = d["assignments"][0]["id"]
check("detail has changesets", d["assignments"][0]["changeset_ids"] == [123456, 123457], str(d["assignments"]))
s, d = call(A, "POST", f"/requests/{req_id}/review",
            {"assignment_id": aid, "action": "request_changes", "comment": "西側の店舗もお願いします"}, csrfA)
check("A request_changes", s == 200 and d["request"]["status"] == "in_progress"
      and d["request"]["changes_requested_count"] == 1, str(d))
s, d = call(B, "POST", f"/requests/{req_id}/report",
            {"comment": "西側も確認しました", "changeset_ids": [123999]}, csrfB)
check("B re-report", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(A, "POST", f"/requests/{req_id}/review",
            {"assignment_id": aid, "action": "approve", "comment": "ありがとうございました"}, csrfA)
check("A approve -> in_progress", s == 200 and d["request"]["status"] == "in_progress"
      and d["request"]["all_approved"] is True, str(d))
s, d = call(A, "POST", f"/requests/{req_id}/complete", {}, csrfA)
check("A complete -> completed", s == 200 and d["request"]["status"] == "completed"
      and d["pending_participants"]["count"] == 0, str(d))

# --- 詳細・一覧・認可
s, d = call(anon, "GET", f"/requests/{req_id}")
check("detail events include report/approve",
      any(e["event_type"] == "report" for e in d["events"]) and any(e["event_type"] == "approve" for e in d["events"]), str([e["event_type"] for e in d["events"]]))
check("detail changesets merged", d["assignments"][0]["changeset_ids"] == [123456, 123457, 123999], str(d["assignments"][0]["changeset_ids"]))
check("assignment approved", d["assignments"][0]["status"] == "approved", str(d["assignments"][0]))

s, d = call(A, "POST", f"/requests/{req2_id}/join", {}, csrfA)
check("owner can join own request", s == 200, str(d))
s, d = call(A, "POST", f"/requests/{req2_id}/join", {}, csrfA)
check("owner cannot join twice", s == 409, str(d))
s, d = call(A, "POST", f"/requests/{req2_id}/report", {"comment": "建物を編集", "changeset_ids": []}, csrfA)
check("owner report requires changeset", s == 400, str(d))
s, d = call(A, "POST", f"/requests/{req2_id}/report", {"comment": "建物を編集", "changeset_ids": [123456]}, csrfA)
check("owner can report", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(A, "GET", f"/requests/{req2_id}")
owner_assignment = next(a for a in d["assignments"] if a["user_osm_id"] == 1001)
approved_before = d["request"]["approved_count"]
check("owner report saves changeset", owner_assignment["changeset_ids"] == [123456], str(owner_assignment))
s, d = call(A, "POST", f"/requests/{req2_id}/review",
            {"assignment_id": owner_assignment["id"], "action": "request_changes"}, csrfA)
check("owner cannot return own report", s == 409, str(d))
s, d = call(A, "POST", f"/requests/{req2_id}/review",
            {"assignment_id": owner_assignment["id"], "report_version": owner_assignment["report_version"],
             "action": "approve"}, csrfA)
check("owner can approve own report",
      s == 200 and d["request"]["approved_count"] == approved_before + 1, str(d))
s, d = call(A, "GET", f"/requests/{req2_id}")
check("self-approval records the requester as reviewer",
      s == 200 and next(a for a in d["assignments"] if a["id"] == owner_assignment["id"])["status"] == "approved"
      and any(event["event_type"] == "approve" and event["assignment_id"] == owner_assignment["id"]
              and event["actor_user_id"] == owner_assignment["user_id"] for event in d["events"]), str(d))

s, d = call(B, "PATCH", f"/requests/{req2_id}", {"title": "乗っ取り"}, csrfB)
check("non-owner edit -> 403", s == 403, str(s))
s, d = call(A, "PATCH", f"/requests/{req2_id}", {"title": "公園の遊具を点検（更新）"}, csrfA)
check("owner edit", s == 200 and d["request"]["title"].endswith("（更新）"), str(d))
s, d = call(B, "POST", f"/requests/{req2_id}/support", {"active": True}, csrfB)
check("support before withdrawal", s == 200 and d.get("support_count") == 1, str(d))
s, d = call(A, "POST", f"/requests/{req2_id}/withdraw", {}, csrfA)
check("owner withdraw", s == 200 and d["request"]["status"] == "withdrawn", str(d))
s, d = call(B, "POST", f"/requests/{req2_id}/join", {}, csrfB)
check("join withdrawn -> 409", s == 409, str(s))

s, d = call(anon, "GET", "/requests?status=completed")
check("list filter completed", s == 200 and len(d["requests"]) == 1 and d["requests"][0]["id"] == req_id, str(d)[:200])
s, d = call(B, "GET", "/requests?participating=me")
check("list participating=me", s == 200 and len(d["requests"]) >= 1, str(d)[:200])

# --- Phase 2: 依頼への応援 / 承認済み成果へのいいね
s, d = call(anon, "POST", f"/requests/{req_id}/support", {"active": True})
check("anonymous support -> 401", s == 401, str(d))
s, d = call(A, "POST", f"/requests/{req_id}/support", {"active": True}, csrfA)
check("owner cannot support own request -> 403", s == 403, str(d))
s, d = call(B, "POST", f"/requests/{req_id}/support", {"active": True}, csrfB)
check("support request", s == 200 and d.get("support_count") == 1 and d.get("supported_by_me") is True, str(d))
s, d = call(B, "POST", f"/requests/{req_id}/support", {"active": True}, csrfB)
check("duplicate support is idempotent", s == 200 and d.get("support_count") == 1, str(d))
s, d = call(B, "GET", f"/requests/{req_id}")
check("support status in detail", d.get("supported_by_me") is True and d["request"]["support_count"] == 1, str(d))
s, d = call(anon, "GET", "/requests")
check("support count in list", s == 200 and any(r["id"] == req_id and r["support_count"] == 1 for r in d["requests"]), str(d)[:300])
s, d = call(B, "POST", f"/requests/{req_id}/support", {"active": False}, csrfB)
check("remove support", s == 200 and d.get("support_count") == 0 and d.get("supported_by_me") is False, str(d))
s, d = call(B, "POST", f"/requests/{req2_id}/support", {"active": True}, csrfB)
check("cannot support withdrawn request -> 409", s == 409, str(d))
s, d = call(B, "POST", f"/requests/{req2_id}/support", {"active": False}, csrfB)
check("can remove support after withdrawal", s == 200 and d.get("support_count") == 0, str(d))

s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": True}, csrfA)
check("like approved work", s == 200 and d.get("like_count") == 1 and d.get("liked_by_me") is True, str(d))
s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": True}, csrfA)
check("duplicate like is idempotent", s == 200 and d.get("like_count") == 1, str(d))
s, d = call(B, "POST", f"/assignments/{aid}/like", {"active": True}, csrfB)
check("cannot like own work -> 403", s == 403, str(d))
s, d = call(A, "GET", f"/requests/{req_id}")
check("like count and viewer state in detail", s == 200 and d["assignments"][0]["like_count"] == 1 and d["assignments"][0]["liked_by_me"] is True, str(d["assignments"]))
s, d = call(anon, "GET", f"/requests/{req_id}")
check("like count public and viewer false", s == 200 and d["assignments"][0]["like_count"] == 1 and d["assignments"][0]["liked_by_me"] is False, str(d["assignments"]))
s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": False}, csrfA)
check("remove like", s == 200 and d.get("like_count") == 0 and d.get("liked_by_me") is False, str(d))
s, d = call(A, "GET", f"/requests/{req2_id}")
pending_aid = next(a["id"] for a in d["assignments"] if a["user_osm_id"] == 2002)
s, d = call(A, "POST", f"/assignments/{pending_aid}/like", {"active": True}, csrfA)
check("cannot like unapproved work -> 409", s == 409, str(d))

s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": True}, csrfA)
check("like before withdrawal", s == 200 and d.get("like_count") == 1, str(d))
s, d = call(A, "POST", f"/requests/{req_id}/withdraw", {}, csrfA)
check("withdraw request with liked work", s == 200, str(d))
s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": True}, csrfA)
check("cannot like withdrawn work", s == 409, str(d))
s, d = call(A, "POST", f"/assignments/{aid}/like", {"active": False}, csrfA)
check("can remove like after withdrawal", s == 200 and d.get("like_count") == 0, str(d))

# --- 場所指定なしの依頼
s, d = call(A, "POST", "/requests", {
    "title": "病院を10件追加", "description": "世界中のどこでも対象です",
    "category": "店舗・施設", "area": None}, csrfA)
check("create worldwide request", s == 201 and d["request"]["area"] is None, str(d))
worldwide_id = d["request"]["id"]
worldwide_path = f"/requests/{worldwide_id}"
s, d = call(anon, "GET", "/requests?status=open")
check("list includes worldwide request", s == 200 and any(
    r["id"] == worldwide_id and r["area"] is None for r in d["requests"]), str(d))
s, d = call(anon, "GET", "/requests?status=open&area=worldwide")
check("list worldwide open requests", s == 200 and [r["id"] for r in d["requests"]] == [worldwide_id], str(d))
s, d = call(anon, "GET", "/requests?status=completed&area=worldwide")
check("worldwide filter respects status", s == 200 and d["requests"] == [], str(d))
s, d = call(anon, "GET", "/requests?area=located")
check("list located requests", s == 200 and bool(d["requests"]) and all(
    r["area"] is not None for r in d["requests"]), str(d))
s, d = call(anon, "GET", "/requests?area=unknown")
check("invalid area filter -> 400", s == 400, str(d))
s, d = call(A, "PATCH", worldwide_path, {"area": RECT}, csrfA)
check("add an area to a worldwide request", s == 200 and d["request"]["area"] == RECT, str(d))
s, d = call(A, "PATCH", worldwide_path, {"title": "病院を追加"}, csrfA)
check("editing other fields preserves area", s == 200 and d["request"]["area"] == RECT, str(d))
s, d = call(A, "PATCH", worldwide_path, {"area": None}, csrfA)
check("change back to worldwide", s == 200 and d["request"]["area"] is None, str(d))
s, d = call(anon, "GET", worldwide_path)
check("worldwide request detail", s == 200 and d["request"]["area"] is None, str(d))
s, d = call(B, "POST", worldwide_path + "/join", {}, csrfB)
check("join worldwide request", s == 200, str(d))
s, d = call(B, "POST", worldwide_path + "/report", {
    "comment": "追加しました", "changeset_ids": [123456]}, csrfB)
check("report on worldwide request", s == 200, str(d))

# --- Issue #8: bbox 絞り込み・カーソルページネーション
TS = "2025-01-01 12:00:00"

def rect(w, s, e, n):
    return {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]}

seed = [(101 + i, rect(135.0, 35.0, 135.1, 35.1)) for i in range(60)]      # 地域A (101-160)
seed += [(161 + i, rect(140.0, 40.0, 140.1, 40.1)) for i in range(60)]     # 地域B (161-220)
seed += [(221 + i, None) for i in range(30)]                               # worldwide (221-250)
seed += [
    (251, rect(135.10, 50.0, 135.20, 50.10)),   # bbox西端に境界タッチ
    (252, rect(135.11, 50.0, 135.20, 50.10)),   # bboxと重ならない
    (253, rect(-179.0, -45.0, 179.0, -44.0)),  # 両側に重なる広い矩形
    (254, rect(-178.0, -45.0, -177.0, -44.0)),  # 日付変更線西側
    (255, rect(177.0, -45.0, 178.0, -44.0)),    # 日付変更線東側
    (256, rect(0.0, 0.0, 1.0, 1.0)),            # wrapされない中央
]
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.executemany(
        "INSERT INTO requests (id, user_id, title, description, category, reward_text, area_geojson, status, created_at, updated_at) "
        "VALUES (?, 1, ?, 'seed', 'その他', NULL, ?, 'open', ?, ?)",
        [(rid, f"bboxテスト{rid}", "null" if area is None else json.dumps(area), TS, TS) for rid, area in seed],
    )

def get_requests(params, op=anon):
    return call(op, "GET", "/requests?" + urlencode(params))

B8 = {"status": "open", "category": "その他", "area": "located"}

s, d = get_requests(B8)
check("legacy contract: {requests} max 100, no cursor",
      s == 200 and len(d["requests"]) == 100 and "next_cursor" not in d and d["requests"][0]["id"] == 256, str(d)[:200])

s, d = get_requests({**B8, "bbox": "-180,-90,180,90", "limit": 100})
located_ids = sorted((rid for rid, area in seed if area is not None), reverse=True)
check("limit=100 page 1: 100 items, id DESC, cursor present",
      s == 200 and len(d["requests"]) == 100 and d["next_cursor"] is not None
      and [r["id"] for r in d["requests"]] == located_ids[:100], str(d)[:200])
cursor1 = d["next_cursor"]
s, d = get_requests({**B8, "bbox": "-180,-90,180,90", "limit": 100, "cursor": cursor1})
check("page 2: remaining 26, next_cursor null",
      s == 200 and d["next_cursor"] is None and [r["id"] for r in d["requests"]] == located_ids[100:], str(d)[:200])

s, d = get_requests({**B8, "limit": 1})
c1 = d["next_cursor"]
check("limit=1 first page", s == 200 and [r["id"] for r in d["requests"]] == [256] and c1, str(d))
s, d = get_requests({**B8, "limit": 1, "cursor": c1})
check("limit=1 second page", s == 200 and [r["id"] for r in d["requests"]] == [255] and d["next_cursor"], str(d))

bad_params = [
    {"area": "worldwide", "bbox": "1,2,3,4"},   # area=worldwide と bbox は併用不可
    {"bbox": "abc,2,3,4"},                        # 数値でない
    {"bbox": "1,2,3"},                            # 3値
    {"bbox": "1,2,3,4,5"},                        # 5値
    {"bbox[]": "1,2,3,4"},                        # 配列
    {"bbox": "1e999,2,3,4"},                      # 非有限値
    {"bbox": "1" * 129 + ",2,3,4"},               # 過大な値
    {"bbox": "181,-90,182,90"},                   # 経度範囲超過
    {"bbox": "-181,-90,180,90"},                  # 西端範囲超過
    {"bbox": "1,95,3,90"},                        # 緯度範囲超過
    {"bbox": "1,-91,3,90"},                       # 南端範囲超過
    {"bbox": "1,40,3,40"},                        # south == north
    {"bbox": "1,41,3,40"},                        # south > north
    {"bbox": "1,2,1,3"},                          # 経度スパンゼロ
    {"limit": 0},                                 # limit下限未満
    {"limit": 101},                               # limit上限超過
    {"limit": "abc"},                             # 数値でないlimit
    {"cursor": "2025-02-31 00:00:00|1"},           # 存在しない日付
    {"cursor": "2025-02-28 00:00:00|9999999999999999999"},
    {"cursor[]": cursor1},
]
for i, extra in enumerate(bad_params, 1):
    s, d = get_requests({**B8, **extra})
    check(f"invalid params #{i} -> 400", s == 400, f"{extra} -> {s} {str(d)[:120]}")

s, d = get_requests({**B8, "bbox": "135,35,135.1,35.1"})
check("bbox = region A bounds -> exactly A",
      s == 200 and sorted(r["id"] for r in d["requests"]) == list(range(101, 161)), str(d)[:200])

s, d = get_requests({**B8, "bbox": "135.10,50.05,135.105,50.06"})
check("narrow bbox: touches 251 edge, excludes 252",
      s == 200 and [r["id"] for r in d["requests"]] == [251], str(d)[:200])

s, d = get_requests({**B8, "bbox": "170,-44.5,-170,-44.0"})
check("dateline wrap (west > east): both sides, excludes middle",
      s == 200 and [r["id"] for r in d["requests"]] == [255, 254, 253], str(d)[:200])

s, d = get_requests({"status": "open", "bbox": "134,34,136,36"})
check("bbox without area excludes worldwide",
      s == 200 and [r["id"] for r in d["requests"]] == list(range(160, 100, -1))
      and all(r["area"] is not None for r in d["requests"]), str(d)[:200])

s, d = get_requests({**B8, "bbox": "134,34,136,36", "owner": "me"}, A)
check("bbox + owner=me (A)", s == 200 and [r["id"] for r in d["requests"]] == list(range(160, 100, -1)), str(d)[:200])
s, d = get_requests({**B8, "bbox": "134,34,136,36", "owner": "me"}, B)
check("bbox + owner=me (B) -> empty", s == 200 and d["requests"] == [], str(d)[:200])
s, d = get_requests({"status": "open", "area": "located", "bbox": "135.10,50.05,135.105,50.06", "participating": "me"}, B)
check("bbox + participating=me (B) -> empty", s == 200 and d["requests"] == [], str(d)[:200])
s, d = get_requests({"area": "located", "bbox": "135.51,34.70,135.53,34.72", "participating": "me"}, B)
check("bbox + participating=me (B) matches nearby assignments",
      s == 200 and {r["id"] for r in d["requests"]} == {req_id, req2_id}, str(d)[:200])
s, d = get_requests({"area": "worldwide", "category": "その他", "limit": 1})
check("worldwide page contains worldwide requests only",
      s == 200 and d["next_cursor"] and [r["id"] for r in d["requests"]] == [250]
      and d["requests"][0]["area"] is None, str(d)[:200])

# --- ピース1b: complete エンドポイント
C = authenticated_client(3)
s, d = call(C, "GET", "/me"); csrfC = d["csrf_token"]
check("me C", d["user"]["osm_user_id"] == 3003, str(d))
D = authenticated_client(4)
s, d = call(D, "GET", "/me"); csrfD = d["csrf_token"]
check("me D", d["user"]["osm_user_id"] == 4004, str(d))

# --- 完了フロー（req3）
s, d = call(A, "POST", "/requests", {
    "title": "完了フローテスト", "description": "x", "category": "店舗・施設", "area": RECT}, csrfA)
req3_id = d["request"]["id"]
check("create req3", s == 201 and d["request"]["status"] == "open", str(d))
s, d = call(B, "POST", f"/requests/{req3_id}/join", {}, csrfB)
check("req3: 参加者Aが参加", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(C, "POST", f"/requests/{req3_id}/join", {}, csrfC)
check("req3: 参加者Bが参加", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(B, "POST", f"/requests/{req3_id}/report", {"comment": "A報告", "changeset_ids": [11]}, csrfB)
check("req3: Aが報告 -> in_progressのまま", s == 200 and d["request"]["status"] == "in_progress"
      and d["request"]["reported_count"] == 1 and d["request"]["has_pending_reports"] is True, str(d["request"]))
s, d = call(C, "POST", f"/requests/{req3_id}/report", {"comment": "B報告", "changeset_ids": [12]}, csrfC)
check("req3: Bも報告できる", s == 200 and d["request"]["reported_count"] == 2, str(d["request"]))
s, d = call(D, "POST", f"/requests/{req3_id}/join", {}, csrfD)
check("req3: 新規参加者Cも参加できる", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(D, "POST", f"/requests/{req3_id}/leave", {}, csrfD)
check("req3: 新規参加者は離脱できる", s == 200 and d["request"]["status"] == "in_progress", str(d))
s, d = call(A, "GET", f"/requests/{req3_id}")
r3_a = next(x["id"] for x in d["assignments"] if x["user_osm_id"] == 2002)
r3_b = next(x["id"] for x in d["assignments"] if x["user_osm_id"] == 3003)
s, d = call(A, "POST", f"/requests/{req3_id}/review", {"assignment_id": r3_a, "action": "approve"}, csrfA)
check("req3: Aを承認 -> in_progressのまま", s == 200 and d["request"]["status"] == "in_progress", str(d["request"]))
s, d = call(A, "POST", f"/requests/{req3_id}/review", {"assignment_id": r3_b, "action": "approve"}, csrfA)
check("req3: Bを承認 -> in_progress、all_approved", s == 200 and d["request"]["status"] == "in_progress"
      and d["request"]["all_approved"] is True, str(d["request"]))
s, d = call(D, "POST", f"/requests/{req3_id}/complete", {}, csrfD)
check("req3: 非依頼者のcomplete -> 403", s == 403, str(s))
s, d = call(A, "POST", f"/requests/{req3_id}/complete", {}, csrfA)
check("req3: 依頼者がcomplete -> completed", s == 200 and d["request"]["status"] == "completed"
      and d["pending_participants"]["count"] == 0, str(d))
s, d = call(D, "POST", f"/requests/{req3_id}/join", {}, csrfD)
check("req3: 完了後のjoin -> 409", s == 409, str(s))
s, d = call(B, "POST", f"/requests/{req3_id}/report", {"comment": "遅い報告", "changeset_ids": [13]}, csrfB)
check("req3: 完了後のreport -> 409", s == 409, str(s))
s, d = call(A, "POST", f"/requests/{req3_id}/complete", {}, csrfA)
check("req3: complete 2回 -> 409", s == 409, str(s))

# --- 修正依頼ループと未報告者残りのcomplete（req4）
s, d = call(A, "POST", "/requests", {
    "title": "ループテスト", "description": "x", "category": "店舗・施設", "area": RECT}, csrfA)
req4_id = d["request"]["id"]
check("create req4", s == 201, str(d))
s, d = call(B, "POST", f"/requests/{req4_id}/join", {}, csrfB)
s, d = call(C, "POST", f"/requests/{req4_id}/join", {}, csrfC)
s, d = call(B, "POST", f"/requests/{req4_id}/report", {"comment": "A報告", "changeset_ids": [21]}, csrfB)
s, d = call(C, "POST", f"/requests/{req4_id}/report", {"comment": "B報告", "changeset_ids": [22]}, csrfC)
s, d = call(A, "GET", f"/requests/{req4_id}")
r4_a = next(x["id"] for x in d["assignments"] if x["user_osm_id"] == 2002)
r4_b = next(x["id"] for x in d["assignments"] if x["user_osm_id"] == 3003)
s, d = call(A, "POST", f"/requests/{req4_id}/review",
            {"assignment_id": r4_a, "action": "request_changes", "comment": "もう少し追加してください"}, csrfA)
check("req4: 修正依頼", s == 200, str(d))
s, d = call(C, "GET", f"/requests/{req4_id}")
check("req4: 修正依頼は他の参加者に影響しない",
      s == 200 and next(x for x in d["assignments"] if x["user_osm_id"] == 3003)["status"] == "reported",
      str(d["assignments"]))
s, d = call(B, "POST", f"/requests/{req4_id}/report", {"comment": "再報告", "changeset_ids": [23]}, csrfB)
check("req4: 再報告", s == 200, str(d))
s, d = call(A, "POST", f"/requests/{req4_id}/review", {"assignment_id": r4_a, "action": "approve"}, csrfA)
s, d = call(C, "GET", f"/requests/{req4_id}")
check("req4: 再承認、他の参加者はreportedのまま",
      s == 200 and next(x for x in d["assignments"] if x["user_osm_id"] == 3003)["status"] == "reported",
      str(d["assignments"]))
s, d = call(A, "POST", f"/requests/{req4_id}/complete", {}, csrfA)
check("req4: 未報告者残りでcompleteできる", s == 200 and d["request"]["status"] == "completed", str(d))
check("req4: pending_participantsに未報告者が含まれる",
      d["pending_participants"] == {"count": 1, "participants": [{"user_id": 3, "display_name": "マッパーC", "status": "reported"}]},
      str(d["pending_participants"]))

# --- 参加受付締め切り（close-registration、req5）
s, d = call(A, "POST", "/requests", {
    "title": "締め切りテスト", "description": "参加受付の締め切りを確認", "category": "建物", "area": RECT}, csrfA)
req5_id = d["request"]["id"]
check("create req5", s == 201 and d["request"]["registration_closed"] is False, str(d))
def registration_search(status):
    params = urlencode({"status": status, "q": "締め切りテスト", "limit": 1})
    code, result = call(anon, "GET", "/requests?" + params)
    return code, [request["id"] for request in result.get("requests", [])]

check("registration filter: new request is accepting", registration_search("accepting") == (200, [req5_id]))
s, d = call(B, "POST", f"/requests/{req5_id}/join", {}, csrfB)
check("req5: 締め切り前のjoin", s == 200 and d["request"]["status"] == "in_progress", str(d))
check("registration filter: in progress is also accepting", registration_search("accepting") == (200, [req5_id]))
s, d = call(B, "POST", f"/requests/{req5_id}/report", {"comment": "受付中の報告", "changeset_ids": [41]}, csrfB)
check("registration filter: reporting keeps registration open",
      s == 200 and registration_search("accepting") == (200, [req5_id]), d)
check("req5: second mapper can still join after a report",
      call(D, "POST", f"/requests/{req5_id}/join", {}, csrfD)[0] == 200)
s, d = call(A, "POST", f"/requests/{req5_id}/close-registration", {}, csrfA)
check("req5: 依頼者のclose-registration -> 200、registration_closed が true、状態は不変",
      s == 200 and d["request"]["registration_closed"] is True and d["request"]["status"] == "in_progress",
      str(d["request"]))
check("registration filter: closing changes the mapper filter",
      registration_search("accepting") == (200, []) and registration_search("registration_closed") == (200, [req5_id]))
s, d = call(C, "POST", f"/requests/{req5_id}/close-registration", {}, csrfC)
check("req5: 依頼者以外のclose-registration -> 403", s == 403, str(s))
s, d = call(C, "POST", f"/requests/{req5_id}/join", {}, csrfC)
check("req5: 締め切り後のjoin -> 409（参加受付は締め切られました）",
      s == 409 and d.get("error") == "参加受付は締め切られました", str(d))
s, d = call(D, "POST", f"/requests/{req5_id}/report", {"comment": "締め切り後の報告", "changeset_ids": [42]}, csrfD)
check("req5: 締め切り後も既存参加者はreportできる", s == 200, str(d))
s, d = call(A, "POST", f"/requests/{req5_id}/close-registration", {}, csrfA)
check("req5: close-registration 2回目 -> 200（冪等）",
      s == 200 and d["request"]["registration_closed"] is True, str(d["request"]))

# --- 取り下げ済み依頼: report / complete は409
s, d = call(B, "POST", f"/requests/{req2_id}/report", {"comment": "遅い報告", "changeset_ids": [31]}, csrfB)
check("withdrawn: report -> 409", s == 409, str(s))
s, d = call(A, "POST", f"/requests/{req2_id}/complete", {}, csrfA)
check("withdrawn: complete -> 409", s == 409, str(s))

# --- 外部施設申請
app = {"Origin": "https://machi-scrapbook.openacrossbase.net"}
bad_origin = {"Origin": "https://untrusted.example"}
facility = {"latitude": 34.7, "longitude": 135.5, "name": "申請テストの施設",
            "tags": {"amenity": "cafe"}, "source_info": "非公開の現地確認"}
payload = dict(facility, source_app="machi-scrapbook", external_id="test-1", publish_consent=True)

def submit(overrides=None, token=csrfB, origin=app, opener=B):
    return call(opener, "POST", "/submissions", dict(payload, **(overrides or {})), token, origin)

check("submission: preflight", call(anon, "OPTIONS", "/submissions", raw_headers=app)[0] == 204)
check("submission: login required", submit(opener=anon)[0] == 401)
check("submission: csrf required", submit(token=None)[0] == 403)
check("submission: external origin cannot use other APIs", call(B, "OPTIONS", "/requests", raw_headers=app)[0] == 403)
check("submission: invalid origin", submit(origin=bad_origin)[0] == 403)
check("submission: no arbitrary OAuth redirect", call(anon, "GET", "/auth/login?return_app=https://untrusted.example")[0] == 400)
check("submission: no spoofed identity", submit({"user_id": 1})[0] == 400)
check("submission: consent required", submit({"publish_consent": False})[0] == 400)
check("submission: invalid coordinates", submit({"latitude": 91})[0] == 400)

s, d = submit()
check("submission: create", s == 201 and d["submission"]["status"] == "pending", d)
sid = d["submission"]["id"]
owner_path = f"/submissions/{sid}"
admin_path = f"/admin/submissions/{sid}"
s, d = submit({"name": "再送時の変更は無視"})
check("submission: retry preserves submitted data", s == 200 and d["submission"]["id"] == sid
      and d["submission"]["name"] == facility["name"], d)
check("submission: other user receives 404", call(C, "GET", owner_path, raw_headers=app)[0] == 404)
check("submission: denied origin cannot read", call(B, "GET", owner_path, raw_headers=bad_origin)[0] == 403)
check("submission: non-admin forbidden", call(B, "GET", admin_path)[0] == 403)
check("submission: admin access denied from app", call(A, "GET", admin_path, raw_headers=app)[0] == 403)
s, d = call(anon, "GET", "/requests")
check("submission: pending record absent from public requests", facility["name"] not in str(d)
      and facility["source_info"] not in str(d), d)

def moderate(action, version, **values):
    return call(A, "PATCH", admin_path, dict(values, action=action, version=version), csrfA)

s, d = moderate("return", 1, comment="情報源を再確認してください")
check("submission: return", s == 200 and d["submission"]["status"] == "returned", d)
s, d = call(B, "PATCH", owner_path, dict(facility, action="resubmit", version=2), csrfB, app)
check("submission: resubmit", s == 200 and d["submission"]["status"] == "pending", d)
s, d = moderate("approve", 3, **facility)
check("submission: approve", s == 200 and d["submission"]["status"] == "approved", d)
published = d["submission"]["request_id"]
check("submission: second approval fails", moderate("approve", 3, **facility)[0] == 409)
s, d = call(anon, "GET", f"/requests/{published}")
check("submission: approval creates ordinary located request", s == 200 and d["request"]["title"] == facility["name"]
      and d["request"]["area"]["type"] == "Polygon"
      and "非公開の現地確認" not in str(d) and "test-1" not in str(d), d)
check("submission: other admin cannot complete the owner's request",
      call(C, "POST", f"/requests/{published}/complete", {}, csrfC)[0] == 403)
result = {"osm_type": "node", "osm_id": "1", "comment": "位置とタグを確認", "match_confirmed": True}
check("quest report: admin cannot manually complete a published candidate",
      moderate("complete", 4, **result)[0] == 409)
check("quest report: mapper joins", call(B, "POST", f"/requests/{published}/join", {}, csrfB)[0] == 200)

def report_quest(changesets):
    return call(B, "POST", f"/requests/{published}/report",
                {"changeset_ids": changesets}, csrfB)

def current_review(action, opener=A, csrf=csrfA, changeset=10, osm_id="1"):
    detail = call(anon, "GET", f"/requests/{published}")[1]
    assignment = detail["assignments"][0]
    return call(opener, "POST", f"/requests/{published}/review", {
        "assignment_id": assignment["id"], "action": action,
        "report_version": assignment["report_version"],
        "links": [{"submission_id": sid, "changeset_id": changeset, "osm_type": "node", "osm_id": osm_id}],
    }, csrf)

check("quest report: changeset required", report_quest([])[0] == 400)
check("quest report: mapper reports only changeset IDs", report_quest([9])[0] == 200)
check("quest report: non-admin cannot approve", current_review("approve", B, csrfB)[0] == 403)
check("quest report: cannot link an unreported changeset", current_review("approve")[0] == 400)
check("quest report: cannot link a deleted object", current_review("approve", changeset=9, osm_id="2")[0] == 422)
check("quest report: admin can reject for resubmission", current_review("request_changes", C, csrfC)[0] == 200)
check("quest report: mapper can resubmit", report_quest([10])[0] == 200)
check("quest report: cannot link an unrelated object", current_review("approve", osm_id="2")[0] == 422)
s, d = call(A, "GET", f"/requests/{published}")
check("quest review: external ID and suggested tags are available only to authorized reviewers",
      s == 200 and d["can_review"] and d["review_candidates"][0]["external_id"] == "test-1"
      and d["review_candidates"][0]["tags"] == facility["tags"]
      and call(anon, "GET", f"/requests/{published}")[1]["review_candidates"] == []
      and call(B, "GET", f"/requests/{published}")[1]["review_candidates"] == [], d)
check("quest report: admin approves selected OSM link", current_review("approve", C, csrfC)[0] == 200)
s, d = call(B, "GET", owner_path, raw_headers=app)
check("quest report: approval saves the administrator's link", s == 200 and d["submission"]["osm_id"] == "1"
      and d["submission"]["changeset_id"] == "10", d)
check("quest report: owner uses normal request completion",
      call(A, "POST", f"/requests/{published}/complete", {}, csrfA)[0] == 200)
s, d = call(B, "GET", "/submissions", raw_headers=app)
check("submission: applicant can retrieve result", s == 200 and d["submissions"][0]["status"] == "completed"
      and d["submissions"][0]["osm_type"] == "node", d)
s, d = call(A, "GET", admin_path)
check("submission: audit history", [event["action"] for event in d["history"]]
      == ["submit", "return", "resubmit", "approve", "complete"], d)

for key, action, expected in [("existing", "complete", "completed"), ("reject", "reject", "rejected"),
                               ("cancel", "cancel", "cancelled")]:
    s, d = submit({"external_id": key})
    check(f"submission: nearby facility with unique ID ({key})", s == 201, d)
    new_id = d["submission"]["id"]
    if action == "cancel":
        s, d = call(B, "PATCH", f"/submissions/{new_id}", {"action": action, "version": 1}, csrfB, app)
    else:
        patch = dict(result, osm_type="way") if action == "complete" else {"comment": "登録条件を満たしません"}
        s, d = call(A, "PATCH", f"/admin/submissions/{new_id}", dict(patch, action=action, version=1), csrfA)
    check(f"submission: {action} before publishing", s == 200 and d["submission"]["status"] == expected
          and d["submission"]["request_id"] is None, d)

for attempt in range(15):
    s, d = submit({"external_id": f"rate-{attempt}"})
    check(f"submission: rate limit setup {attempt}", s == 201, d)
check("submission: rate limit", submit({"external_id": "over-limit"})[0] == 429)
check("submission: replay still succeeds at rate limit", submit()[0] == 200)

# --- 匿名GET受付と一括クエスト
anonymous_data = dict(payload, external_id="anonymous-0", publish_consent="1",
                      tags=json.dumps(payload["tags"]))
def intake(**overrides):
    return call(anon, "GET", "/submissions/intake?" + urlencode(dict(anonymous_data, **overrides)), raw_headers=app)

for host, port in [("localhost", 5174), ("127.0.0.1", 65535)]:
    headers = {"Origin": f"http://{host}:{port}"}
    query = urlencode(dict(anonymous_data, source_app="machi-scrapbook", external_id=f"local-cors-{host}", latitude="10"))
    request = urllib.request.Request(BASE + "/submissions/intake?" + query, headers=headers)
    with client().open(request) as response:
        check(f"local CORS: anonymous intake from {host}", response.status == 201
              and response.headers.get("Access-Control-Allow-Origin") == headers["Origin"])
    check(f"local CORS: cannot call guild admin endpoints ({host})",
          call(A, "GET", "/admin/submissions", raw_headers=headers)[0] == 403)
    check(f"local CORS: resolve preflight and JSON POST ({host})",
          call(client(), "OPTIONS", "/submissions/resolve", raw_headers=headers)[0] == 204
          and call(client(), "POST", "/submissions/resolve",
                   {"source_app": "machi-scrapbook", "external_ids": ["unknown"]}, raw_headers=headers)[0] == 200)

for invalid_origin in ["http://localhost.example:5174", "http://127.0.0.1:65536"]:
    check("local CORS: rejects " + invalid_origin,
          call(client(), "GET", "/submissions/intake", raw_headers={"Origin": invalid_origin})[0] == 403)

s, d = intake()
check("intake: no login or CSRF required", s == 201 and isinstance(d.get("submission_id"), int), d)
first_id = d["submission_id"]
s, d = intake()
check("intake: retry returns receipt without private data", s == 200 and d == {"submission_id": first_id}, d)
check("intake: consent checked", intake(publish_consent="0")[0] == 400)
check("intake: invalid tags checked", intake(tags="[]")[0] == 400)
check("intake: cannot use anonymous receipts to read details",
      call(anon, "GET", f"/submissions/{first_id}", raw_headers=app)[0] == 401
      and call(B, "GET", f"/submissions/{first_id}", raw_headers=app)[0] == 404)
for index in range(1, 23):
    s, d = intake(external_id=f"anonymous-{index}")
    if s != 201:
        break
check("intake: no submission count limit", index == 22 and s == 201, d)
second_id = d["submission_id"]
s, d = call(A, "GET", f"/admin/submissions/{first_id}")
check("intake: admin can review an anonymous record", s == 200 and d["submission"]["user_id"] is None, d)
quest = {"title": "施設をまとめて確認", "description": "現地情報を確認してください",
         "category": "店舗・施設", "difficulty": "beginner", "difficulty_factors": ["field_survey"],
         "reward_text": "交通費実費", "submissions": [{"id": first_id, "version": 1}, {"id": second_id, "version": 1}]}
quest_path = "/admin/submissions/quest"
check("quest: admin and CSRF required", call(B, "POST", quest_path, quest, csrfB)[0] == 403
      and call(A, "POST", quest_path, quest)[0] == 403)
stale_quest = dict(quest, submissions=[quest["submissions"][0], {"id": second_id, "version": 2}])
check("quest: stale record rolls back all changes", call(A, "POST", quest_path, stale_quest, csrfA)[0] == 409
      and call(A, "GET", f"/admin/submissions/{first_id}")[1]["submission"]["status"] == "pending"
      and all(row["title"] != quest["title"] for row in call(anon, "GET", "/requests")[1]["requests"]))
s, d = call(A, "POST", quest_path, quest, csrfA)
check("quest: a single request is created for both facilities", s == 201 and d["submission_ids"] == [first_id, second_id], d)
quest_id = d["request_id"]
s, published_candidates = call(A, "GET", "/admin/submissions?status=published")
check("quest history: includes active quest and completed linked candidate",
      s == 200 and {row["id"] for row in published_candidates["submissions"]} >= {sid, first_id, second_id}
      and all(row["request_id"] for row in published_candidates["submissions"]), published_candidates)
check("quest history: published filter is admin-only",
      call(B, "GET", "/submissions?status=published", raw_headers=app)[0] == 400)

for item in quest["submissions"]:
    s, d = call(A, "GET", f"/admin/submissions/{item['id']}")
    check("quest: linked submission and audit", s == 200 and d["submission"]["request_id"] == quest_id
          and d["submission"]["status"] == "approved" and d["history"][-1]["action"] == "quest", d)
s, d = call(anon, "GET", f"/requests/{quest_id}")
check("quest: published location and tags only", s == 200 and d["request"]["title"] == quest["title"]
      and d["request"]["description"].count("タグ候補") == 2 and "非公開の現地確認" not in d["request"]["description"], d)
check("quest: preserves optional request fields", d["request"]["difficulty"] == "beginner"
      and d["request"]["difficulty_factors"] == ["field_survey"] and d["request"]["reward_text"] == "交通費実費", d)
check("quest: retry does not create another request", call(A, "POST", quest_path, quest, csrfA)[0] == 409)

# --- 管理者の近隣比較
_, d = intake(external_id="compare-center", latitude="0", longitude="179.9999")
center_id = d["submission_id"]
_, d = intake(external_id="compare-date-line", latitude="0", longitude="-179.9999")
date_line_id = d["submission_id"]
_, d = intake(external_id="compare-near", latitude="0.001", longitude="179.9999")
near_id = d["submission_id"]
intake(external_id="compare-outside", latitude="0.0026", longitude="179.9975")
s, d = call(A, "GET", f"/admin/submissions/{center_id}")
check("comparison: nearest first across the date line and outside circle excluded",
      s == 200 and [row["id"] for row in d["nearby"]] == [date_line_id, near_id], d)
if s == 200 and d["nearby"]:
    candidate = d["nearby"][0]
    check("comparison: tags, source and approximate distance present",
          candidate["tags"] == {"amenity": "cafe"} and candidate["source_info"] == facility["source_info"]
          and candidate["distance_m"] == 22 and "external_id" not in candidate, candidate)
check("comparison: unavailable to non-admin",
      call(B, "GET", f"/admin/submissions/{center_id}")[0] == 403)

# --- 認証不要の一括解決と永続対応
lookup_path = "/submissions/resolve"
def resolve(ids, source="machi-scrapbook", origin=app):
    return call(client(), "POST", lookup_path, {"source_app": source, "external_ids": ids}, raw_headers=origin)

check("resolve: external CORS preflight", call(client(), "OPTIONS", lookup_path, raw_headers=app)[0] == 204)
check("resolve: disallowed origin", resolve(["anonymous-0"], origin=bad_origin)[0] == 403)
check("resolve: unknown app", resolve(["anonymous-0"], "unknown")[0] == 400)
for invalid_ids in [[], [""], ["local/abc"], ["x" * 129], [123], {"0": "id"}, ["a"] * 101]:
    check(f"resolve: invalid external_ids ({str(invalid_ids)[:23]})", resolve(invalid_ids)[0] == 400)
check("resolve: accepts 100 IDs, unknown and unconfirmed omitted",
      resolve(["unknown-" + str(i) for i in range(99)] + ["anonymous-0"]) == (200, {"mappings": []}))

# Verify the actual approval path writes several durable rows, including aliases.
quest_report_data = {"changeset_ids": [10]}
check("resolve: mapper joins candidate quest", call(B, "POST", f"/requests/{quest_id}/join", {}, csrfB)[0] == 200)
check("resolve: mapper reports candidate quest", call(B, "POST", f"/requests/{quest_id}/report", quest_report_data, csrfB)[0] == 200)
assignment = call(A, "GET", f"/requests/{quest_id}")[1]["assignments"][0]
links = [{"submission_id": sid, "changeset_id": "10", "osm_type": "node", "osm_id": "1"}
         for sid in [first_id, second_id]]
check("resolve: approving one OSM object for two candidates succeeds", call(A, "POST", f"/requests/{quest_id}/review",
      {"assignment_id": assignment["id"], "report_version": assignment["report_version"], "action": "approve", "links": links}, csrfA)[0] == 200)

third_id = intake(external_id="third")[1]["submission_id"]
check("resolve: distinct object can be confirmed", call(A, "PATCH", f"/admin/submissions/{third_id}",
      dict(result, osm_type="way", osm_id="9007199254740993", action="complete", version=1), csrfA)[0] == 200)
other_id = intake(source_app="other-app", external_id="anonymous-0")[1]["submission_id"]
picker_path = "/admin/submissions?status=pending&source_app=machi-scrapbook"
s, d = call(A, "GET", picker_path)
check("quest picker: only pending Scrapbook candidates",
      s == 200 and center_id in {row["id"] for row in d["submissions"]}
      and not {other_id, first_id, second_id} & {row["id"] for row in d["submissions"]}
      and all(row["status"] == "pending" and row["source_app"] == "machi-scrapbook" for row in d["submissions"]), d)
check("quest picker: requires administrator and validates source filter",
      call(B, "GET", picker_path)[0] == 403 and call(A, "GET", "/admin/submissions?source_app[]=bad")[0] == 400)
check("resolve: confirm same external ID in different app", call(A, "PATCH", f"/admin/submissions/{other_id}",
      dict(result, osm_type="relation", action="complete", version=1), csrfA)[0] == 200)

ids = ["anonymous-0", "anonymous-22", "third", "anonymous-0", "unknown", "compare-center"]
raw = urllib.request.Request(BASE + lookup_path, data=json.dumps({"source_app": "machi-scrapbook", "external_ids": ids}).encode(),
                            headers={"Content-Type": "application/json", **app})
with client().open(raw) as response:
    mappings = json.load(response)["mappings"]
    check("resolve: anonymous request returns no cookie and is not cached",
          response.status == 200 and response.headers.get("Set-Cookie") is None
          and response.headers.get("Cache-Control") == "no-store")
expected_mappings = [
    {"external_id": external, "osm_type": kind, "osm_id": osm_id, "version": "1"}
    for external, kind, osm_id in [("anonymous-0", "node", "1"), ("anonymous-22", "node", "1"), ("third", "way", "9007199254740993")]
]
check("resolve: aliases, distinct object, duplicate collapse and only public fields", mappings == expected_mappings, mappings)
check("resolve: repeated lookup is stable", resolve(ids) == (200, {"mappings": expected_mappings}))
check("resolve: sources are isolated", resolve(["anonymous-0"], "other-app", {"Origin": "https://other.example"})[1]["mappings"]
      == [{"external_id": "anonymous-0", "osm_type": "relation", "osm_id": "1", "version": "1"}])

admin_mapping = "/admin/submissions/mapping"
correction = {"source_app": "machi-scrapbook", "external_id": "anonymous-0", "version": "1",
              "action": "correct", "osm_type": "way", "osm_id": "1", "reason": "正しい地物を確認"}
check("resolve: correction requires administrator and CSRF",
      call(B, "PATCH", admin_mapping, correction, csrfB)[0] == 403
      and call(A, "PATCH", admin_mapping, correction)[0] == 403)
s, d = call(A, "PATCH", admin_mapping, correction, csrfA)
check("resolve: correction is visible through original ID", s == 200 and d["mapping"]["version"] == "2"
      and resolve(["anonymous-0"])[1]["mappings"] == [dict(expected_mappings[0], osm_type="way", version="2")], d)
check("resolve: stale revision cannot overwrite correction", call(A, "PATCH", admin_mapping, correction, csrfA)[0] == 409)
invalidation = dict(correction, version="2", action="invalidate")
check("resolve: invalidation removes only the affected mapping from public results",
      call(A, "PATCH", admin_mapping, invalidation, csrfA)[0] == 200
      and resolve(ids)[1]["mappings"] == expected_mappings[1:])
check("resolve: authorized reconfirmation resumes from previous version",
      call(A, "PATCH", admin_mapping, dict(correction, version="3"), csrfA)[1]["mapping"]["version"] == "4")

with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("DELETE FROM submission_events WHERE submission_id=?", (first_id,))
    db.execute("DELETE FROM submissions WHERE id=?", (first_id,))
    db.commit()
    restored = sqlite3.connect(":memory:")
    db.backup(restored)
    check("resolve: restored database preserves revisions independently of original candidate",
          restored.execute("SELECT version FROM submission_mapping_history WHERE source_app=? AND external_id=? ORDER BY version",
                           ("machi-scrapbook", "anonymous-0")).fetchall() == [(1,), (2,), (3,), (4,)])
    restored.close()
check("resolve: original ID resolves after source removal",
      resolve(["anonymous-0"])[1]["mappings"] == [dict(expected_mappings[0], osm_type="way", version="4")])
check("resolve: retry after source removal returns original receipt", intake() == (200, {"submission_id": first_id}))

# --- Independent quest kind, location, and personal assignment filters.
s, d = call(A, "POST", "/requests", {"title": "種類偽装テスト", "description": "テスト", "category": "建物",
                                     "area": None, "quest_kind": "monthly"}, csrfA)
check("quest kind: ordinary posts always single", s == 201 and d["request"]["quest_kind"] == "single", d)

with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    for index in range(105):
        kind = "daily" if index == 104 else "single"
        area = json.dumps(RECT) if index % 2 else "null"
        request = db.execute("""INSERT INTO requests (user_id,title,description,category,quest_kind,area_geojson,status,created_at,updated_at)
            VALUES (1, ?, 'test', '建物', ?, ?, 'in_progress', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
            (f"Record volume {index:03d}", kind, area)).lastrowid
        db.execute("""INSERT INTO assignments (request_id,user_id,status,created_at,updated_at)
            VALUES (?,2,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)""", (request, "reported" if index == 104 else "joined"))

query = "/requests?" + urlencode({"q": "Record volume", "category": "建物", "status": "in_progress", "quest_kind": "daily"})
s, d = call(anon, "GET", query)
check("quest kind: board includes worldwide results and filters independently", s == 200 and len(d["requests"]) == 1
      and d["requests"][0]["quest_kind"] == "daily" and d["requests"][0]["area"] is None
      and "my_assignment_status" not in d["requests"][0], d)
check("quest kind: located filter excludes worldwide", call(anon, "GET", query + "&area=located")[1]["requests"] == [])
check("quest kind: empty future schedules", all(call(anon, "GET", f"/requests?quest_kind={kind}")[1]["requests"] == []
      for kind in ["weekly", "monthly"]))
check("quest kind: unknown kind and invalid assignment parameter rejected",
      call(anon, "GET", "/requests?quest_kind=invalid")[0] == 400
      and call(anon, "GET", "/requests?assignment_status=reported")[0] == 400)
check("record: participant lookup requires authentication",
      call(anon, "GET", "/requests?participating=me&assignment_status=reported")[0] == 401)
s, d = call(B, "GET", query + "&participating=me&assignment_status=reported")
check("record: own assignment status differs from quest status", s == 200 and len(d["requests"]) == 1
      and d["requests"][0]["my_assignment_status"] == "reported" and d["requests"][0]["status"] == "in_progress", d)
review_query = "/requests?owner=me&q=Record+volume&status=awaiting_review"
check("record: review-needed filter stays with the owner",
      len(call(A, "GET", review_query)[1]["requests"]) == 1 and call(B, "GET", review_query)[1]["requests"] == [])

list_query = "/requests?participating=me&q=Record+volume&limit=30"
seen = set()
cursor = None
for attempt in range(4):
    s, d = call(B, "GET", list_query + ("&" + urlencode({"cursor": cursor}) if cursor else ""))
    if s != 200:
        break
    for row in d["requests"]:
        seen.add(row["id"])
    cursor = d["next_cursor"]
check("record: all 105 matching records available through cursor pagination", s == 200 and len(seen) == 105 and cursor is None)
check("record: wildcard characters are literal in title search",
      call(anon, "GET", "/requests?" + urlencode({"q": "Record volume %"}))[1]["requests"] == [])

# --- Region intersection, real writes, backfill and pre-pagination filtering.
region_cases = [
    ("Sapporo", rectangle(141.34, 43.05, 141.36, 43.07), ["01"], "japan"),
    ("Sendai", rectangle(140.86, 38.26, 140.89, 38.28), ["04"], "japan"),
    ("Osaka", RECT, ["27"], "japan"),
    ("Osaka Kyoto", rectangle(135.63, 34.88, 135.72, 34.92), ["26", "27"], "japan"),
    ("Ishigaki", rectangle(124.10, 24.33, 124.19, 24.37), ["47"], "japan"),
    ("New York", rectangle(-74.01, 40.70, -73.98, 40.74), [], "overseas"),
    ("Pacific", rectangle(-150, 0, -149, 1), [], "unclassified"),
    ("Without location", None, [], "worldwide"),
]
region_ids = {}
for name, area, codes, status in region_cases:
    s, d = call(A, "POST", "/requests", {"title": "Region fixture " + name,
                "description": "test", "category": "建物", "area": area}, csrfA)
    check(f"regions: create {name}", s == 201 and d["request"]["prefectures"] == codes
          and d["request"]["region_status"] == status, d)
    region_ids[name] = d["request"]["id"]

region_query = "/requests?" + urlencode({
    "q": "Region fixture", "category": "建物", "status": "open", "quest_kind": "single",
})
for code, expected in [("27", ["Osaka", "Osaka Kyoto"]), ("26", ["Osaka Kyoto"]),
                       ("47", ["Ishigaki"]), ("overseas", ["New York"]),
                       ("worldwide", ["Without location"]), ("01", ["Sapporo"]),
                       ("hokkaido-tohoku", ["Sapporo", "Sendai"]),
                       ("kinki", ["Osaka", "Osaka Kyoto"]), ("kyushu-okinawa", ["Ishigaki"]),
                       ("shikoku", [])]:
    s, d = call(anon, "GET", region_query + "&prefecture=" + code)
    check(f"regions: filter {code}", s == 200 and sorted(row["id"] for row in d["requests"]) ==
          sorted(region_ids[name] for name in expected), d)
check("regions: unknown, unpadded, and array values rejected",
      all(call(anon, "GET", "/requests?" + query)[0] == 400
          for query in ["prefecture=48", "prefecture=1", "prefecture[]=27"]))
request_url = f"/requests/{region_ids['Osaka Kyoto']}"
s, d = call(A, "PATCH", request_url, {"area": RECT}, csrfA)
check("regions: changing area replaces former matches",
      s == 200 and d["request"]["prefectures"] == ["27"] and
      call(anon, "GET", region_query + "&prefecture=26")[1]["requests"] == [], d)
s, d = call(A, "PATCH", request_url, {"area": None}, csrfA)
check("regions: clearing area removes matches", s == 200 and d["request"]["prefectures"] == []
      and d["request"]["region_status"] == "worldwide", d)

with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    migration = schema.parent / "migrations/009_request_regions.sqlite.sql"
    db.execute("DROP TABLE request_regions")
    for _ in range(2):
        db.executescript(migration.read_text())
    db.executemany("""INSERT INTO requests (user_id,title,description,category,area_geojson,status,created_at,updated_at)
        VALUES (1, 'Region pagination', 'test', '建物', ?, 'open', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
        [(json.dumps(RECT),)] * 105 + [("null",)] * 31)

result = subprocess.run(["php", str(schema.parent.parent / "scripts/backfill-request-regions.php"),
                         str(TEST_DIR / "www/api/config.php")], capture_output=True, text=True)
check("regions: legacy requests are backfilled", result.returncode == 0 and
      json.loads(result.stdout)["japan"] >= 105, result.stderr)
cursor = None
seen = set()
for _ in range(4):
    s, d = call(anon, "GET", "/requests?prefecture=kinki&q=Region+pagination&limit=30" +
                ("&" + urlencode({"cursor": cursor}) if cursor else ""))
    if s != 200:
        break
    seen.update(row["id"] for row in d["requests"] if row["prefectures"] == ["27"])
    cursor = d["next_cursor"]
check("regions: filter before pagination, returning all 105 matching requests",
      s == 200 and len(seen) == 105 and cursor is None)

# --- Manual difficulty and backward compatibility.
body = {"title": "Difficulty fixture", "description": "test", "category": "建物", "difficulty": "beginner"}
s, d = call(A, "POST", "/requests", body, csrfA)
check("difficulty: set on creation", s == 201 and d["request"]["difficulty"] == "beginner", d)
difficulty_url = f"/requests/{d['request']['id']}"
s, d = call(A, "PATCH", difficulty_url, {"difficulty": "advanced"}, csrfA)
check("difficulty: change via owner edit", s == 200 and d["request"]["difficulty"] == "advanced", d)
s, d = call(anon, "GET", "/requests?q=Difficulty+fixture")
check("difficulty: exposed on the board", s == 200 and d["requests"][0]["difficulty"] == "advanced", d)
s, d = call(A, "PATCH", difficulty_url, {"difficulty": None}, csrfA)
check("difficulty: clear to unset", s == 200 and d["request"]["difficulty"] is None, d)
check("difficulty: invalid values rejected", call(A, "PATCH", difficulty_url, {"difficulty": []}, csrfA)[0] == 400
      and call(A, "POST", "/requests", dict(body, difficulty="expert"), csrfA)[0] == 400)
s, d = call(anon, "GET", f"/requests/{region_ids['Osaka']}")
check("difficulty: existing requests default to unset", s == 200 and d["request"]["difficulty"] is None, d)

s, d = call(A, "POST", "/requests", dict(body, difficulty_factors=["expert_knowledge", "high_volume"]), csrfA)
check("difficulty factors: save multiple values", s == 201 and
      d["request"]["difficulty_factors"] == ["high_volume", "expert_knowledge"], d)
factor_url = f"/requests/{d['request']['id']}"
s, d = call(A, "PATCH", factor_url, {"difficulty_factors": ["field_survey"]}, csrfA)
check("difficulty factors: replace the previous choices", s == 200 and
      d["request"]["difficulty_factors"] == ["field_survey"] and d["request"]["difficulty"] == "beginner", d)
s, d = call(A, "PATCH", factor_url, {"difficulty_factors": []}, csrfA)
check("difficulty factors: clear all choices", s == 200 and d["request"]["difficulty_factors"] == [], d)
check("difficulty factors: reject invalid values", all(
    call(A, "PATCH", factor_url, {"difficulty_factors": value}, csrfA)[0] == 400
    for value in [None, ["unknown"], [["field_survey"]], {"factor": "field_survey"}]))

# --- Guild administration
admin_quest_url = f"/admin/quests/{quest_id}"
quest_url = f"/requests/{quest_id}"
check("admin: login and permissions are required",
      call(anon, "GET", "/admin/quests")[0] == 401 and
      call(B, "GET", "/admin/mappers")[0] == 403 and
      call(B, "DELETE", admin_quest_url, csrf=csrfB)[0] == 403 and
      call(B, "PATCH", quest_url, {"title": "Unauthorized edit"}, csrfB)[0] == 403)
check("admin: role changes require CSRF and prohibit self-demotion",
      call(A, "PATCH", "/admin/mappers/2", {"is_admin": True})[0] == 403 and
      call(A, "PATCH", "/admin/mappers/1", {"is_admin": False}, csrfA)[0] == 403)
s, d = call(A, "GET", "/admin/mappers?q=2002")
check("admin: mapper list searches OSM ID",
      s == 200 and [row["id"] for row in d["items"]] == [2] and not d["items"][0]["is_admin"], d)
check("admin: newly granted access applies to existing sessions",
      call(A, "PATCH", "/admin/mappers/2", {"is_admin": True}, csrfA)[0] == 200 and
      call(B, "GET", "/me")[1]["submission_admin"] is True and
      call(B, "GET", "/admin/quests")[0] == 200)
check("admin: revocation overrides the configured initial role",
      call(A, "PATCH", "/admin/mappers/3", {"is_admin": False}, csrfA)[0] == 200 and
      call(C, "GET", "/me")[1]["submission_admin"] is False and
      call(C, "GET", "/admin/quests")[0] == 403)
s, d = call(B, "GET", "/admin/quests?q=Region+pagination")
count = len(d["items"])
next_before = d["next_before"]
s2, d2 = call(B, "GET", f"/admin/quests?q=Region+pagination&before={next_before}")
check("admin: quest search paginates without overlap",
      s == s2 == 200 and count == len(d2["items"]) == 50
      and max(row["id"] for row in d2["items"]) < next_before)
s, d = call(B, "PATCH", quest_url, {"title": "Admin edit"}, csrfB)
check("admin: edit another user's quest", s == 200 and d["request"]["title"] == "Admin edit", d)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    linked = db.execute("SELECT id FROM submissions WHERE quest_request_id = ?", (quest_id,)).fetchall()
    mapping_count = db.execute("SELECT COUNT(*) FROM submission_mappings").fetchone()
check("admin: delete requires CSRF, then permanently removes quest",
      call(B, "DELETE", admin_quest_url)[0] == 403 and
      call(B, "DELETE", admin_quest_url, csrf=csrfB)[0] == 200 and
      call(anon, "GET", quest_url)[0] == 404 and
      call(B, "DELETE", admin_quest_url, csrf=csrfB)[0] == 404)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    check("admin: deletion cascades to reports and preserves intake and OSM mappings",
          bool(linked) and all(db.execute("SELECT quest_request_id FROM submissions WHERE id = ?", row).fetchone() == (None,)
                               for row in linked)
          and not db.execute("SELECT 1 FROM assignments WHERE request_id = ?", (quest_id,)).fetchone()
          and db.execute("SELECT COUNT(*) FROM submission_mappings").fetchone() == mapping_count)

# --- Full Scrapbook record management
record_id = intake(external_id="record-management")[1]["submission_id"]
record_url = f"/admin/submissions/{record_id}"
record_quest = dict(quest, title="Published copy", submissions=[{"id": record_id, "version": 1}])
s, created = call(A, "POST", quest_path, record_quest, csrfA)
check("scrapbook records: setup linked, approved record", s == 201, created)
record_request_url = f"/requests/{created['request_id']}"
edit = {**facility, "action": "edit_record", "name": "Corrected source", "version": 2}
check("scrapbook records: mutation requires admin and CSRF",
      call(C, "PATCH", record_url, edit, csrfC)[0] == 403 and call(A, "PATCH", record_url, edit)[0] == 403)
check("scrapbook records: other apps cannot be edited",
      call(A, "PATCH", f"/admin/submissions/{other_id}", edit, csrfA)[0] == 404)
check("scrapbook records: stale edits are rejected",
      call(A, "PATCH", record_url, dict(edit, version=1), csrfA)[0] == 409)
check("scrapbook records: edit approved record", call(A, "PATCH", record_url, edit, csrfA)[0] == 200)
row = call(A, "GET", record_url)[1]["submission"]
check("scrapbook records: edit preserves approval and linked quest",
      row["name"] == edit["name"] and row["status"] == "approved" and row["request_id"] == created["request_id"])
remove = {"action": "delete_record", "version": row["version"]}
check("scrapbook records: stale deletion is rejected",
      call(A, "PATCH", record_url, dict(remove, version=1), csrfA)[0] == 409)
check("scrapbook records: deletion removes record while preserving the quest and intake receipt",
      call(A, "PATCH", record_url, remove, csrfA)[0] == 200 and call(A, "GET", record_url)[0] == 404
      and record_id not in {item["id"] for item in call(A, "GET", "/admin/submissions?source_app=machi-scrapbook")[1]["submissions"]}
      and call(anon, "GET", record_request_url)[1]["request"]["title"] == "Published copy"
      and intake(external_id="record-management") == (200, {"submission_id": record_id}))
before = resolve(["third"])
s, d = call(A, "GET", f"/admin/submissions/{third_id}")
check("scrapbook records: delete completed record without invalidating issued OSM ID",
      s == 200 and call(A, "PATCH", f"/admin/submissions/{third_id}",
      {"action": "delete_record", "version": d["submission"]["version"]}, csrfA)[0] == 200
      and resolve(["third"]) == before)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    check("scrapbook records: deleted receipt holds no facility payload",
          db.execute("SELECT name, tags, source_info, status FROM submissions WHERE id = ?", (record_id,)).fetchone()
          == ("", "{}", "", "deleted")
          and db.execute("SELECT action FROM submission_events WHERE submission_id = ? ORDER BY id DESC LIMIT 1",
                         (record_id,)).fetchone() == ("delete_record",))

# --- Recurring settings, issuance, expiry, individual achievement, board archive.
template_url = "/admin/quests/templates"
template = {"quest_kind": "daily", "title": "Recurring park survey", "description": "Check the park",
            "category": "公園・緑地", "difficulty": "beginner", "verification_method": "Report what you found",
            "enabled": True}
check("recurring: settings require admin and CSRF",
      call(anon, "GET", template_url)[0] == 401 and call(C, "GET", template_url)[0] == 403
      and call(A, "POST", template_url, template)[0] == 403)
s, d = call(A, "POST", template_url, template, csrfA)
check("recurring: admin can create a daily template", s == 201, d)
daily_template_id = d["id"]
s, d = call(A, "POST", template_url, dict(template, quest_kind="weekly", title="Weekly park survey"), csrfA)
check("recurring: admin can create a weekly template", s == 201, d)
weekly_template_id = d["id"]
s, d = call(A, "GET", template_url)
check("recurring: both templates are listed", s == 200 and len(d["items"]) == 2
      and all(row["enabled"] for row in d["items"]), d)
check("recurring: invalid period is rejected",
      call(A, "POST", template_url, dict(template, quest_kind="monthly"), csrfA)[0] == 400)
s, d = call(A, "POST", template_url, dict(template, title="Disabled survey", enabled=False), csrfA)
check("recurring: disabled template saved", s == 201, d)

cli = ["php", str(TEST_DIR / "www/api/index.php"), "generate-recurring"]
def generate_recurring_cli(clock=None):
    return subprocess.run(cli + ([clock] if clock else []), capture_output=True, text=True, check=True).stdout.strip()

clock = datetime.now(timezone.utc)
today = clock.isoformat()
next_day = (clock + timedelta(days=1)).isoformat()
check("recurring: emits one shared daily and one weekly, with no duplicate on rerun",
      generate_recurring_cli(today) == "Generated quests: 2" and generate_recurring_cli(today) == "Generated quests: 0")
s, d = call(anon, "GET", "/daily-quest")
daily = d["request"]
topics = daily["daily_topics"]
check("daily: shared public listing contains three different categories",
      s == 200 and daily["quest_kind"] == "daily" and daily["owner_osm_id"] == 0
      and len(topics) == len({topic["category"] for topic in topics}) == 3, d)
daily_id = daily["id"]
daily_url = f"/requests/{daily_id}"
check("daily: only one shared quest on the board",
      [row["id"] for row in call(anon, "GET", "/requests?" + urlencode({"board": 1, "quest_kind": "daily", "q": daily["title"]}))[1]["requests"]] == [daily_id])
check("daily: three independent participants can join",
      call(C, "POST", daily_url + "/join", {}, csrfC)[0] == 200
      and call(D, "POST", daily_url + "/join", {}, csrfD)[0] == 200
      and call(A, "POST", daily_url + "/join", {}, csrfA)[0] == 200)
report = {"comment": "Equipment checked. No edits needed."}
check("daily: missing or foreign choice cannot be reported",
      call(C, "POST", daily_url + "/report", report, csrfC)[0] == 400
      and call(C, "POST", daily_url + "/report", dict(report, daily_topic_id="fake"), csrfC)[0] == 400)
report["daily_topic_id"] = topics[0]["id"]
check("daily: one survey-only report is accepted, duplicate is rejected",
      call(C, "POST", daily_url + "/report", report, csrfC)[0] == 200
      and call(C, "POST", daily_url + "/report", dict(report, daily_topic_id=topics[1]["id"]), csrfC)[0] == 409)
check("daily: another participant can report a different topic",
      call(A, "POST", daily_url + "/report", dict(report, daily_topic_id=topics[1]["id"]), csrfA)[0] == 200)
d = call(A, "GET", daily_url)[1]
reported = next(row for row in d["assignments"] if row["user_osm_id"] == 3003)
check("daily: selection is persisted and manual review is unavailable",
      reported["daily_topic_id"] == topics[0]["id"] and reported["status"] == "reported" and not d["can_review"]
      and call(A, "POST", daily_url + "/review", {"assignment_id": reported["id"], "action": "approve"}, csrfA)[0] == 403)
check("daily: editing templates leaves today's choices fixed",
      call(A, "PATCH", f"{template_url}/{daily_template_id}", dict(template, title="New title", enabled=False), csrfA)[0] == 200
      and call(anon, "GET", daily_url)[1]["request"]["daily_topics"] == topics)
s, d = call(anon, "GET", "/requests?board=1&quest_kind=weekly&q=Weekly+park+survey")
weekly_id = d["requests"][0]["id"]
check("recurring: a weekly occurrence removed by an administrator is not regenerated",
      call(A, "DELETE", f"/admin/quests/{weekly_id}", csrf=csrfA)[0] == 200
      and generate_recurring_cli(today) == "Generated quests: 0")
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.execute("UPDATE requests SET expires_at='2000-01-01 00:00:00' WHERE id=?", (daily_id,))
check("daily: deadline blocks new participants and late reports before cron runs",
      call(anon, "GET", "/requests?" + urlencode({"board": 1, "quest_kind": "daily", "q": daily["title"]}))[1]["requests"] == []
      and call(B, "POST", daily_url + "/join", {}, csrfB)[0] == 409
      and call(D, "POST", daily_url + "/report", report, csrfD)[0] == 409)
generate_recurring_cli(next_day)
check("daily: re-running cron on the next day emits nothing", generate_recurring_cli(next_day) == "Generated quests: 0")
d = call(anon, "GET", daily_url)[1]
check("daily: cron completes only the reported participants and records one event each",
      {row["user_osm_id"]: row["status"] for row in d["assignments"]} == {1001: "approved", 3003: "approved", 4004: "joined"}
      and sum(event["event_type"] == "daily_complete" for event in d["events"]) == 2, d)
s, d = call(C, "GET", "/requests?participating=me&assignment_status=approved&quest_kind=daily")
check("daily: achievement remains in personal records after expiry",
      s == 200 and [row["id"] for row in d["requests"]] == [daily_id] and d["requests"][0]["expired"], d)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    next_id, choices_json = db.execute("SELECT request_id, topics FROM daily_quest_days ORDER BY period_key DESC LIMIT 1").fetchone()
check("daily: next day rotates to three unused topics",
      len(json.loads(choices_json)) == 3 and not {topic["id"] for topic in topics} & {topic["id"] for topic in json.loads(choices_json)})
check("daily: deletion prevents same-day re-issuance",
      call(A, "DELETE", f"/admin/quests/{next_id}", csrf=csrfA)[0] == 200
      and generate_recurring_cli(next_day) == "Generated quests: 0")

period_check = subprocess.check_output(["php", "-r",
    'require $argv[1]; foreach (["2026-12-06T14:59:59Z","2026-12-06T15:00:00Z"] as $clock) {'
    'echo json_encode(recurring_quest_period("weekly", new DateTimeImmutable($clock))), PHP_EOL;}',
    str(TEST_DIR / "www/api/recurring-quests.php")], text=True).splitlines()
check("recurring: weekly boundary is Monday midnight JST",
      [json.loads(line) for line in period_check] ==
      [["weekly:2026-11-30", "2026-12-06 15:00:00"], ["weekly:2026-12-07", "2026-12-13 15:00:00"]])

archive_ids = []
for name in ["Board completed old", "Board completed recent"]:
    s, d = call(A, "POST", "/requests", {"title": name, "description": "Archive fixture", "category": "建物"}, csrfA)
    archive_ids.append(d["request"]["id"])
    check(f"archive: mark {name} complete", call(A, "POST", f"/requests/{archive_ids[-1]}/complete", {}, csrfA)[0] == 200)
with sqlite3.connect(TEST_DIR / "guild.sqlite") as db:
    db.execute("UPDATE review_events SET created_at='2000-01-01 00:00:00' WHERE request_id=? AND event_type='complete'", (archive_ids[0],))
s, d = call(anon, "GET", "/requests?board=1&status=completed&q=Board+completed&limit=1")
check("archive: board only returns completions within seven days, independent of updated_at",
      s == 200 and [row["id"] for row in d["requests"]] == [archive_ids[1]] and d["next_cursor"] is None, d)
check("archive: older completed requests remain available by ID and owner search",
      call(anon, "GET", f"/requests/{archive_ids[0]}")[0] == 200
      and len(call(A, "GET", "/requests?owner=me&status=completed&q=Board+completed")[1]["requests"]) == 2)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
