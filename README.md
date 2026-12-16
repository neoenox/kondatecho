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

- **献立表タブ**: 日付×朝・昼・夕の表。料理をクリックすると材料と作り方のレシピを表示
- **買い物リストタブ**: 全料理の材料を食材ごとに自動集約（同じ単位は合算: `200g + 300g → 500g`、`0.3kg + 200g → 500g`）。カテゴリ別に並び、チェック状態はすぐ保存される
- 献立の削除（一覧カードまたは詳細画面から）

## 使い方（OpenAI APIで直接生成・任意）

`OPENAI_API_KEY` を設定すると、「OpenAI APIで直接生成」ボタンが有効になり、アプリから直接献立を生成できます。設定しなくても上記の貼り付け方式で全機能使えます。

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

## 開発・テスト

```bash
npm test
```

- `tests/parser.test.js` — 分量パース・買い物リスト集約・ChatGPT返答パーサー・プロンプト生成
- `tests/api.test.js` — APIの一連の流れ（取り込み→保存→一覧→チェック→削除）、OpenAI連携（モック）

## 構成

```text
server.js           HTTPサーバー（静的配信 + JSON API）。テスト用に createApp をエクスポート
lib/meta.js         カテゴリ・食事タイプ・日付の正規化
lib/prompt.js       ChatGPTに送るプロンプト生成
lib/parser.js       ChatGPT返答のJSON抽出・正規化
lib/aggregate.js    分量パースと買い物リスト集約
lib/db.js           SQLiteスキーマと保存・取得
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
| POST | `/api/menus` | 正規化済みの献立を保存 |
| GET | `/api/menus/:id` | 献立の詳細（日・料理・レシピ・買い物リスト） |
| DELETE | `/api/menus/:id` | 献立を削除 |
| PATCH | `/api/menus/:id/items/:itemId` | 買い物リストのチェック切り替え（`{ checked: true/false }`） |

## メモ

- サーバーは `127.0.0.1` のみにバインドするので、同じPC以外からはアクセスできません。
- 献立削除は確認ダイアログのうえ、献立・料理・買い物リストのチェックをまとめて削除します。元に戻せないので注意してください。
