# graph-and-loops（定期実行）

グラフ（ゴールへ向かう流れの設計図 `graph.yml`）と、それを回す定期実行のジョブ（`schedule.json`）を、事業ごとに置く。bridge の scheduler が `graph-and-loops/<フォルダ>/schedule.json` を読んで動かす（`bridge/triggers/jobs.ts`）。今の一覧は `bun bridge/tools/jobs.ts`。

## 置き場所と名前の決まり

- 事業ごとに1フォルダ（`graph-and-loops/<事業>/`）。マーケティング・営業・開発は分けず、その事業のフォルダに入れる
- 事業に入らないものは、目的で1フォルダにする。`general` のような何でも入れる場所は作らない。最初からあるのは次の3つ
    - `secretary`：オーナーの秘書の仕事（夜のループ・Claude の利用状況）
    - `sample-site`：事業のグラフの見本（架空の通販サイトの SEO）。写して使い、要らなければ消す
    - `oneshot`：1回だけの予定（日付が過ぎたら自動で消える。名前は自由）
- ジョブは、そのフォルダの `schedule.json` の配列に足す。ジョブ名は `<フォルダ>/<何をする>`（英語の小文字とハイフン）
- そのジョブだけが使うファイルは `graph-and-loops/<ジョブ名>/`（手順は `手順.md`、採点は `採点.md`、施策の記録は `台帳.md`）。手元だけの作業データは `data/`（git に入れない）、続きから動くための進み具合は `state/`（コミットする）
- 人が呼んでも使う手順・知識は `.claude/skills/<名前>/` に置き、ジョブはそれを読むだけにする。スキルから `graph-and-loops/` の手順は読まない
- 別のリポジトリの処理は、そのリポジトリにスクリプトを置き、ここでは command で呼ぶだけにする
- 期間限定のジョブは、about に終わる条件を書き、終わったら消す。`enabled: false` のまま1か月たったものも消す（git に残る。見本と雛形は除く）

## graph.yml の書き方

1枚＝1つのゴール、1ループ＝1つの採点の数字。`graph-and-loops/<フォルダ>/graph.yml` に置く（同じフォルダでゴールが違うものは `<フォルダ>/<ジョブ>/graph.yml`）。見本は `sample-site/graph.yml`、動く例は `secretary/daily/graph.yml`。

- `goal`：増やしたいもの1つ。`loops`：ゴールまでの段階ごとのループ
- ループの中：`job`（動かすジョブ）・`doc`（細かい手順）・`state`（台帳）・`input`（材料）・`score`（採点の数字）・`steps`・`on_result`（結果ごとの次の手）
- `steps` の種類
    - `do`：エージェントが進める
    - `approve`：その人の承認まで止まる（`when` で要る場面を絞る）
    - `release`：本番に出す人（`auto` は自動）
    - `judge`：作った側とは別のエージェントが判定する（`after` で待つ期間）
    - `run`：別のジョブやループに渡す
    - `todo`：決めたが、まだ作っていないもの。エージェントは飛ばす
- `approve` はエージェントが読んで守る決まりで、プログラムは止めない。確実に止めたいものは、GitHub のレビュー必須などで守る
- ジョブが `schedule.json` と過不足なく合うか、書いた `graph-and-loops/`・`memory/` のファイルがあるかは、bridge が読み込むときに確かめる（`bun bridge/tools/jobs.ts` にも出る）

グラフにするのは、結果を見て次の手が変わるものだけ。知らせるだけ・まとめるだけの仕事は、`schedule.json` と手順だけでよい。件数が少なく採点できないものは、数字と案を出すところまでにし、人が決める。

## 設計を変えるとき

グラフとループは、意思を持って設計しないと一般論に寄る。`graph.yml`・`schedule.json`・手順・採点を変えたら、コミットメッセージに、何を変えたか（前 → 後）と、なぜそうするかを書く。根拠は、オーナーの発言・自分たちの数字・実際に起きた失敗で示し、一般論で決めた所は「一般論」と書く。

## 名前を変えたとき

`bridge/.run/schedule-state.json`（今日の済み）と `bridge/.run/job-results.json`（前回の結果）はジョブ名をキーにしているので、古い名前のキーも直す。直さないと、時間帯がまだ開いている回が、その日もう一度動くことがある

## schedule.json の書き方

1ジョブなら1つのオブジェクト、複数なら配列。主なキー（全部は `bridge/triggers/jobs.ts` の `Job` 型）：

- `name`：`<フォルダ>/<何をする>`。`about`：一行の説明
- `prompt`（新しいスレッドで Claude に頼む文）か `command`（コマンドを動かす。例 `["bun", "graph-and-loops/secretary/usage-report/run.ts"]`）
- `window`：`["09:00", "09:30"]` の間に1回。`windows` で1日に複数回。`days`（`mon`〜`sun`）・`dates`・`monthdays`・`months` で日を絞る
- `channel`：投稿先（既定は `graph-and-loops/_config.json` の `channel`）。`thread`：既存スレッドの続きで動かす
- `top`・`title`・`head`・`card`：親投稿の出し方（`top: true` は返答があるときだけ投稿する。何もない回は手順に「（返信なし）」と書かせる）。`daily`：1日1スレッドを共有
- `each`：glob で当たったものごとに分ける（`{*}` に入る。例：`../example-app/projects/*/plan.md`）。`pause`・`eachDays`
- `enabled: false`：止める。`note: false`：`_config.json` の「送信の前で止める」の注意を付けない
