# hatch-server

[![CI](https://github.com/kiyo-e/hatch-server/actions/workflows/ci.yml/badge.svg)](https://github.com/kiyo-e/hatch-server/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | 日本語

**AWS Lambda MicroVMs** 上のオンデマンド PR プレビュー環境を、**小さなサーバー 1 プロセス**と **SQLite ファイル 1 つ**で動かすプロキシ兼ライフサイクル管理基盤です。

MicroVM イメージの ARN を登録するだけで、プレビュー URL（`https://pr-123.preview.example.com`）が使えるようになります。コールドスタート時の起動、8 時間の寿命に合わせた作り直し、JWE プロキシ認証、HTTP / WebSocket の中継、不要になった環境の片付けまでを `hatch` が引き受けます。中身は [Hono](https://hono.dev/) で書いた普通の Node.js プログラムで、コンテナ 1 つで動きます。EC2 や Lightsail など、ローカルディスクがあって AWS の API に届くマシンならどこでも動かせます。

同じ仕組みを Cloudflare Workers と Durable Objects で動かす [hatch](https://github.com/kiyo-e/hatch) の、セルフホスト版です。CI から呼ぶ登録・破棄・一覧の API は同じ形なので、ワークフローの例はどちらでもそのまま使えます。

## アーキテクチャ

```mermaid
flowchart LR
  CI["CI (GitHub Actions)"] -->|"POST /register\nDELETE /destroy"| Edge
  Browser["レビュアーのブラウザ"] -->|"https://pr-123.preview.example.com"| Edge
  Admin["運用者のブラウザ"] -->|"https://api.preview.example.com/admin"| Edge

  Edge["TLS + Cloudflare Access\n（Cloudflare Tunnel など）"] -->|"HTTP"| Hatch

  subgraph Host["コンテナ 1 つ"]
    Hatch["hatch\n(Node.js)"] --- DB[("SQLite\nhatch.db")]
  end

  Hatch -->|"RunMicrovm / AuthToken\nTerminate / DeleteImage"| AWS["AWS Lambda MicroVMs"]
  Hatch -->|"HTTP / WebSocket\n+ X-aws-proxy-auth"| AWS
```

`hatch` 自体は平文の HTTP だけを話します。TLS、ワイルドカードのホスト名、利用者の認証は前段に任せます。参考構成では Cloudflare Tunnel と Cloudflare Access（Zero Trust）を使うので、外から届くポートを開ける必要がありません。

## 主な機能

- **1 プロセス・1 ファイル**: キューも外部データベースも、特定プラットフォーム専用の実行環境も要りません。状態はすべて SQLite データベース 1 つに入り、環境への変更は 1 回のトランザクションで行います。再起動しても、前のプロセスが止まったところから続きます。ディスクを持たない実行環境で動かすときは、状態を PostgreSQL に置くこともできます（[状態を PostgreSQL に置く](#状態を-postgresql-に置く)）。
- **アクセスで起動、起動は 1 回だけ**: `pr-123.preview.example.com` への最初のアクセスで MicroVM を起動します。同時に来たリクエストは同じ起動を待ち、AWS が `RUNNING` を返すまでは中継しません。起動中に再登録や破棄があった場合は、できあがった MicroVM を使わずに終了します。
- **8 時間ごとの自動ローテーション**: Lambda MicroVMs の最大稼働時間（8 時間 = 28,800 秒）に対して、実効 TTL を **7 時間 45 分**とし、古い MicroVM を終了して新しいものに入れ替えます。
- **自動復旧するプロキシ**: MicroVM が予期せず終了した場合（endpoint が `404` / `410` / `502` を返すか接続を受け付けなくなり、AWS が `TERMINATED` / `NOT_FOUND` を返す）や JWE トークンが失効した場合（`403`）は、状態を確認し、トークンの再発行か MicroVM の再作成を行ってからリクエストを再送します。
- **HTTP と WebSocket に対応**: `X-aws-proxy-auth` / `X-aws-proxy-port` / `X-Forwarded-Host` / `X-Forwarded-Proto` を付けて中継します。HTTP は Hono のプロキシヘルパーでリバースプロキシし、双方向ともストリームで流します。`Upgrade: websocket`（ActionCable など）はそのまま通します。
- **コールドスタート用のローディング画面**: `COLD_START_LOADING_PAGE=true` のとき、起動中に届いたブラウザのページ遷移（`Accept: text/html`）には、3 秒ごとに自動で再読み込みする軽量な `503` ページを返し、その裏で MicroVM を起動します。
- **自動の片付け**: 最後の登録から `ZOMBIE_TTL_DAYS`（既定 14 日）が過ぎた環境は、PR クローズの通知を取りこぼしていても自動で破棄します。終了や削除に失敗したリソースは記録しておき、再起動をまたいでも 10 分ごとに再試行します。
- **Cloudflare Access の検証を内蔵**: プレビュー、WebSocket、管理画面のすべてのリクエストで Access の JWT を `hatch` 自身が検証します。Cloudflare を経由しないリクエストも拒否できます。
- **管理画面**: `https://<API_HOSTNAME>/admin` で環境の一覧・PR メタデータ・MicroVM の状態・CloudWatch ログ・削除待ちの確認や、MicroVM の再起動、実行時 Config Vars の変更、手動破棄ができます。
- **実行時 Config Vars と破棄 Webhook**: MicroVM イメージを作り直さずに `runHookPayload` で環境ごとの設定値を注入でき、管理画面や放置破棄で環境を消したときは署名付き `env.destroyed` Webhook を送れます。
- **アクセスキーではなくロールで**: AWS の認証情報は標準の認証チェーンから取得します。インスタンスロールやタスクロールを使えば、長期のアクセスキーを保存せずに済みます。

## クイックスタート（ローカル）

`hatch` は TypeScript のソースを Node.js でそのまま実行します（バージョンは [`.nvmrc`](.nvmrc) を参照）。ビルドは不要です。

```bash
npm ci
cp .env.example .env
npm run dev
```

- **管理画面**: `http://api.localhost:8787/admin`（`localhost` では、Access を設定するまで検証を省略します）
- **管理 API**: `http://api.localhost:8787/api/envs` と `/api/envs/:envId/*`
- **プレビュー URL**: `http://<envId>.localhost:8787`

イメージ登録・一覧・管理画面は AWS の認証情報がなくても動きます。MicroVM の起動には、手元の AWS CLI と同じ認証情報（`aws sso login`、`AWS_PROFILE`、環境変数など）を使います。

型チェックとテストは次のとおりです。

```bash
npm run typecheck
npm test
```

状態ストアのテストは SQLite に対して動きます。テスト用にスキーマを作ってよい PostgreSQL があれば、`TEST_DATABASE_URL` を設定すると同じテストを PostgreSQL にも実行します（テストごとに専用のスキーマを作り、終わったら消します）。

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
```

### AWS Emulator を使ったテスト

`npm test` は MicroVM のバックエンドを偽物に差し替えて動かします。これとは別に、AWS アカウントなしで本物の AWS クライアント・認証チェーン・中継経路を通すテストがあります。相手は [AWS Emulator](https://github.com/aws/aws-emulator) で、Lambda MicroVMs の API を実装し、小さなゲストプログラムを MicroVM として動かし、endpoint で `X-aws-proxy-auth` を検証します。

```bash
test/emulator/run-in-docker.sh                          # macOS / Linux（Docker が必要）
test/emulator/with-emulator.sh npm run test:emulator    # aws-emulator を入れた Linux
```

確認するのは、初回アクセスでの起動、ゲストへの中継、MicroVM が受け付けなくなったトークンの再発行、サスペンドした MicroVM の復帰（トークンが失効している場合を含む）、コールドスタート画面、`hatch` の知らないところで終了した MicroVM の作り直し、再登録、`AWS_SHELL_INGRESS` を有効にしたときのシェル接続の許可、そして AWS が最初はイメージ削除を拒否する場合を含む破棄です。WebSocket は対象外です（エミュレーターのゲストが対応していません）。`TEST_DATABASE_URL` を設定すると、`hatch` の状態を PostgreSQL に置いた構成で同じテストを実行します。CI のワークフローでは、SQLite と PostgreSQL の両方で実行します。

起動中の `hatch` を自分でエミュレーターに向けるときは、`AWS_ENDPOINT_URL`（設定リファレンスを参照）に加えて、エミュレーターの認証情報ファイルと `NODE_EXTRA_CA_CERTS` を設定します。[`test/emulator/with-emulator.sh`](test/emulator/with-emulator.sh) がその手順です。

## デプロイ手順

`hatch` を動かす場所に必要なものは 3 つです。

- **インスタンスは 1 つだけ**: 起動の重複防止はプロセス内で行うため、同じデータベースに対して複数のレプリカを動かさないでください。入れ替えるときも、古いインスタンスを止めてから新しいインスタンスを起動します。
- **永続するローカルディスク**: SQLite ファイル（`DATABASE_PATH`。コンテナイメージでは `/data/hatch.db`）を置きます。EFS や NFS などのネットワークファイルシステムでは SQLite のロックが正しく働かないため、マシン自身のディスク（EBS など）上のボリュームを使ってください。状態を PostgreSQL に置く場合、ディスクは要りません。
- **TLS を終端する前段のプロキシ**: `API_HOSTNAME` と `*.PREVIEW_BASE_DOMAIN` を HTTP で `hatch` に転送します。

コンテナイメージ（`linux/amd64` と `linux/arm64`）は、[`publish.yml`](.github/workflows/publish.yml) が `ghcr.io/kiyo-e/hatch-server` に公開します。`main` への push ごとに `sha-<コミット>`、`v1.2.3` 形式のタグではそのバージョンが付きます。デプロイでは `main` や `latest` ではなく、これらのどちらかを指定してください。

以下は、AWS のインスタンスと Cloudflare Tunnel を使う場合の手順です（[`examples/deploy/`](examples/deploy/)）。

### 1. AWS IAM ポリシーの設定

[`examples/aws/hatch-role-policy.json`](examples/aws/hatch-role-policy.json) を付けた IAM ロールを作り、`hatch` を動かすインスタンスに割り当てます。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "lambda:RunMicrovm",
        "lambda:GetMicrovm",
        "lambda:TerminateMicrovm",
        "lambda:CreateMicrovmAuthToken",
        "lambda:DeleteMicrovmImage"
      ],
      "Resource": "*"
    }
  ]
}
```

管理画面で CloudWatch ログを見るために `ADMIN_LOGS_ENABLED=true` を有効にする場合は、`arn:aws:logs:<region>:<account>:log-group:/aws/lambda-microvms/*`（または設定した `AWS_LOG_GROUP_PREFIX`）に対する `logs:FilterLogEvents` も付与してください。

ロールを使えないマシンでは、同じポリシーを付けた IAM ユーザーの `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` を設定してください。

### 2. Cloudflare Tunnel と Access の設定

1. Cloudflare Zero Trust でトンネルを作り、`api.preview.example.com` と `*.preview.example.com` の 2 つの公開ホスト名を `http://hatch:8787` に向けます。`*.preview.example.com` には、`<tunnel-id>.cfargotunnel.com` を指すプロキシ有効のワイルドカード `CNAME` レコードを追加します。
2. `api.preview.example.com/admin` を対象にした Access アプリケーションを作り、AUD タグを控えます（`CF_ACCESS_ADMIN_AUD`）。
3. プレビューも保護する場合は、`*.preview.example.com` を対象にした Access アプリケーションを作り、AUD タグを控えます（`CF_ACCESS_AUD`）。

> [!NOTE]
> CI が `X-CI-Secret` でアクセスできるよう、`<API_HOSTNAME>` の `/api/*` は Access ポリシーの対象に含めないでください。

### 3. 起動

```bash
cd examples/deploy
cp .env.example .env   # トンネルのトークン、ホスト名、CI シークレット、Access の設定
docker compose up -d
```

[`compose.yml`](examples/deploy/compose.yml) は `hatch` と `cloudflared` を並べて動かします。`hatch` のポートはホストに公開しないので、入口はトンネルだけになります。新しいバージョンに入れ替えるときは、ビルドし直してもう一度 `docker compose up -d` を実行します。状態は `hatch-data` ボリュームに残り、稼働中の MicroVM は新しいプロセスがそのまま引き継ぎます。

### 状態と復旧

`hatch` が持つ情報はすべて SQLite ファイルに入っているので、バックアップはボリューム（またはファイル）のコピーだけで足ります。ファイルを失っても、手作業での修復は要りません。プレビューは CI が次に登録したときに戻り、動いていた MicroVM はアイドルで停止して 8 時間以内に期限切れになり、残ったイメージは後述の日次 sweep ワークフローが片付けます。

### 状態を PostgreSQL に置く

既定では状態を SQLite ファイルに置きます。`DATABASE_URL` を設定すると、代わりに PostgreSQL に置きます。Fargate のようにディスクを持たない実行環境で動かす場合や、プレビュー用の PostgreSQL がすでにある場合に向いています。

```bash
DATABASE_URL=postgres://hatch:password@db.internal:5432/hatch
```

- テーブル（`hatch_envs`、`hatch_cleanups`、`hatch_schema_version`）は、最初の起動時に `hatch` が作ります。接続するユーザーには、テーブルを作る権限が必要です。名前に `hatch_` を付けてあるので、アプリと同じデータベースにも置けます。
- **インスタンスが 1 つだけ、という制約は変わりません。** 起動の重複防止はプロセス内で行っていて、データベースでは行いません。ローリングデプロイのように新旧のインスタンスが同時に動く入れ替え方は避けてください。
- `hatch` は、プレビューへのリクエストのたびにデータベースを 1 回読みます。`hatch` と同じネットワーク（VPC）にあるデータベースを使ってください。データベースに届かない間、プレビューは `502` を返し、届くようになれば元に戻ります。
- TLS の指定（`sslmode` など）は、Node.js の [`pg`](https://node-postgres.com/features/ssl) の接続文字列の扱いに従います。
- SQLite のファイルから移す機能はありません。切り替えたあとは、CI が次にイメージを登録した時点でプレビューが戻ります（ファイルを失った場合と同じ扱いです）。
- バックアップは、データベース側の仕組みをそのまま使えます。

## 設定リファレンス

設定はすべて環境変数です（ローカルでは `.env`、本番ではコンテナの環境変数）。

| 変数名 | 必須 | 既定値 | 説明 |
| :--- | :--- | :--- | :--- |
| `API_HOSTNAME` | Yes | — | `/api/*` と `/admin` を提供するホスト名 |
| `PREVIEW_BASE_DOMAIN` | Yes | — | プレビューのベースドメイン（`<envId>.<PREVIEW_BASE_DOMAIN>`） |
| `CI_WEBHOOK_SECRET` | Yes | — | `X-CI-Secret` ヘッダーと照合する共有シークレット |
| `AWS_REGION` | Yes | — | Lambda MicroVMs を動かす AWS リージョン |
| `APP_TARGET_PORT` | No | `8080` | MicroVM 内でアプリが待ち受けるポート |
| `PORT` / `HOST` | No | `8787` / `0.0.0.0` | `hatch` が待ち受けるアドレス |
| `DATABASE_PATH` | No | `./data/hatch.db` | SQLite データベースのファイル |
| `DATABASE_URL` | No | — | PostgreSQL の接続 URL（`postgres://…`）。設定すると、状態を SQLite ファイルではなく PostgreSQL に置く（[状態を PostgreSQL に置く](#状態を-postgresql-に置く)を参照） |
| `COLD_START_LOADING_PAGE` | No | `true` | 起動中のブラウザに自動再読み込みの HTML（`503`）を返す |
| `ZOMBIE_TTL_DAYS` | No | `14` | 最後の登録から環境を自動破棄するまでの日数 |
| `SWEEP_INTERVAL_SECONDS` | No | `60` | 期限切れの環境と、再試行時刻が来た片付けを処理する間隔 |
| `AWS_ENDPOINT_URL` | No | — | AWS の API 呼び出しを AWS ではなくこの URL に送る（ローカルの AWS Emulator など。`AWS_ENDPOINT_URL_LAMBDA` / `AWS_ENDPOINT_URL_LOGS` があればそちらを優先）。本番では設定しないこと |
| `AWS_MICROVM_EXECUTION_ROLE_ARN` | No | — | `RunMicrovm` に渡す IAM 実行ロールの ARN |
| `AWS_EGRESS_NETWORK_CONNECTORS` | No | — | Egress Network Connector の ARN（カンマ区切り） |
| `AWS_SHELL_INGRESS` | No | `false` | `true` にすると、MicroVM をシェル接続つきで起動する（[MicroVM のシェルに入る](#microvm-のシェルに入る)を参照） |
| `ADMIN_LOGS_ENABLED` | No | `false` | `true` にすると、CloudWatch `FilterLogEvents` で `/admin/envs/:envId/logs` を有効にする |
| `AWS_LOG_GROUP_PREFIX` | No | `/aws/lambda-microvms` | 管理画面のリンクやログ取得で使う CloudWatch ロググループのプレフィックス |
| `DESTROY_WEBHOOK_URL` | No | — | 管理画面・放置破棄（または `DELETE /destroy?notify=true`）時に通知する HTTP(S) Webhook URL |
| `DESTROY_WEBHOOK_SECRET` | No | `CI_WEBHOOK_SECRET` | Webhook の `X-Hatch-Signature-256` HMAC-SHA256 署名に使う共有シークレット |
| `CF_ACCESS_TEAM_DOMAIN` | Access 利用時 | — | Cloudflare Access のチームドメイン（例: `your-team.cloudflareaccess.com`） |
| `CF_ACCESS_ADMIN_AUD` | `/admin` 利用時 | — | `<API_HOSTNAME>/admin` を保護する Access アプリケーションの AUD（未設定なら `503` で閉じる） |
| `CF_ACCESS_AUD` | No | — | プレビューのサブドメインを保護する Access アプリケーションの AUD（`CF_ACCESS_TEAM_DOMAIN` が必要。未設定ならプレビューは誰でも開ける） |

AWS の認証情報は、AWS 標準の認証チェーン（インスタンスロールやタスクロール、`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`、共有設定ファイルや SSO）から取得します。

## MicroVM のシェルに入る

動いているプレビューの中でコマンドを実行したいとき（`bin/rails console` など）に使う、デバッグ用の機能です。AWS Lambda MicroVMs の shell access を使います。

1. `hatch` に `AWS_SHELL_INGRESS=true` を設定して、起動し直します。
2. 対象の MicroVM を起動し直します（`POST /api/envs/<envId>/restart` または管理画面の「Restart MicroVM」ボタン）。シェル接続は MicroVM の起動時にしか付けられないため、設定の前から動いている MicroVM には入れません。
3. `GET /api/envs/<envId>/status` の `microvmId` を調べ、Lambda のコンソールでその MicroVM を選んで「Connect」を押します。CLI から入る場合は、`aws lambda-microvms create-microvm-shell-auth-token --microvm-identifier <microvmId> --expiration-in-minutes 30` でトークンを発行します。
4. シェルの中で、アプリのコンテナに入ります（[`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) でビルドしたイメージでは、対話シェルへの実行時 Config Vars の自動読み込みと `hatch-exec` が組み込まれます）。

   ```bash
   ctr task ls
   ctr task exec -t --exec-id shell <タスクの ID> /bin/sh
   # または Config Vars と WORKDIR を反映して直接コマンドを実行:
   ctr task exec -t --exec-id console <タスクの ID> hatch-exec bin/rails console
   ```

注意点は次のとおりです。

- 接続する人の IAM に `lambda:CreateMicrovmShellAuthToken` が必要です。`hatch` はトークンを発行しないので、`hatch` のロールにこの権限は要りません。
- この設定は、すべての環境の `RunMicrovm` を変えます。有効にしたあとでプレビューが起動しなくなり、`hatch` のログに `RunMicrovm failed (403)` が出る場合は、`hatch` のロールに `lambda:PassNetworkConnector` を足してください。AWS 管理の connector を指定するのにこの権限が要るかは、AWS のドキュメントに書かれておらず、実際の AWS でも確かめていません。
- 有効にすると、`hatch` は `RunMicrovm` に `HTTP_INGRESS` と `SHELL_INGRESS` の 2 つの Network Connector を指定します。connector を 1 つでも指定すると、既定（`HTTP_INGRESS` だけ）が置き換わるためです。
- MicroVM は、endpoint へのリクエストが 5 分間なければサスペンドします。シェルを開いているだけで動き続けるかは、AWS のドキュメントに書かれていません。途中で切れる場合は、プレビューをブラウザで開いたままにしてください。
- AWS は、本番の MicroVM に `SHELL_INGRESS` を付けないよう案内しています。プレビュー以外の用途で `hatch` を使っている場合は、有効にしないでください。
- connector の指定とトークンの発行までは、AWS Emulator を使ったテストで確かめています。実際の AWS でシェルに入るところは、まだ確かめていません。

## 管理 API

`/api/envs` 以下はすべて `X-CI-Secret` ヘッダーが必須です。`:envId` は有効な DNS ラベル（英小文字・数字・ハイフン、63 文字以内）のみ受け付けます。

### 環境の一覧

```bash
curl "https://api.preview.example.com/api/envs" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

登録中の環境を、hatch が記録している状態（AWS には問い合わせません）とあわせて、更新が新しい順に返します。破棄済み・破棄中の環境は含みません。

```json
{
  "envs": [
    {
      "envId": "pr-123",
      "state": "running",
      "url": "https://pr-123.preview.example.com/",
      "imageIdentifier": "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-123",
      "imageVersion": "3",
      "microvmId": "...",
      "metadata": {
        "title": "Add preview UI",
        "branch": "feat/ui",
        "commitSha": "0123456789abcdef",
        "sourceUrl": "https://github.com/org/repo/pull/123",
        "author": "alice"
      },
      "configKeys": ["FEATURE_FLAG"],
      "registeredAt": "2026-11-20T01:23:45.000Z",
      "updatedAt": "2026-11-24T05:00:00.000Z",
      "createdAt": "2026-11-24T05:01:10.000Z",
      "expiresAt": "2026-11-24T12:46:10.000Z",
      "zombieAt": "2026-12-08T05:00:00.000Z"
    }
  ]
}
```

`state` は `running`（MicroVM の記録があり、稼働期限内。AWS 側で先に終了していた場合は、次のアクセスで作り直します）、`booting`、`idle`（登録済みで MicroVM 未起動）のいずれかです。設定されている場合は `metadata` と `configKeys`（キー名のみ、値は返しません）も含まれます。`zombieAt` は、再登録されなければ環境を自動で破棄する時刻です。AWS リソースや Webhook の再試行待ちのときは `cleanupPending` が付きます。

### イメージの登録

```bash
curl -X POST "https://api.preview.example.com/api/envs/pr-123/register" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{
    "imageIdentifier": "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-123",
    "metadata": { "title": "Add preview UI", "branch": "feat/ui", "commitSha": "01234567", "sourceUrl": "https://github.com/org/repo/pull/123", "author": "alice" }
  }'
```

互換エイリアスとして `imageId`、任意項目として `imageVersion`、`metadata`（`title`, `branch`, `commitSha`, `sourceUrl`, `author`）、`config`（var の初期値）、`secrets`（secret の初期値）も指定できます。同じ環境に何度登録しても構いません。古い MicroVM を終了し、`config` を省略した場合は既存の実行時 Config Vars を維持したまま、次のアクセスで新しいイメージを起動します。

### 状態の確認

```bash
curl "https://api.preview.example.com/api/envs/pr-123/status" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

設定されている場合は `metadata` と `configKeys` も返します。

### MicroVM の再起動

```bash
curl -X POST "https://api.preview.example.com/api/envs/pr-123/restart" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

登録されているイメージや Config Vars を変えずに稼働中の MicroVM だけを終了し、次のアクセスで新しい MicroVM を起動させます。未登録の環境では `404` を返します。

### 実行時 Config Vars

```bash
curl "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"

curl -X PATCH "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{"vars":{"FEATURE_FLAG":"true","OLD_VAR":null}}'
```

Config Vars には 2 種類あります。**var** は読める値で、`GET` は値つきで返し、管理画面にも表示されます。**secret** は書き込み専用で、`GET` と管理画面にはキー名だけが出ます。値の置き換えと削除はできますが、読み出すことはできません。アプリにはどちらも同じく環境変数として渡ります。

```bash
# {"envId":"pr-123","vars":{"FEATURE_FLAG":"true"},"secrets":["API_TOKEN"]}
curl "https://api.preview.example.com/api/envs/pr-123/config" -H "X-CI-Secret: $CI_WEBHOOK_SECRET"

curl -X PATCH "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{"secrets":{"API_TOKEN":"..."}}'
```

`secrets` で設定したキーは secret に、`vars` で設定したキーは var になります（それまでの種類は問いません）。どちらでも `null` で削除できます。同じキーを両方に指定することはできません。`PATCH` の応答は `GET` と同じ形です。`register` では `config` が var、`secrets` が secret の初期値です。どちらかを指定すると全体を置き換え、どちらも省略すると現状を維持します。管理画面では、「Sensitive」のチェックを外さないかぎり secret として保存します。2 種類に分かれる前の版で保存された Config Vars は、すべて secret として扱います。

`PATCH` は `vars` をマージし（`null` で削除）、generation を更新して稼働中の MicroVM を終了します。`hatch` はすべての `RunMicrovm` 呼び出しで `{"env":{"HATCH_ENV_ID":"pr-123","HATCH_PREVIEW_URL":"https://pr-123.preview.example.com/",...}}` を `runHookPayload` として渡すため（最大 50 個、4,096 バイトまで）、イメージを作り直さずに Config Vars を実行時設定の唯一の出どころとして扱えます（`/run` フックを持たないイメージとの後方互換のため、ユーザー定義の Config Vars が空のときに限り、AWS がフック未有効の `400` を返した場合のみ payload なしでフォールバックします）。

既定では [`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) がアプリの `Dockerfile` を変更することなくコンテナイメージを自動でラップし、[`actions/deploy/hatch-run-hook/`](actions/deploy/hatch-run-hook/) からビルドした静的リンク単一バイナリ（Go 製。ベースイメージに Node.js・Ruby・libc すら不要）を組み込んでポート `9000` の `/ready`・`/run` フックを有効化します。`/run` の呼び出しごとにラッパーは次の処理を行います。

1. `runHookPayload` の `env` を環境変数にマージする（`HATCH_ENV_FILE` などラッパー制御用の予約キーはイメージ側の値のみ有効で、実行時 Config Vars からは上書き不可）
2. `/tmp/hatch-runtime-env.sh`（`0600`）を書き出し、`AWS_SHELL_INGRESS` で入った対話シェルや `hatch-exec`（`bin/rails console` など）にも同じ Config Vars を反映する
3. マージ済みの環境変数でアプリを起動し、待ち受けの開始を待たずにフックへ応答する（`/run` フックの上限は 60 秒で、スナップショットから復元したアプリはディスクが冷えた状態から起動するため）。MicroVM の起動から 3 分間、`hatch` は MicroVM からの `502` を「起動中」として扱う。ブラウザにはコールドスタート画面を返し、それ以外の再送できるリクエストはアプリが応答するまで保持する。アプリが終了するとラッパーも終了し、MicroVM は `TERMINATED` になる。起動中に終了した場合、`hatch` はプレビューを利用不可として返し、30 秒待ってから起動し直す

### 環境の破棄

```bash
curl -X DELETE "https://api.preview.example.com/api/envs/pr-123/destroy" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

稼働中の MicroVM を終了し、イメージと環境の登録を削除します。AWS 側の削除や Webhook 送信に失敗した場合は、残った対象を `cleanupPending` に入れて `502` を返し、10 分ごとに自動で再試行します。登録のない環境を破棄しても成功として扱います。

`DESTROY_WEBHOOK_URL` が設定されている場合、管理画面からの破棄（`reason: "admin"`）、放置 TTL による自動破棄（`reason: "zombie"`）、または `?notify=true` を付けた `DELETE /destroy`（`reason: "api"`）で署名付き `POST`（`X-Hatch-Event: env.destroyed`、`X-Hatch-Timestamp`、`X-Hatch-Signature-256: sha256=<hmac-sha256("${timestamp}.${body}", secret)>`）を送ります。クエリなしの `DELETE /destroy` では送信しません。

## CI 連携の例（GitHub Actions）

[`examples/github-actions/`](examples/github-actions/) に、プレビューしたいアプリ側のリポジトリに置くワークフローの例があります。DB は、アプリとは別の外部 DB（PostgreSQL）に PR ごとのデータベースを作る前提です。

| ワークフロー | タイミング | やること |
| :--- | :--- | :--- |
| [`preview-deploy.yml`](examples/github-actions/preview-deploy.yml) | PR の作成・更新・ラベル付与 | GitHub Deployment の作成 → アプリのイメージを ECR に push → PR 用 DB の作成・マイグレーション → MicroVM イメージの作成 / 更新 → `hatch` へイメージ・PR メタデータ（初回は `DATABASE_URL` の Config Var も）を登録 → 古いバージョンの削除 → PR にコメントと Deployment 状態の更新 |
| [`preview-cleanup.yml`](examples/github-actions/preview-cleanup.yml) | PR のクローズ・ラベル解除・手動実行 | `hatch` で破棄 → PR 用 DB の削除 → ECR のタグと S3 の成果物の削除 → GitHub Deployments を `inactive` に更新 |
| [`preview-sweep.yml`](examples/github-actions/preview-sweep.yml) | 毎日 / 手動 | 閉じた PR の DB と MicroVM イメージの取り残しを片付ける |

### deploy アクション

[`actions/deploy`](actions/deploy/action.yml) は、デプロイのうちどのアプリでも同じ部分をまとめたものです。コンテナイメージから MicroVM イメージをビルドし、`hatch` に登録し、Config Vars を書き込み、古いイメージのバージョンを消します。コンテナイメージのビルドと DB の準備はアプリごとに違うので、ワークフロー側に残します。

```yaml
- uses: kiyo-e/hatch-server/actions/deploy@<コミット SHA>
  with:
    env-id: pr-${{ github.event.pull_request.number }}
    container-image: ${{ steps.image.outputs.pinned }} # <registry>/<repository>@sha256:...
    artifact-bucket: ${{ vars.PREVIEW_ARTIFACT_BUCKET }}
    build-role-arn: ${{ vars.PREVIEW_BUILD_ROLE_ARN }}
    api-base-url: ${{ vars.HATCH_API_BASE_URL }}
    ci-secret: ${{ secrets.CI_WEBHOOK_SECRET }}
    seed-secrets: ${{ env.PREVIEW_SEED_SECRETS }} # JSON オブジェクト。例: {"DATABASE_URL":"..."}
```

AWS の認証（`aws-actions/configure-aws-credentials` など）を済ませてから呼びます。アクションには CI のシークレットと Config Vars が渡るので、ブランチではなくコミット SHA で固定してください。

| 入力 | 必須 | 内容 |
| :--- | :--- | :--- |
| `env-id` | ○ | `hatch` 上の環境 ID。プレビュー URL のサブドメインになる（例 `pr-123`） |
| `container-image` | ○ | 同じアカウントの ECR にあるアプリのイメージ。digest で指定する |
| `artifact-bucket` | ○ | ビルド用の成果物を置く S3 バケット |
| `build-role-arn` | ○ | MicroVM イメージのビルダーが使う IAM ロール |
| `api-base-url` | ○ | `hatch` の管理 API のベース URL |
| `ci-secret` | ○ | `hatch` の `CI_WEBHOOK_SECRET` |
| `image-name` | | MicroVM イメージの名前（既定 `preview-<env-id>`） |
| `local-image` | | 同じイメージがローカルの Docker にあれば、そのタグか ID |
| `aws-region` | | 既定は環境変数 `AWS_REGION` |
| `egress-connector` | | VPC 内のリソースに届くための egress Network Connector の ARN |
| `minimum-memory-mib` | | MicroVM の最小メモリ（MiB） |
| `environment` | | イメージに入れる環境変数の JSON オブジェクト。イメージの設定を読める人には見えるので、秘密情報は入れない |
| `vars` / `secrets` | | var / secret の Config Vars の JSON オブジェクト。デプロイのたびに書き込む |
| `seed-vars` / `seed-secrets` | | var / secret の Config Vars の JSON オブジェクト。環境にまだないキーだけを書き込むので、管理画面で変えた値は次のデプロイでも残る |
| `metadata` | | 管理画面に表示する JSON オブジェクト（`title`・`branch`・`commitSha`・`sourceUrl`・`author`） |
| `wrap-run-hook` | | `false` にすると、`/run` フックのラッパーを付けずにイメージをそのまま起動する（既定 `true`） |
| `run-hook-timeout-seconds` | | `/run` フックのタイムアウト（既定 `60`） |
| `keep-versions` | | 残す成功バージョンの数。`0` で削除をしない（既定 `2`） |

出力は `image-arn`、`image-version`、`env-existed`（`hatch` に環境がすでにあったら `true`）です。

### イメージの持ち方

- **コンテナイメージ（ECR）**: `pr-<番号>-<ブランチ名>` をタグにして push し（タグに使えない文字は `-` に置き換えます）、同じブランチは同じタグを上書きします。タグの外れた古いイメージは、ECR のライフサイクル（[`examples/aws/ecr-lifecycle-policy.json`](examples/aws/ecr-lifecycle-policy.json)）で消えます。プレビュー専用のリポジトリを使ってください。
- **MicroVM イメージ**: PR ごとに 1 つの名前（`preview-pr-<番号>`）で作り、push のたびに `update-microvm-image` で新しいバージョンを足します。イメージの数は PR の数で済み（1 リージョン 100 個まで）、バージョンは新しい 2 つだけを残して消します（1 イメージ 50 個まで）。直前のバージョンは、`hatch` が終了させたばかりの MicroVM がまだ使っていることがあるため残します。`PREVIEW_REQUIRED_LABEL`（例: `preview`）を設定すると、そのラベルが付いた PR だけプレビューを作成できるため 100 個の上限を回避しやすく、ラベルを外すと `preview-cleanup.yml` が自動で片付けます。`preview-cleanup.yml` は `workflow_dispatch`（`pr_number` 指定）による手動実行にも対応しています。
- `hatch` には同じ ARN を登録し直します。`hatch` は古い MicroVM を終了し、次のアクセスで最新のバージョンから起動します。
- MicroVM は `arm64` なので、アプリのイメージは `arm64` でビルドします（例では arm64 のランナーを使います）。ベースのコンテナイメージは、公開イメージか同じアカウントの ECR から取得できるものに限られます。
- [`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) は、アプリのイメージを digest で指定した `FROM` にメタデータと `/run` フックラッパー（既定 `WRAP_RUN_HOOK=true`。元イメージの `ENTRYPOINT`・`CMD`・`WORKDIR`・`USER` を維持）を `COPY` した Dockerfile を自動生成し、`/ready`・`/run` フックを有効化してビルドします。ビルドロールには、ECR から pull する権限が必要です。

### DB のセットアップ

既定では、CI 上で `GET /api/envs/:envId/config` から読める Config Vars（var）を取得したうえで（secret の値は返らないので、このコマンドには渡りません）、ビルドしたアプリのイメージで `PREVIEW_DB_SETUP_COMMAND`（既定 `bin/rails db:prepare`）を実行します。初回作成と以降のマイグレーションでコマンドを分けたい場合は、`PREVIEW_DB_POSTDEPLOY_COMMAND`（DB が未作成のときに実行）および `PREVIEW_DB_RELEASE_COMMAND`（作成済みのときに CI 上で実行、既定 `bin/rails db:migrate`）を設定してください。GitHub のランナーから DB に届く必要があります。届かない場合は、VPC 内のセルフホストランナーや ECS の one-off タスクで実行してください。

MicroVM から VPC 内の DB に接続するには、egress の Network Connector を作り、`PREVIEW_EGRESS_CONNECTOR`（イメージのビルド時）と `hatch` の `AWS_EGRESS_NETWORK_CONNECTORS`（実行時）に設定します。

### 片付け

PR のクローズや必須ラベルの解除時に片付けます。ただし、このジョブの失敗、`hatch` の自動破棄（放置 `ZOMBIE_TTL_DAYS` 日）、管理画面からの破棄では DB が残るため、`preview-sweep.yml` が毎日、開いていない PR の DB と MicroVM イメージを消します。AWS の `terminate` フックは、7 時間 45 分ごとの入れ替えや再登録でも呼ばれるため、片付けには使いません。

### 設定

1. 3 つのワークフローをアプリ側リポジトリの `.github/workflows/` にコピーします。`preview-deploy.yml` はこのリポジトリの [deploy アクション](#deploy-アクション)を呼ぶので、コピーするスクリプトはありません。アクションはコミット SHA で固定してください。
2. AWS に次のものを用意します（ポリシーの例は [`examples/aws/`](examples/aws/)）。
   - プレビュー専用の ECR リポジトリ（ライフサイクルは `ecr-lifecycle-policy.json`）
   - コード成果物用の S3 バケット（ライフサイクルは `s3-lifecycle-configuration.json`。成果物はイメージのビルドが終われば不要なので、PR を閉じたときに消し損ねても 7 日で消えます）
   - イメージのビルドロール（`build-role-policy.json`、信頼ポリシーは `build-role-trust-policy.json`）
   - GitHub の OIDC プロバイダー（`token.actions.githubusercontent.com`、対象者 `sts.amazonaws.com`）と、それを信頼する CI 用ロール（`ci-role-policy.json`、信頼ポリシーは `ci-role-trust-policy.json`。`sub` はアプリのリポジトリに合わせます。`pull_request` は PR のワークフロー、`ref:refs/heads/main` は既定のブランチで動く sweep 用です）
3. リポジトリの変数（`vars`）とシークレットを登録します。

| 名前 | 種類 | 例 |
| :--- | :--- | :--- |
| `AWS_REGION` | vars | `ap-northeast-1` |
| `PREVIEW_CI_ROLE_ARN` | vars | `arn:aws:iam::123456789012:role/app-preview-ci` |
| `PREVIEW_ECR_REPOSITORY` | vars | `app-preview` |
| `PREVIEW_ARTIFACT_BUCKET` | vars | `app-preview-artifacts` |
| `PREVIEW_BUILD_ROLE_ARN` | vars | `arn:aws:iam::123456789012:role/app-preview-microvm-build` |
| `HATCH_API_BASE_URL` | vars | `https://api.preview.example.com` |
| `PREVIEW_BASE_DOMAIN` | vars | `preview.example.com` |
| `PREVIEW_REQUIRED_LABEL` | vars（任意） | `preview`（ラベルによるオプトイン有効化） |
| `PREVIEW_DB_SETUP_COMMAND` | vars（任意） | `bin/rails db:prepare` |
| `PREVIEW_DB_POSTDEPLOY_COMMAND` | vars（任意） | `bin/rails db:prepare db:seed` |
| `PREVIEW_DB_RELEASE_COMMAND` | vars（任意） | `bin/rails db:migrate` |
| `PREVIEW_EGRESS_CONNECTOR` | vars（任意） | egress の Network Connector の ARN |
| `CI_WEBHOOK_SECRET` | secrets | `hatch` の `CI_WEBHOOK_SECRET` と同じ値 |
| `PREVIEW_DATABASE_URL_BASE` | secrets | `postgres://user:pass@db.example.internal:5432`（データベース名なし） |

> [!NOTE]
> `DATABASE_URL` は MicroVM イメージには焼き込まず、初回の `register` で実行時 Config Var として登録します（2 回目以降のデプロイでは管理画面や API で変更した Config Vars を維持します）。プレビュー用の DB ユーザーは、プレビュー用のデータベースだけを操作できる権限にしてください。

## リバースプロキシとフレームワークの注意点

プロキシ時、`hatch` は `X-Forwarded-Host: <envId>.<PREVIEW_BASE_DOMAIN>` と `X-Forwarded-Proto: https` を付与します。一方、アプリ側が受け取る `Host` ヘッダーは MicroVM のエンドポイント（`*.lambda-microvm.<region>.on.aws`）になります。

### Rails の場合

Host authorization と ActionCable の両方で許可が通るよう、`config/environments/production.rb`（または `staging.rb`）に以下を設定してください。

```ruby
# Rails が \A...(:port)?\z で囲むため、正規表現に \A / \z は書かない
config.hosts << /[a-z0-9-]+\.preview\.example\.com/
config.hosts << /[a-z0-9-]+\.lambda-microvm\.[a-z0-9-]+\.on\.aws/

config.action_cable.allowed_request_origins = [%r{\Ahttps://[a-z0-9-]+\.preview\.example\.com\z}]
```

`hatch` はパス・クエリ・ヘッダー・ボディを保ったまま中継します。レスポンスは届いた分から順に流し、リダイレクトは追わずにブラウザへ返します。Fetch API で中継する都合で、次の 2 点だけ変わります。パスのドットセグメントは転送前に解決されます（`/a/../b` はアプリに `/b` として届きます）。アプリが圧縮して返したレスポンスは `hatch` が展開し、非圧縮で渡します。ブラウザ向けの圧縮は前段のプロキシ（Cloudflare）に任せます。

## コントリビュート

コントリビューションを歓迎します。開発手順や PR ガイドラインは [CONTRIBUTING.md](CONTRIBUTING.md) をご覧ください。

## ライセンス

[MIT](LICENSE)
