# SeriesGrid-RealTimeFeed（SeriesGrid リリース情報フィード自動収集）

SeriesGrid アプリの共通データ `public/data/public_series.json` を、**外部AI API・有料APIキー一切なし**で自動更新するリポジトリです。収集は GitHub Actions 上の Node.js（標準 `fetch` + `cheerio`）だけで完結します。**GitHub Secrets の登録は不要です。** アプリ側も PAT 等の設定は不要で、固定の raw URL からフィードを取得します。

収集方針は「特定作品を特別扱いせず、漫画の次巻・アニメの次回話数と続編時期を幅広く網羅収集する」です。

## 出力フォーマット

```json
{
  "updatedAt": "2026-12-11T01:37:53+09:00",
  "items": [
    {
      "externalId": "bgm_657656_ep11",
      "mediaType": "anime",
      "seriesTitle": "テムパル～アイテムの力～",
      "displayTitle": "テムパル～アイテムの力～ 第11話「呪われた教皇」",
      "episodeOrVolume": "第11話",
      "date": "2026-12-11",
      "time": null,
      "platformOrPublisher": null,
      "seasonTag": "2026年秋",
      "sourceUrl": "https://bgm.tv/subject/657656"
    }
  ]
}
```

- `mediaType` は `anime` / `manga` / `news`
- `date` は `YYYY-MM-DD`。時期のみ判明（続編の季節など）の場合は `date: null` で `seasonTag`（例 `2027年春`）を保持
- 実行日（JST）より過去の日付は除外し、`date` 昇順（null は末尾）
- 重複は externalId と「種別＋正規化タイトル＋日付＋話数/巻数」で統合
- 一部ソースが失敗しても全体は止めず、既存 JSON の未来分とマージして保存（再実行しても重複しません）

## 収集ソース（2026-12-11 実測で成立した4本）

| ソース | 状況 | 内容 |
|---|---|---|
| A: Bangumi カレンダー＋エピソードAPI | 動作（アニメ主軸） | `api.bgm.tv/calendar` の今期放送中114作品について `/v0/episodes` から次回話数・日本語サブタイトル・放送日を取得。実測 **77件**（残りは未来話データ未登録・長期作品の遅延等）。放送局・放送時刻は取得できないため `time` / `platformOrPublisher` は null。中国アニメ等も含まれる |
| B: Kitsu upcoming / current | 動作（続編・新作） | `kitsu.io/api/edge/anime` の upcoming（TV/ONA/劇場版）全件から開始予定日と日本語タイトル（ja_jp）を取得。実測 **86件**。開始日が月末プレースホルダで tba 付きのものは `date: null`＋`seasonTag`。加えて current の `nextRelease` が未来の長期放送作品を補完（実測3件、話数は取れない） |
| C: BOOK☆WALKER 配信予定（マンガ） | 動作（漫画主軸） | `bookwalker.jp/schedule/?qcat=2&qnot_bnst=2`（マンガ・分冊版除く）の全ページ（実測1,494件・25ページ）からタイトル・レーベル・配信日を取得し、巻数をタイトル末尾から抽出（実測 **1,493件**、巻数抽出率約73%）。**電子配信日であり、紙の発売日と数日ずれる場合がある**。雑誌号・合冊版・タテヨミ話数単行本も含まれる |
| D: PR TIMES キーワードページ | 動作（ニュース補完） | キーワード「アニメ／マンガ／アニメ化／続編」の新着見出しから、続編・第N期・放送/発売/配信決定などの信号があり、未来の日付または時期が読み取れるものだけを `news` として保持。実測 **5件**（見出しのみ判定のため件数は日により変動。既存JSONとマージされ蓄積する） |

合計実測（2026-12-11 ローカル）: **1,664件**（manga 1,493 / anime 166 / news 5、date:null は37件）／実行 **約17〜47秒**（Bangumi の作品別リクエスト数が主因で、ネットワーク状況により変動）。

## 実測して不採用にしたソース（記録）

- **しょぼいカレンダー（cal.syoboi.jp）**: 公開JSON（json.php）・RSS・トップとも Cloudflare にブロックされ **HTTP 403**。話数・放送局・時刻が取れる理想のソースだが、自動取得の前提が成立しないため不採用
- **AniList GraphQL**: キー不要だが同様に **HTTP 403**（Your request was blocked）で不採用
- **コミックナタリー RSS（natalie.mu/comic/feed/news）**: 音楽ナタリーと同じ AWS WAF Human Verification で **HTTP 405**、取得不可
- **openBD**: ISBN指定の書誌取得は動作するが、新刊一覧の取得手段が無いため単体では不採用（版元ドットコムの近刊ISBN一覧と組み合わせる案は、近刊ページがJSアプリで全件取得APIの特定に至らず見送り）
- **Google Books API（キーなし）**: 共有クォータ超過で **HTTP 429**。キーなし運用は成立しない
- **国立国会図書館サーチ SRU API**: 動作し発売日も日単位で取れるが、広い日付範囲クエリは応答が遅く同時アクセス制限（Too Many Requests）にも当たる。漫画だけに絞る確実な条件も確認できなかったため不採用
- **Jikan（MyAnimeList 非公式API）**: 応答タイムアウトで取得不可
- **MANTANWEB**: RSS・トップとも **HTTP 403**
- **アニメイトタイムズ**: トップは取得できるが公式RSSが無く、ニュース一覧URLも404のため不採用（PR TIMES で代替）
- **Anime News Network RSS**: 取得できるが英語タイトルのため不採用

## 既知の制約

- アニメの放送局・放送時刻・配信プラットフォーム名は原則取れない（Kitsu 補完分のみ時刻と TV/配信/劇場版の別が付く）
- Bangumi のエピソード日付はコミュニティ登録のため、長期放送作品では遅延や欠落がある（例: ONE PIECE は Kitsu 補完で次回日時を保持）
- 漫画は電子配信日ベース。紙のみ発売の作品や、BOOK☆WALKER 未取扱レーベルは漏れる
- ニュースは見出し判定のみで、本文にしか時期が書かれていない続編発表は拾えない

## 運用

- GitHub Actions が1日3回（JST 08:00 / 12:00 / 20:00）自動実行し、`public_series.json` に変更があれば自動でコミットします
- 手動実行は GitHub の Actions 画面から `workflow_dispatch` で可能です（PAT等の発行は不要です）
- アプリ本体のデプロイはこのリポジトリでは行いません
