# こんだて帖 — ChatGPTの献立表

ChatGPTに献立・レシピ・買い物リストを作ってもらい、それを**献立表として保存**するローカルWebアプリです。

- 依存パッケージなし（Node.js 標準機能 + SQLite `node:sqlite` + Vanilla JS）
- データはこのフォルダ内の `data/app.db` に保存（外部送信なし）
- スマホ幅にも対応したレスポンシブUI

## 必要なもの

- Node.js **22.5 以上**（`node:sqlite` を使うため。動作確認は Node 26 で実施）

## 起動

```bash
npm start
```

ブラウザで http://localhost:3000 を開きます。終了は Ctrl+C。

ポートやDBの保存先は環境変数で変更できます。

```bash
PORT=3001 npm start                 # 別ポートで起動（PowerShellは $env:PORT=3001; npm start）
APP_DB=./data/test.db npm start     # DBファイルを変更
```

## 使い方（ChatGPTの返答を貼り付ける）

1. アプリの「＋ 新しい献立」で、開始日・**作る食事**（朝食・昼食・夕食から選択）・何日分・何人分・こだわりを入力
   - 「昼食だけ」「夕食だけ」のように選んだ食事だけの献立・レシピ・買い物リストが作られ、献立表にもその食事だけが並びます
2. 「**ChatGPTで開く ↗**」を押すと、`https://chatgpt.com/?q=<プロンプト>` でプロンプトが入力済みの ChatGPT が開く。そのまま送信（うまく開かない場合は「コピー」して ChatGPT に手動で貼り付け）
3. ChatGPT の返答をそのまま、取り込み欄に貼り付けて「取り込む」
4. プレビューで日ごとの料理・タイトルを確認し、「この献立を保存する」

保存した献立は一覧に並び、開くと次のことができます。

- **一覧の並べ替え**: カード右上のつまみ（⠿）をドラッグ＆ドロップして順番を移動（スマホのタッチ操作にも対応）。つまみにフォーカスして ↑↓（←→）キーでも移動できます。並び順は自動で保存され、再読み込みしても保たれます
- **献立表タブ**: 日付×朝・昼・夕の表。料理をクリックすると材料と作り方のレシピを表示
- **買い物リストタブ**: 全料理の材料を食材ごとに自動集約（同じ単位は合算: `200g + 300g → 500g`、`0.3kg + 200g → 500g`）。カテゴリ別に並び、チェック状態はすぐ保存される
- 献立の削除（一覧カードまたは詳細画面から）

## 使い方（OpenAI APIで直接生成・任意）

```bash
# .env ファイルを置く（.env.example をコピーして編集）か、環境変数を設定
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-4o-mini   # 省略時 gpt-4o-mini
```

- 利用料は OpenAI の API 料金に従います。
- `.env` はアプリ起動時に読み込まれます（既存の環境変数が優先）。
- APIキーはブラウザには送られず、サーバー側でのみ使います。

## 取り込めるChatGPTの返答

プロンプトが指定する形（`days` に日ごとの `meals` が入った JSON）を基本に、次のような揺れも吸収します。

- 説明文付きの返答、` ```json ` のコードブロックの有無
- 返答中のJSONを自動で抽出（例文のJSONが混ざっていても、`days` が空でないものを優先）
- 末尾カンマの軽微なJSONエラー
- `{ "meal_plan": {...} }` などのラップ
- `朝食` / `breakfast` などの表記ゆれ、`type` のない料理（その他扱い）
- 材料の `category` の表記ゆれ → 8カテゴリに正規化
- 分量の `200g` / `1/2個` / `1と1/2個` / `大さじ1` / `0.3kg` など。`適量` `少々` `2〜3個` はそのまま表示して重複だけ除去

読み取れない場合は理由を画面に表示します（空・JSONなし・`days` なし など）。

## Cloudflare Workers で公開する（無料枠だけ）

`worker.js` は Cloudflare Workers 版です。Workers Free・D1 無料枠・Workers Assets・Secrets だけで動き、有料の Containers や R2、Queues は使いません（ドメインも `*.workers.dev` なら不要）。

```bash
npx wrangler login                 # ブラウザで Cloudflare にログイン
npx wrangler d1 create kondatecho  # 出力の database_id を wrangler.jsonc に貼る
npx wrangler d1 migrations apply kondatecho --remote
npx wrangler secret put OPENAI_API_KEY # 任意（API生成を使う場合）
npx wrangler secret put GITHUB_TOKEN # 任意（要望を GitHub issue にする場合）
npx wrangler deploy
```

管理者機能（要望一覧の閲覧など）を使う場合は、Secret に `ADMIN_EMAIL` を設定して管理者のメールアドレスを指定してください。未設定の場合、管理者機能は無効です。未設定なら新規登録は閉じず、最初のアカウントも通常のユーザーになります（最初のアカウントが自動で管理者になる仕組みはありません）。設定した状態では、そのメールアドレスがまだ存在しないときは登録をそのメールアドレスに限定します。

デプロイ後に表示される `https://kondatecho.<subdomain>.workers.dev` を開くとログイン画面になります。「新規登録」からメールアドレスとパスワードでアカウントを作成してください。献立はアカウントごとに分離され、最初に作ったアカウントが導入前の献立を引き継ぎます。パスワードは PBKDF2-SHA256 でハッシュ化して D1 に保存します。

ログインについて:

- ログイン状態は90日間保持し、使うたびに期限を延長します（1日1回まで）。期限切れのセッションは無効になります。
- ログインIDはメールアドレスです（大文字・小文字は区別しません）。以前にユーザー名で登録したアカウントは、そのユーザー名でもログインできます。
- 前回ログインしたメールアドレスは端末の Cookie に1年間保存し、次のログイン画面で自動入力します。パスワードは保存しません。ログアウトしてもメールアドレスだけは残します（入力の手間を減らすため。不要ならブラウザの Cookie を削除してください）。
- パスワードは8文字以上で、ログイン・新規登録画面の「表示する」ボタンで入力内容を確認できます。
- このアプリはメールを送れないため、パスワードの再発行機能はありません。忘れた場合はアプリの管理者に相談してください。
- 総当たり対策: 同じメールアドレスと IP アドレスでのログイン試行は 15 分間に 10 回までです（カウンタは D1 に保存され、複数インスタンス間でも同じ制限になります）。

Cloudflare Access（メールのワンタイム PIN など）を使うこともできますが、無料プランでも支払い方法の登録が必要です。

ローカルで Workers 版を動かす場合:

```bash
cp .dev.vars.example .dev.vars   # 必要なら値を編集
npm run worker:migrate          # ローカルの D1 にスキーマを作る
npm run worker:dev              # http://localhost:8787
```

- データは D1 に保存されます。`data/app.db`（Node 版）とは別物です。
- アカウント機能は Workers 版のみです（Node 版はローカルの単一ユーザー扱い）。
- OpenAI API の利用料は従来どおり OpenAI 側に発生します（Cloudflare 側は無料枠内で運用可能）。

### 要望フォーム

アプリの「要望・不具合」リンク（`/feedback`）から、要望・不具合・その他を管理者に送れます。ログイン中でも未ログインでも送れ、お名前と連絡先は任意（匿名可）です。送信内容は D1 の `feedback` テーブルに保存し、送信元のページ名も自動で添えます。IP アドレスは保存しません。

- 管理者は環境変数 `ADMIN_EMAIL`（または Secret）に一致するアカウントです。最初のアカウントが自動で管理者になる仕組みは廃止しました。
- 管理者は `/admin/feedback` で一覧を読めます（アプリの上部にも「要望一覧」リンクが出ます）。
- 本文は2000文字まで、同じ送信者（ログイン中はユーザー、Cookie があれば訪問者ID、Cookie がなければ IP アドレス）からの連投は10分間に5件までです。Cookie も IP もない匿名は共通カウンターで制限します（カウンタは D1 に保存され、複数インスタンス間でも同じ制限になります）。
- 送信時に `GITHUB_TOKEN` があれば、GitHub の `neoenox/kondatecho` リポジトリへ issue を作成します（issue タイトルは `[種類] 本文の先頭`、本文に種類・本文・お名前（あれば）・連絡先（あれば）・送信元ページ・送信日時を入れます。ラベルは種類ごとに入りますが、無いラベルは作らない）。トークンがない・API が失敗したときは、要望は D1 に保存されたまま「ありがとう、いただきました。」で終わります。issue 未作成の要望は、管理画面の一覧で「issue 未作成」と分かります。
- 管理者は `/admin/feedback` の一覧から各要望に「issue を作る」「再送」ボタンを押せます（トークンを後から入れた場合に拾えます）。
- D1 のマイグレーション `migrations/0005_feedback.sql`・`migrations/0006_feedback_issue.sql`・`migrations/0007_rate_limit.sql` は自動デプロイのワークフローが適用します。

### 自動デプロイ

`main` ブランチに push すると、GitHub Actions（`.github/workflows/deploy.yml`）がテストを実行し、Cloudflare Workers（Worker 名 `kondatecho`）に自動デプロイします。

- リポジトリの Secrets に `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` の登録が必要です。
- 本番の D1 マイグレーション（`npx wrangler d1 migrations apply kondatecho --remote`）はこのワークフローが自動で適用します。手動でデプロイする場合や、新しい環境を用意する場合は、上の手順で先に実行してください。
- ローカルでの起動は「起動」、テストは「開発・テスト」の節を参照してください（Node.js 22.5 以上、`npm test`）。

## 開発・テスト

```bash
npm test
```

- `tests/parser.test.js` — 分量パース・買い物リスト集約・ChatGPT返答パーサー・プロンプト生成
- `tests/api.test.js` — APIの一連の流れ（取り込み→保存→一覧→並べ替え→チェック→削除）、既存DBの移行、OpenAI連携（モック）
- `tests/auth.test.js` — パスワードハッシュ、ログイン・新規登録画面、メールアドレスの記憶、セッション期限と延長
- `tests/feedback.test.js` — 要望フォームの入力チェック・連投制限・保存・管理者一覧・GitHub issue 作成

## 構成

```text
server.js           HTTPサーバー（静的配信 + JSON API）。テスト用に createApp をエクスポート
lib/meta.js         カテゴリ・食事タイプ・日付の正規化
lib/prompt.js       ChatGPTに送るプロンプト生成
lib/parser.js       ChatGPT返答のJSON抽出・正規化
lib/aggregate.js    分量パースと買い物リスト集約
lib/db.js           SQLiteスキーマと保存・取得
lib/feedback.js    要望フォームの入力チェック・連投制限・画面（Node / Workers 共通）
lib/github.js      GitHub issue 作成（要望フォームの送信時に呼ぶ）
public/index.html   画面の外枠
public/app.js       画面の描画・操作（Vanilla JS）
public/style.css    スタイル
tests/              node:test のテスト
data/app.db         保存データ（初回起動時に自動作成・.gitignore対象）
```

## API 一覧

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/api/config` | API生成の可否・モデル名・カテゴリ一覧 |
| POST | `/api/prompt` | 条件からプロンプト生成 |
| POST | `/api/parse` | ChatGPTの返答テキストを取り込む（保存はしない） |
| POST | `/api/generate` | OpenAI APIで直接生成（要 `OPENAI_API_KEY`） |
| GET | `/api/menus` | 保存した献立の一覧 |
| GET | `/api/calendar` | ログイン中の利用者の全献立の日付・料理名（カレンダー用） |
| POST | `/api/menus` | 正規化済みの献立を保存 |
| GET | `/api/menus/:id` | 献立の詳細（日・料理・レシピ・買い物リスト） |
| DELETE | `/api/menus/:id` | 献立を削除 |
| PATCH | `/api/menus/order` | 献立一覧の並び順を保存（`{ ids: [並べ替え後のID順] }`） |
| PATCH | `/api/menus/:id/items/:itemId` | 買い物リストのチェック切り替え（`{ checked: true/false }`） |
| GET/POST | `/feedback` | 要望フォーム（ログイン不要） |
| GET | `/admin/feedback` | 要望一覧（管理者のみ） |
| POST | `/admin/feedback/:id/issue` | 管理者がその要望の GitHub issue を作る |
| POST | `/admin/feedback/:id/resend` | その要望をもう1つ GitHub issue として再送 |

## メモ

- サーバーは `127.0.0.1` のみにバインドするので、同じPC以外からはアクセスできません。
- Host は `localhost` / `127.0.0.1` / `::1` だけを受け付け、クロスサイトからの API 呼び出しは拒否します（DNS rebinding・CSRF 対策）。
- OpenAI API での生成は同時 2 件までです（同時実行制限）。
- 献立削除は確認ダイアログのうえ、献立・料理・買い物リストのチェックをまとめて削除します。元に戻せないので注意してください。
