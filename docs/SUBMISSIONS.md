# 外部システムからのクエスト候補

まちのスクラップブックはシステムから施設情報を自動送信し、ギルドはクエスト候補として非公開で受け付けます。利用者による申請やログインの操作はありません。ギルド管理者が候補を確認し、必要なものを選んでマッピング依頼として公開します。公開する施設名・位置・タグ候補を管理者が確認します。情報源・外部識別子・確認メモは管理画面で確認します。

## ログイン不要の候補受付

`GET https://guild-api.openacrossbase.net/api/submissions/intake` でクエスト候補を1件受け付けます。OAuth、Cookie、CSRF トークンは不要です。受付件数の上限や時間あたりの件数制限はありません。同じ `source_app` と `external_id` の組で再送すると、最初の受付 ID を返します。データを使い回す場合でも、別の候補には新しい外部 ID を割り当ててください。

送信システムは、クエストでの公開が可能な施設情報を送信し、`publish_consent=1` を指定します。このパラメーターは連携 API の入力項目です。GET のパラメーターはアクセスログ等に残り得るため、個人情報、個人的なメモ、評価、認証情報は送らないでください。ブラウザでは許可済みのオリジンから呼び出します。匿名受付と一括照会は、ローカル開発用の `localhost` と `127.0.0.1` から HTTP・HTTPS の任意のポートで利用できます。 さくらの Apache 設定で CORS ヘッダーを上書きする場合も、ローカルの許可は匿名受付と一括照会のパスに限定します。URL エンコード後にサーバーの URL 長制限を超えないよう、情報源は簡潔に記載してください。

```js
const params = new URLSearchParams({
  source_app: 'machi-scrapbook',
  external_id: facilityUuid,
  latitude: '34.7',
  longitude: '135.5',
  name: '施設名',
  tags: JSON.stringify({ amenity: 'cafe' }),
  source_info: '現地で名称と営業を確認',
  publish_consent: '1',
});
const response = await fetch(
  'https://guild-api.openacrossbase.net/api/submissions/intake?' + params,
  { credentials: 'omit', cache: 'no-store' },
);
if (!response.ok) throw new Error((await response.json()).error);
const { submission_id } = await response.json();
```

緯度経度・施設名・タグ・情報源の入力制約は下記の JSON API と同じです。ここでの `tags` は JSON オブジェクトを文字列化して URL エンコードした値です。新規受付は 201、同じ申請の再送は 200、不正な入力は 400、許可外オリジンは 403 です。応答は `{"submission_id":123}` で、匿名で確定済みの OSM 対応を取得するには、受付 ID ではなく元の外部 ID で下記の一括照会を使います。

## 外部ローカル ID の一括照会

`POST https://guild-api.openacrossbase.net/api/submissions/resolve` は、確定済みの OSM 対応を照会する参照専用 API です。ログイン、Cookie、CSRF、API キー、受付 ID は不要です。ブラウザでは通常どおり許可済みのオリジンから `credentials: 'omit'` で呼び出せます。

```json
{
  "source_app": "machi-scrapbook",
  "external_ids": ["UUID-A", "UUID-B", "UUID-C", "UUID-D"]
}
```

`Content-Type: application/json` を指定し、設定済みの `source_app` と、受付時の `external_id` を配列で1〜100件送ります。`local/` は付けません。ID の長さは1〜128文字、使用可能な文字は英数字と `_.:-` です。件数は重複除去前で判定し、同じ ID は初出順で1件にまとめます。本文の上限は16 KiBです。

成功時は 200 で、照会したうち確定済みの対応だけを返します。

```json
{
  "mappings": [
    {"external_id": "UUID-A", "osm_type": "node", "osm_id": "123456789", "version": "1"},
    {"external_id": "UUID-B", "osm_type": "node", "osm_id": "123456789", "version": "1"},
    {"external_id": "UUID-C", "osm_type": "way", "osm_id": "987654321", "version": "2"}
  ]
}
```

`osm_type` は `node`、`way`、`relation` のいずれかです。`osm_id` と `version` は正の十進文字列です。版は初回確定で `"1"`、訂正・無効化のたびに同じ `source_app + external_id` 内で増加します。順序比較は数値として行います（JavaScript は `BigInt` など）。異なる ID が同じ OSM 地物を参照できます。

未確定、不明、取消、却下、無効化された ID は応答に含めません。全件が対象外の場合は `{"mappings":[]}` です。**結果の欠落は削除や巻き戻しの指示ではありません。** クライアントは保持済みのデータを維持し、同じ元 ID に対する新しい版の正しい結果を受け取ったときだけ対応を更新します。無効化の有無は公開照会から区別できません。応答には上記4項目だけを含め、`Cache-Control: no-store` を付けます。外部 ID は公開冊子にも載るため、秘密や本人確認として扱いません。

不正な JSON・未登録アプリ・ID の形式や件数違反は 400、許可外オリジンは 403、メソッド違反は 405、本文上限超過は 413 です。

### 管理者による訂正・無効化

ギルドのアカウントメニューから「施設IDの対応管理」を開き、連携アプリと元のローカル ID で検索します。訂正時は新しい OSM 地物を指定し、変更理由を入力します。無効化した対応を再確定すると、同じ ID で前回より新しい版を照会できます。変更は履歴に残ります。

管理者 API は `GET /admin/submissions/mapping?source_app=…&external_id=…` と `PATCH /admin/submissions/mapping` です。変更には管理者セッションと CSRF トークンが必要です。PATCH に `source_app`、`external_id`、現在の `version`、`action`（`correct` または `invalidate`）、`reason` を送ります。訂正時は `osm_type` と `osm_id` も必須です。古い版を送ると 409 を返すので再照会します。

対応と変更履歴を候補原文から独立した `submission_mappings` と `submission_mapping_history` に期限を設けず保存します。元の受付 ID は再送の重複防止用に内部で保持します。候補原文を整理するときも、これら2テーブルを保持し、バックアップと復元の対象に含めてください。

## アカウント付きの既存 API

次の認証手順は既存のアカウント付き API 用です。まちのスクラップブックからの自動送信には上記の候補受付を使います。

本番 API の URL は `https://guild-api.openacrossbase.net/api` です。ブラウザから `fetch` の `credentials: 'include'` を指定します。ログインはブラウザを `/auth/login?return_app=machi-scrapbook` に遷移させ、OSM OAuth の完了後に登録済みの固定 URL へ戻します。OAuth の scope は `read_prefs` です。

`GET /me` の `user` でログインを確認し、変更リクエストに `X-CSRF-Token` として同じ応答の `csrf_token` を送ります。初回の許可オリジンは `https://machi-scrapbook.openacrossbase.net` です。外部アプリからアクセスできるのは `/me` と自アプリの本人向け申請 API です。ブラウザの動作確認には、[同一サイト認証の設定](SAME_SITE_AUTH.md)も参照してください。

## 既存 API と管理者 API

すべてのパスは API URL からの相対パスです。変更リクエストの本文は `Content-Type: application/json` を指定します。

| メソッド | パス | 応答 |
| --- | --- | --- |
| POST | `/submissions` | 初回は 201。再送は 200。どちらも `{submission}` |
| GET | `/submissions` | 200、`{submissions, next_before}` |
| GET | `/submissions/{id}` | 200、`{submission}` |
| PATCH | `/submissions/{id}` | 200、`{submission}`。再提出・取消 |
| GET | `/admin/submissions` | 200、`{submissions, next_before}` |
| GET | `/admin/submissions/{id}` | 200、`{submission, history, nearby}` |
| PATCH | `/admin/submissions/{id}` | 200、`{submission}`。施設情報の修正・審査・結果記録 |
| POST | `/admin/submissions/quest` | 201、`{request_id, submission_ids}`。選択した申請を1件のクエストにまとめる |

一覧は ID の降順で最大50件です。`next_before` が数値のときは次の取得で `?before=その値` を指定できます。`status` で状態を絞り込めます。申請は次の形式で作成します。

```json
{
  "source_app": "machi-scrapbook",
  "external_id": "22ed63ef-8e37-47f1-895f-1dade30f2cda",
  "latitude": 34.7,
  "longitude": 135.5,
  "name": "施設名",
  "tags": {"amenity": "cafe"},
  "source_info": "現地で名称と営業を確認",
  "publish_consent": true
}
```

`external_id` はアプリが保持する1〜128文字の識別子です。使用可能な文字は英数字と `_.:-` です。アプリ・ログイン利用者・外部識別子の組を再送に使うと、現在の申請を返します。施設名は最大120文字、確認情報は最大2,000文字です。緯度経度は有限の JSON 数値、タグは施設種別を含む1〜12組の文字列です。

`submission` は作成時の施設データ、`id`、`status`、`request_id`、`osm_type`、`osm_id`、`changeset_id`、`review_comment`、`version`、`created_at`、`updated_at` を返します。`publish_consent` は作成時にのみ送ります。確定前の依頼 ID・OSM 結果は `null` です。OSM ID と Changeset ID は桁落ちを避けるため応答で十進文字列として返します。

| 状態 | 意味 |
| --- | --- |
| `pending` | 審査待ち |
| `returned` | 差戻し。申請者が修正して再提出可能 |
| `rejected` | 却下 |
| `approved` | 承認済み。依頼公開後、OSM 地物の確認待ち |
| `completed` | 対象施設の OSM 型と ID を確認済み |
| `cancelled` | 申請者による取消 |

PATCH は現在の `version` と `action` を送ります。申請者の `resubmit` は `returned` が対象で、緯度、経度、施設名、タグ、情報源の全項目を再送します。`cancel` は `pending` と `returned` が対象です。管理者の `edit` と `approve` は `pending` が対象で、施設の全項目を送ります。`return` と `reject` は `pending` が対象で `comment` が必須です。

旧 API の管理者向け `complete` はクエスト公開前（`pending`）の候補に限ります。`osm_type`（`node`、`way`、`relation`）、正の `osm_id`、`match_confirmed: true`、照合内容の `comment` を送ります。新規編集時の `changeset_id` は任意です。サーバーは OSM API で地物の存在を確認し、審査者が位置・タグ・施設の対応を判断します。既存地物が見つかった場合は、依頼の公開前に確認結果を記録できます。

入力エラーは 400、未ログインは 401、権限・オリジン・CSRF エラーは 403、本人から見えない ID は 404、古いバージョンや状態競合は 409、OSM 地物の不存在は 422、OSM 照会障害は 502 です。新規申請と再提出の合計は利用者ごとに直近1時間あたり20件で、超過時は 429 と `Retry-After` を返します。POST の再送は同じ外部識別子を使ってください。PATCH の応答を受け取れなかった場合は GET で最新状態とバージョンを確認します。

## 審査と通常依頼

運営室の「クエスト管理」から「クエスト候補の管理」を開きます。実 OSM データの地図、周囲の地物、近隣申請候補を照らし合わせ、名称・タグ・情報源を確認します。比較表では保存済みの位置から約300 m以内の候補を近い順に最大20件表示します。地図のマーカーは比較表の該当行と対応しており、同じ位置の申請も表で個別に確認できます。近隣申請は照合の候補です。情報源の利用許諾と現地情報を確認し、必要な編集は iD 等で手動で行います。

### スクラップブックの申請データ

「クエスト管理」→「スクラップブックの申請データ」で、まちのスクラップブックから受け付けた申請を状態にかかわらず閲覧できます。施設名、座標、タグ候補、非公開の確認情報をどの状態でも編集できます。受付ID、送信元、審査状態と確定済み OSM 対応は既存の管理操作で扱います。

削除すると施設情報と申請の審査メモを消去し、一覧やクエストから申請を外します。再送による復活を防ぐための受付識別子と操作履歴は残ります。削除済みの申請は復元できません。すでに公開されたクエスト本文や返却済み OSM 対応を取り下げる場合は、それぞれの管理画面で操作します。

### マッパーの作業報告と管理者の確認

クエスト公開後、参加マッパーは作業報告で Changeset ID を指定します。候補管理はクエストの作成までです。作成済みのクエストを探す場合は、候補管理の「クエスト作成済み」からクエストを開きます。依頼の詳細にある「地図で作業報告を確認」を開き、地物の追加・変更・削除とタグを確認します。候補のローカル ID がある場合は、地図上の地物をタップし、紫の候補マーカーかメニューから紐づけ先を選べます。通常の依頼も同じ画面で確認します。地図に位置を出せない地物は、下の一覧から確認できます。削除された地物は紐づけできません。

施設のローカル ID は候補受付時に送信システムが指定した `external_id` です。紐づけは報告の承認時に保存されます。管理者は複数の Changeset から選んだ紐づけをまとめて承認できます。問題がある報告はマッパーに差し戻します。

API ではマッパーが `POST /requests/{id}/report` に `changeset_ids` を送ります。`comment` は任意です。管理者は `POST /requests/{id}/review` に `assignment_id`、`report_version`、`action`（`approve` または `request_changes`）を送ります。承認時の `links` は `submission_id`、`changeset_id`、`osm_type`、`osm_id` を含む配列です。サーバーは地物が報告された Changeset に含まれることを確認してから保存します。マッピング依頼全体の完了は依頼者が通常の完了操作で行います。

### 複数の候補を1件のクエストにまとめる

管理者は「依頼を掲示する」フォームで「まちのスクラップブックから届いた候補を選ぶ」を開き、審査待ちの施設を選択できます。タイトル・カテゴリ・作業内容を確認してから掲示します。候補管理の審査待ち一覧からも公開できます。クエストは既存のマッピング依頼として公開し、各申請は同じ依頼に紐付きます。公開する施設名・位置・タグ候補は自動で作業内容に追加します。情報源・外部識別子は掲載しません。OSM 地物の確認と完了は施設ごとに記録します。

管理者向け候補一覧の `source_app` で送信元を絞り込めます。API で作成する場合は、管理者のセッションと CSRF トークンを付けて次の JSON を送ります。通常依頼と同じ `difficulty`、`difficulty_factors`、`reward_text` を任意で指定できます。`submissions` には審査待ちの申請を1〜50件指定します。追加する施設情報を含めた説明の上限は5,000文字です。1件でもバージョンや状態が変わっている場合は 409 を返し、クエストを作成しません。

```json
{
  "title": "駅周辺の店舗を調べる",
  "category": "店舗・施設",
  "description": "営業状況と OSM 上の重複を現地で確認してください。",
  "submissions": [{"id": 123, "version": 1}, {"id": 124, "version": 2}]
}
```

## 配置と確認

1. DB をバックアップし、既存環境では `db/migrations/004_submissions.mysql.sql` を適用します。SQLite は同名の `.sqlite.sql` を使用します。新規環境は更新済みのスキーマから初期化できます。本番 MySQL で `SHOW COLUMNS FROM requests LIKE 'registration_closed'` が結果を返さない場合は、API 配置前に `db/migrations/005_registration_closed.mysql.sql` も適用します。これは既存の参加受付締め切り機能に必要な列です。すでに施設申請を導入済みの環境も含め、匿名受付とクエストを使用するには API 配置前に `006_anonymous_and_quests.mysql.sql` を一度適用します。SQLite では同名の `.sqlite.sql` を使用します。続けて `007_submission_mappings.mysql.sql`（SQLite は `.sqlite.sql`）を適用し、既存の確定済み匿名対応をコピーしてから API を配置します。
2. さくら側に `api/submission-handlers.php`、`api/index.php`、`api/.htaccess` を配置し、稼働中の非公開 `config.php` にサンプルの `submission_apps` を追加します。`submission_admin_osm_ids` には運用者の OSM 数値 ID を整数で設定します。ギルドの `frontend_origins`、Worker の API URL、OSM OAuth の登録と Cookie 設定は同一サイト構成を使用します。
3. API を確認してからギルドのフロントエンドを公開します。外部アプリの画面実装と公開は外部アプリ側で行います。
4. まちのスクラップブックの連携処理から候補を送信し、受付 ID が返ることを確認します。ギルド管理者が候補を選んでクエストを公開し、対象施設を確認した後に OSM 地物の ID を記録します。

ローカルで審査画面を開く場合は、実際に開くオリジン（例 `http://127.0.0.1:8080`）を `frontend_origins` に登録します。

ローカルの API スモークテストは `bash tests/run_smoke_test.sh` です。OSM の応答をテスト用に差し替え、非公開審査、再送、依頼化、OSM 地物の存在確認・障害時の扱い、結果取得を確認します。実アカウントでの OAuth 往復と、外部アプリの実ブラウザから本番 API に接続する確認は公開環境で実施する項目です。
