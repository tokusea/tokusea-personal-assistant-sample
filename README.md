# tokusea-personal-assistant-sample

Slack や LINE で話しかけると、手元の Mac の Claude Code が仕事をする「常駐エージェント」の見本です。ふだん使っているものから、基盤の部分だけを取り出しました。

頼まれたことをするだけでなく、決めた時刻に自分で動き、結果を採点して次の手を変え、人・会社・考えを覚えていきます。Claude のサブスク（Pro/Max）でログインした、ふつうの `claude` をそのまま使います。

[はじめかた](#はじめかた) ・ [使い方](#使い方) ・ [グラフとループ](#グラフとループ) ・ [覚えていく記録](#覚えていく記録) ・ [仕組み](#仕組み) ・ [注意](#注意)

```mermaid
flowchart LR
    you(["あなた"]) <-->|"DM・メンション"| slack["Slack のスレッド"]
    you <-->|"トーク"| line["LINE 公式アカウント"]
    slack <--> bridge["bridge<br/>Mac に常駐"]
    line <--> bridge
    clock["定期実行<br/>graph-and-loops"] --> bridge
    bridge <-->|"スレッドごとに1つ"| claude["Claude Code"]
    claude <--> memory[("記録<br/>memory・people・thoughts など")]
    claude --> repos["仕事のリポジトリ"]
    claude --> chrome["Chrome"]
```

## できること

| | できること | 置き場 |
| --- | --- | --- |
| 💬 | Slack のスレッドで仕事を頼む。続きは同じスレッドに書くだけ | `bridge/` |
| 📱 | 外出先から LINE で頼む。写真やファイルも送れる（任意） | `bridge/line/` |
| ⏰ | 決めた時刻に自分で動き、結果を Slack に出す | `graph-and-loops/` |
| 🔁 | 事業の数字を見て施策を進め、別のエージェントが採点し、次の手を変える | `graph-and-loops/` |
| 🧠 | 好み・決めたこと・人・会社・考えを、Git のファイルとして覚える | `memory/` など |
| 🌐 | Chrome を操作する。同じサイトを同時に触らないよう順番を取る | `bridge/core/chrome.ts` |

## こんなふうに使う

```text
あなた       @my-agent 先週の問い合わせを数えて、多い理由を3つ教えて
             └ 👀 受け取った
my-agent     料金の質問がいちばん多く、42件中18件でした。…
あなた       じゃあ料金ページの直しを PR にして          ← 続きはメンションなし
my-agent     PR を出しました。https://github.com/…
             └ ✅ 終わった
```

（件数は例です）

ほかの頼み方

- 「毎週月曜の9時に、この数字をまとめて投稿して」：`schedule.json` に予定を足す
- 「これ覚えておいて」：`memory/` に書いてコミットする
- 「止めて」：動いている作業を止める。次に書けば続きから再開する

## はじめかた

前提：Mac、[bun](https://bun.sh)、tmux、git、gh、Claude Code（`claude` にログイン済み）、Chrome と Claude in Chrome（ブラウザ操作を使うなら）。

1. Slack App 作成: <https://api.slack.com/apps> → Create New App → From a manifest → `bridge/slack-manifest.yaml` を貼り付け
2. Basic Information → App-Level Tokens で `connections:write` 付きトークン作成 → `SLACK_APP_TOKEN` (`xapp-...`)
3. Install App でワークスペースにインストール → Bot User OAuth Token → `SLACK_BOT_TOKEN` (`xoxb-...`)
4. 自分の Slack メンバーID（プロフィール → ︙ → メンバーIDをコピー）→ `SLACK_ALLOWED_USERS`
5. 設定:

   ```bash
   # 先に、写しを private なリポジトリとして作る（会議や人の記録がたまるので、公開の fork では使わない）
   git clone <自分のリポジトリ> ~/development/<リポジトリ名>
   cd ~/development/<リポジトリ名>
   bridge/tools/pull-all.sh   # repos.json のリポジトリのうち、まだ無いものの clone コマンドを出す
   cd bridge
   bun install
   cp .env.example .env   # 値を記入
   # 起動の前に、下の「自分用に置き換えるもの」を済ませる
   ./start.sh
   ```

6. 再起動コマンドを使えるようにする（`bridge/` で実行）: `ln -s "$PWD/restart.sh" ~/.local/bin/my-agent`
7. Slack で bot に DM（またはチャンネルで `@my-agent ...`）

### 自分用に置き換えるもの

1. `CLAUDE.md` の `<エージェント名>`、`memory/index.md` のプロフィールと好み（`<...>` の所）
2. `bridge/slack-manifest.yaml` のアプリ名（`my-agent`）。変えたら `bridge/restart.sh` のコマンド名と `CLAUDE.md` の `my-agent` も揃える
3. `graph-and-loops/_config.json` の `channel`（通知を出すチャンネル ID）と、`graph-and-loops/secretary/` の手順の `<...>`
4. `repos.json`（仕事のリポジトリ。なければ `repos` を空に）
5. `graph-and-loops/sample-site/` を写して、自分の事業のグラフを1枚作る（見本は消してよい）
6. `.claude/settings.json` の `permissions`（自動で許可したいコマンド）

### LINE でも使えるようにする（任意）

先に Slack の設定を済ませてください（定期実行の投稿や、実行の許可ボタンは Slack に出ます）。

1. [LINE Official Account Manager](https://manager.line.biz/) で自分用の公式アカウントを作り、設定の「Messaging API」で利用を始める。応答メッセージはオフ、Webhook はオンにする
2. [LINE Developers](https://developers.line.biz/console/) でそのチャネルを開き、チャネル ID とチャネルシークレットを `.env` の `LINE_CHANNEL_ID`・`LINE_CHANNEL_SECRET` に書く（アクセストークンは bridge が自動で取るので要らない）
3. [ngrok](https://dashboard.ngrok.com/) で authtoken と固定ドメインを用意し、`NGROK_AUTHTOKEN`・`NGROK_DOMAIN`（`https://` は付けない）に書く
4. bridge を再起動し、LINE Developers の Webhook URL に `https://<NGROK_DOMAIN>/line/webhook` を入れて「検証」を押す
5. 公式アカウントを友だち追加して何か送る。まだ登録していない人なので返事は来ず、userId が `bridge/.run/line-unknown.json` に残る
6. その userId を `LINE_ALLOWED_USERS` に書いて、もう一度再起動する。次からは返事が来る

グループでも使うなら、公式アカウントのグループ参加を許可して招待し、bridge のログに出る `joined group C...` の ID を `LINE_OPEN_GROUPS` に書きます。そのグループではメンバーの誰がメンションしても動くので、信頼できる人とのグループだけにしてください。

### チャンネルごとに別の場所で動かす（任意）

チームで使うチャンネルなど、自分の記録を見せずに動かしたいときに使います。

1. そのチャンネル用のリポジトリを、`../team-bot` のように隣に clone する
2. `workspaces.json` にチャンネル ID・`dir`・`prompt` を書く（決まりの見本は `bridge/prompts/workspace.md`）
3. 許可リスト外の人にも使わせるなら、`.env` の `SLACK_PUBLIC_CHANNELS` に入れる

## 使い方

- DM: そのまま話しかける / チャンネル: `@メンション`（返信はスレッドに付く）
- チャンネルのスレッドで一度動いたら、そのスレッドの続きはメンションなしで反応する（許可リストの人の投稿だけ）。ただし、人が2人以上投稿しているスレッドでは、`@メンション` した投稿にだけ反応する（ほかの投稿は、次に呼ばれたときの材料になる）
- ボットを招待したチャンネルの投稿は、全員分を `bridge/.run/channels.db`（SQLite・全文検索つき）に記録する。記録するだけで、それをきっかけには動かない。呼ばれたときの材料になる（セッションは `bun bridge/tools/channel-log.ts` で読む。90日で消える）
- ボットのいないチャンネルや Slack の URL は、`.env` に `SLACK_USER_TOKEN` を入れると、自分が入っているチャンネルに限って読める（`bun bridge/tools/slack-read.ts`。任意）
- 受信すると依頼の投稿に 👀、終わると ✅（完了。確認待ちで止めたものも含む）か ❌（失敗）に付け替える
- ファイルを添付すると、bridge が `bridge/.run/files/<メッセージの時刻>/` に保存し、その場所をメッセージに添えてセッションに渡す（200MB まで。30日で消える）
- ツール実行の許可が必要になると、スレッドに「許可／拒否」ボタンが届く（`yes abcde` と返信しても可）
- 動いている作業を止めるときは、⏳ に付く「止める」ボタンを押すか、そのスレッドに「止めて」（`停止`・`stop` なども可）とだけ書く。セッションは残るので、次に書けば続きから再開する
- LINE：そのまま話しかける（グループではメンションする）。「リセット」で新しい会話、「止めて」で停止。写真・ファイルも送れる。許可ボタンは出ないので、許可の要る操作は断られる。使う操作は先に `.claude/settings.json` で許可しておくか、Slack で頼む
- 様子を見る: `my-agent attach`（bridge のログが見える。抜けるのは `Ctrl-b d`）
- 再起動: `my-agent`（止める → 起動） / `my-agent -a`（起動後そのまま tmux につなぐ）
- 作業が終わってから再起動: `bridge/restart-when-idle.sh`（bridge の下の `claude -p` がなくなるまで待ってから再起動。最大2時間）。Slack から動くセッションは、bridge を変えたらこれを使う
- 止める: `tmux kill-session -t claude-slack`

## グラフとループ

仕事を「やって終わり」にせず、ゴールへ向けて回り続ける形にする考え方です。書き方は `graph-and-loops/README.md`。

- グラフ：事業のゴール1つと、そこへ向かうループの設計図（`graph.yml`）。人が読んで直すのはまずここ
- ループ：数字を見る → 施策を1つ進める → 作った側とは別のエージェントが採点する → 結果で次の手を変える
- 人の承認で止める所（`approve`）と、本番に出す人（`release`）も、グラフに書く
- 見本は `sample-site/`（架空の通販サイトの SEO。例の数字が入った台帳つき）、動く例は夜のループ `secretary/daily/`（その日のログ → 人のページ → メモリと考え → 点検 → 直す → 決められないことを聞く）

```mermaid
flowchart TB
    see["数字を見る"] --> pick["施策を1つ選ぶ"]
    pick --> ok{"人の承認<br/>approve"}
    ok --> make["実装する"]
    make --> rel["本番に出す<br/>release"]
    rel --> judge["別のエージェントが採点<br/>judge"]
    judge -->|"効いた"| wide["広げる"]
    judge -->|"効かない・判断できない"| back["広げずに次へ"]
    wide --> see
    back --> see
```

`graph.yml` は、たとえばこう書きます。

```yaml
goal: 検索から来た人の購入を増やす

loops:
  seo:
    job: sample-site/seo
    score: 対象のページの、検索からのクリック数（28日）
    steps:
      - do: 伸びしろの大きいページか語を探し、施策を1つ選ぶ
      - approve: オーナー
        when: 新しい種類のページを作るとき
      - do: 実装して PR を出す
      - release: オーナー
      - judge: graph-and-loops/sample-site/seo/採点.md
        after: 公開から4週で中間、最長8週
    on_result:
      効いた: 同じ作りのページに広げる
      効かない: 戻して、次の施策へ
      判断できない: 広げずに、次の施策へ
```

## 覚えていく記録

記録はすべて Markdown で、このリポジトリに残ります。夜のループ（`secretary/daily`。初期は止めてある）を動かすと、毎晩つながりを育て、食い違いを直します。

```mermaid
flowchart TB
    src["Slack・会議・コミット・手書きメモ"] --> daily["その日のログ<br/>daily"]
    daily --> people["人のページ<br/>people"]
    people --> mem["事実と考え<br/>memory・thoughts"]
    mem --> check["別のエージェントが点検"]
    check -->|"決まるもの"| fix["直す"]
    check -->|"決まらないもの"| ask["Slack で聞く"]
    ask -->|"答え"| fix
```

| フォルダ | 中身 |
| --- | --- |
| `memory/` | 好み・決めたこと・事業の事実。`index.md` は毎回読み込まれる |
| `thoughts/` | 考え。1つ1ファイルで、原文を残す |
| `people/`・`companies/` | 人と会社のページ。ほかの記録への入口 |
| `meetings/`・`transcripts/` | 会議のメモと書き起こし |
| `daily/` | その日のログ |
| `notes/` | 自分で書くメモ。エージェントは頼まれたときだけ書き換える |

書き方の決まりは、それぞれの `README.md` にあります。

## 定期実行

事業ごとに `graph-and-loops/<事業>/` のフォルダを作り、`schedule.json` に「いつ動かすか」を書くと、bridge が毎日決まった時間帯のランダムな時刻に始めます。書き方は `graph-and-loops/README.md`。

- 一覧は `bun bridge/tools/jobs.ts`（次の予定時刻・前回の結果・設定の書き間違い）
- 時刻になると、bot が `channel` に「⏰ 定期実行: …」と投稿し、そのスレッドで `prompt`（＋`graph-and-loops/_config.json` の `note`）を実行します。返信すれば続きを話せます
- `command` を書くと、Claude を立てずにコマンドを動かします（失敗したときだけ知らせる）
- 定期実行の `prompt` は1つずつ順番に動きます。Chrome の順番待ちに入ったら、待たずに次のジョブへ進みます
- 1回だけの予定は `graph-and-loops/oneshot/schedule.json` に `dates` を付けて書きます。日付が過ぎたものは自動で消えます
- `schedule.json` は毎回読み直すので、変えても bridge の再起動は要りません
- 最初から入っている仕事：`secretary/usage-report`（毎晩、Claude の利用状況を投稿）、`secretary/daily`（夜のループ。材料を自分に合わせてから動かすので止めてある）、`sample-site/seo`（SEO の見本。止めてある）

## 仕組み

```mermaid
sequenceDiagram
    actor U as あなた
    participant S as Slack
    participant B as bridge
    participant C as claude -p
    U->>S: スレッドに書く
    S->>B: Socket Mode で届く
    B->>S: 👀 を付ける
    B->>C: 新しく起動、または前の会話から再開
    C-->>S: 途中経過・許可ボタン
    C->>B: 最後の返答
    B->>S: 返答を投稿し、✅ か ❌ に替える
    Note over C: 1回ごとに終了する
```

- Slack のスレッド1本 ＝ Claude Code のセッション1本。新しいスレッドなら新しいセッションを起動し、同じスレッドの続きなら `--resume` で前の会話から再開します（対応表は `bridge/threads.json`、365日で消える。会話ログも `.claude/settings.json` の `cleanupPeriodDays` で365日残す）
- 新しいスレッドでセッションを起動する前に、bridge がこのリポジトリを `git pull --rebase` します（失敗してもログに残して起動は続ける）。`bridge/` のコードの変更だけは、pull しても再起動するまで効きません
- 仕事の対象のリポジトリは、このリポジトリの隣（`../<名前>`）にそれぞれ clone して置きます（一覧は `repos.json`）
- `workspaces.json` に書いたチャンネルだけは、新しいスレッド（定期実行を含む）を別の場所で起動します。このリポジトリの `CLAUDE.md`・メモリ・channel-log は渡さず、Slack 向けの決まりは `prompt`（`bridge/prompts/workspace.md`）で渡します。Chrome のロックのフックと、このリポジトリ・ほかのセッションの会話ログを読めなくする deny ルールは、bridge が `--settings` で渡します（壁ではありません）。起動場所はスレッドごとに最初に決まります
- 最後の返答がスレッドに投稿されます。実行の許可は、そのスレッドに「許可／拒否」ボタンで届きます
- スレッド同士は並行して動きます。同じスレッドのメッセージは1件ずつ順番に流します
- Chrome の同じサイトは、1つのセッションしか同時に操作できません（違うサイトなら並べて動けます）。Chrome のツールを使う直前に、フック（`bridge/tools/chrome-lock.ts`）が bridge に順番を取りにいき、別のスレッドが同じサイトを使っていれば、その返答が終わるまで待ちます
- セッションには MCP サーバー（`bridge/tools/worker-mcp.ts`）が付き、`mcp__slack__reply`（途中経過）・`send_file`（ファイル）・`ask_bot`（別の Slack ボットに頼む）が使えます
- LINE のトークも同じ仕組みで動きます。受け口（webhook）は bridge が ngrok で公開し、LINE の署名が合うものだけを受け取ります

## 構成

```
tokusea-personal-assistant-sample/
├── CLAUDE.md          ← Claude が守ること（Slack での振る舞い、メモリ、仕事のリポジトリの扱い）
├── README.md          ← 人向けの説明（このファイル）
├── memory/            ← Claude のメモリ（index.md を CLAUDE.md から毎回読み込み、詳細はテーマごとのフォルダ）
├── thoughts/          ← オーナーの考え（1つ1ファイル）
├── meetings/ transcripts/ companies/ people/ daily/ notes/  ← 会議メモ・書き起こし・会社・人・日々のログ・手書きメモ（決まりは各 README.md）
├── .claude/           ← settings.json（フック）、hooks/（仕事のリポジトリのフックを呼ぶ）、skills/（スキル）
├── graph-and-loops/   ← 事業ごとのグラフ（graph.yml）と、定期実行のジョブ（schedule.json）
├── bridge/            ← Slack とつなぐコード（start.sh, restart.sh, .env）
│   ├── main.ts        ← 入口。下の部品をつなぐ
│   ├── config.ts      ← パスと .env の設定
│   ├── core/          ← セッション（スレッドごとの claude -p）、Chrome の順番、利用上限の記録、ローカル API
│   ├── slack/         ← Slack アプリ：受信、投稿、許可ボタン、チャンネルの記録、添付ファイル、別ボットへの依頼
│   ├── line/          ← LINE 公式アカウントからの入口（任意）
│   ├── triggers/      ← 人が書き込まなくても仕事を始めるもの（定期実行）
│   ├── prompts/       ← workspace（別の場所で動くチャンネル）に渡す決まり
│   └── tools/         ← セッションから動くもの（MCP サーバー、フック、channel-log、jobs.ts）
├── repos.json         ← 仕事のリポジトリの一覧（名前・URL・ブランチ）
└── workspaces.json    ← 別の場所で起動するチャンネル
```

## リポジトリを足す

1. `git clone -b <ブランチ> <URL> ../<名前>` し、`repos.json` に名前・URL・ブランチを足す
2. そのリポジトリにスキルがあれば、`.claude/skills/` にリンクを張る: `ln -s ../../../<名前>/.claude/skills/<スキル> .claude/skills/<スキル>`
3. Slack から動かすときの補足があれば、`CLAUDE.md` に `## <名前>` の節を足す
4. コミットして push する（bridge の再起動は要らない）

## Claude の利用状況

- bridge は、セッションごとの利用上限の状態（5時間枠・7日枠の利用率とリセット時刻）と、トークン数・API 換算の金額を `bridge/.run/usage.jsonl` に残します（90日で消える）
- 5時間枠が 80%、7日枠が 50%・80% を超えたとき、または上限に当たったときは、`graph-and-loops/_config.json` の `channel` に知らせます
- 上限に当たって止まったターンは、リセットの2分後に同じセッションで自動で続けます（続けて3回当たったらやめる）
- 手で見るときは `bun graph-and-loops/secretary/usage-report/run.ts --dry-run`

## lint

- Claude がファイルを書き換えるたびに、フック（`bridge/tools/lint-hook.ts`）がそのファイルに lint をかけます。`.ts`・`.json` は Biome（`biome.json`）、`.md` は markdownlint-cli2（`.markdownlint-cli2.jsonc`）
- まとめてかけるときは `cd bridge && bun run lint`

## 注意

- `SLACK_ALLOWED_USERS` に入っていないユーザーのメッセージは無視されます。自分だけにしてください（サブスクの認証情報を他人に使わせるのは規約違反になり得ます）
- `LINE_ALLOWED_USERS` も自分だけにしてください。エージェントが LINE に送るファイルのリンクは、URL を知っていれば7日間だれでも開けます
- LINE の返答は push メッセージで送るので、LINE のプランの通数を使います
- 許可リストのユーザーは誰でもツール実行を承認できます
- `SLACK_OPEN_CHANNELS` に入れたチャンネルでは、許可リストのユーザーの投稿はメンションなしでも全部反応します
- `SLACK_PUBLIC_CHANNELS` に入れたチャンネルでは、許可リスト外の人の投稿にも反応します（@メンションか、セッションのあるスレッドへの返信）。本文の頭に依頼した人の名前が付きます。ツール実行の承認は許可リストの人だけです
- `SLACK_THREAD_GUESTS`（`<チャンネルID>:<ユーザーID>` のカンマ区切り）に入れた人は、そのチャンネルのセッションのあるスレッドでだけ反応します
- `start.sh` は `caffeinate` でスリープを防止します
- bridge を再起動すると、そのとき走っているセッションも止まります（同じスレッドに書けば続きから再開できます）
- 仕事のリポジトリのフック（`.claude/settings.json`）は効きません（`pre-push.sh`・`post-edit.sh` だけ `.claude/hooks/repo-hook.sh` が呼ぶ）
- `bridge/.env` には秘密情報が入るので commit しないこと（`.gitignore` 済み）。このリポジトリには会議や人の記録がたまるので、private にしてください

## ライセンス

[MIT](LICENSE)
