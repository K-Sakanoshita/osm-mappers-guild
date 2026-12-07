# 依頼掲示板の地域検索

掲示板の初期値「全国・全地域」は、国内・海外・場所指定なし・判定対象外を含みます。依頼範囲が県境に触れる場合や複数の都道府県をまたぐ場合は、該当するすべての都道府県で検索できます。

- `GET /requests?prefecture=27&quest_kind=single&status=open&limit=30` は大阪府と交差する募集中の単発依頼を返します。都道府県の値は ISO 3166-2 の `JP-` に続く `01`〜`47` です。
- 同じ `prefecture` に `hokkaido-tohoku`（北海道・東北）、`kanto`（関東）、`chubu`（中部）、`kinki`（近畿）、`chugoku`（中国）、`shikoku`（四国）、`kyushu-okinawa`（九州・沖縄）を指定できます。地方内のいずれかの都道府県と交差する依頼が対象です。
- `prefecture=overseas` は都道府県と交差せず、国外陸域データと交差する位置付き依頼です。海だけの範囲やデータのすき間は判定対象外です。
- `prefecture=worldwide` は場所指定なしの依頼です。不明な値は HTTP 400 です。既存の `area=located|worldwide` と `bbox` は引き続き利用できます。地図室は表示範囲の `bbox` を使います。
- 依頼レスポンスの `prefectures` は都道府県コード配列です。`region_status` は `japan`、`overseas`、`worldwide`、`unclassified`（判定対象外）、`pending`（未集計）です。境界ファイルを読み込めないとき、場所付き依頼の登録・範囲変更は HTTP 503 になります。

## 境界データ

都道府県は OpenStreetMap contributors ©、ODbL 1.0 の OSM/Wambacher データを収録した geoBoundaries の 2017 年版（`9469f09`）です。ポリゴンの頂点・穴・離島を維持して小数点以下7桁に丸め、ポリゴン単位で範囲を索引化しています。矩形全体と交差判定するため、広域矩形も同じ規則で扱います。海上でも元の都道府県ポリゴンと重なる場合はその県に含まれます。県境・海岸・埋め立て地の判定はこの版の収録範囲に準じます。 [OSM の著作権とライセンス](https://www.openstreetmap.org/copyright) · [都道府県データ](https://media.githubusercontent.com/media/wmgeolab/geoBoundaries/9469f09/releaseData/gbOpen/JPN/ADM1/geoBoundaries-JPN-ADM1.geojson)

国外の陸域確認には Natural Earth 1:10m Admin 0 Countries v5.1.2（パブリックドメイン）を使用しています。元データの縮尺で収録されていない小島や海域は判定対象外になります。 [国外陸域データ](https://github.com/nvkelso/natural-earth-vector/blob/v5.1.2/geojson/ne_10m_admin_0_countries.geojson)

生成元の SHA-256 は日本が `fc30ddd3956821bf4b24828bc53f36683c812eb8c0d9207c46c6c261a2aaa50b`、世界が `239eec57ac17f100a11e2536cffc56752c318b50ae765b0918ff7aab4ce8f255` です。更新する場合は、ISO コード付きの全47都道府県の OSM 由来データを用意し、版・出典・ハッシュを更新して、次の手順で再生成します。

```sh
python3 scripts/build-region-data.py japan.geojson world.geojson api/region-data
```

`api/region-data` は、上記の二つのデータセットを検索用に変換したものです。依頼の検索時は外部サービスへの問い合わせが発生しません。

## 移行

1. 既存 DB と API をバックアップする。
2. DB の種類に応じて `db/migrations/009_request_regions.mysql.sql` または `009_request_regions.sqlite.sql` を適用する。
3. PHP API と `api/region-data` を配置する。
4. PHP CLI で `php scripts/backfill-request-regions.php /path/to/api/config.php` を実行する。境界更新時も再実行する。依頼の本文・更新日時を変更せず、都道府県の対応を依頼単位で置き換える。
5. API の絞り込みを確認してからフロントエンドを公開する。
