# 保護者による一日最大学習枚数の設定 Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` for Native execution in this Orca worktree. Use the checkboxes for each task. After implementation, hand the exact local revision and evidence to the coordinator for a separate read-only review and QA.

**Goal** 親が別端末・別アカウントで連携済みの子を選び、デッキ別の上限だけを安全に変更できるようにする。

**Architecture** 既存の `decks.daily_study_limit` を正本とし、Cookie セッションの Server Actions と用途別 DB RPC で権限を確認する。管理状態は非公開 schema に永続化し、DB の拡張、アプリの RPC 切替、DB の権限切替と連携有効化の順に進める。

**Tech Stack** Next.js 14.2.35、Supabase JS 2.97.0、PostgreSQL／PostgREST／Supabase Auth、Vitest 2.1.9。バージョンは `frontend/package-lock.json`。

**Spec** [確定方針](../../designs/guardian-study-limit.md) SHA-256 `f04af70c3eab390211a6bfcf5df24e4fcf6e09ba47345a55b7cf428975214193`。ベース `10fac2456ee7a216ad5380fe0fbc86ffcfafc3b0`。前段は担当者レビュー。本計画は既存の実装続行指示と Native 指定を引き継ぐ。

## 共通制約

- デッキ別 1〜100 枚、既定 20 枚。紐づけ前の値、カード、`review_states`、既存 `study_sessions` を維持する。上限保存後に設定を読む新規セッションから反映する。JST、ユニーク枚数、Retry、既存キュー、新規カード枠は S-17／ADR-004・005 の契約を維持する。
- 子一人につき有効な親一人、親は複数の子を管理可。停止中は親の閲覧・更新・通常解除と、子の自己編集・自己解除・再リンクを拒否。通常解除は有効な親の再認証を要求し、上限値を引き継ぐ。親アカウント喪失時は同一アカウントの復旧を使い、削除時は管理状態を凍結する。運営用復旧、全デッキ合算、出題時の DB 強制、外部認可の追加は範囲外。
- `auth.getUser()` と DB の actor 検証、変更専用 RPC、owner RLS、実効列権限を組み合わせる。service role は通常解除だけに限定する。保護者 DTO は子のラベルとデッキ名・上限および操作 ID のみ。
- 別 worktree、GitHub、Hosted Supabase、実アカウント、実教材、外部 AI provider に接続しない。既存設計は固定し、依存の追加やグローバル Supabase 設定の変更は不要。repo の DB／テスト規約と ADR-002・003・011・014 に従う。

## 実装箇所

| 範囲 | 所有ファイルと責務 |
| --- | --- |
| DB | `supabase/migrations/<CLIで採番>_guardian_study_limit_expand.sql`、`..._guardian_study_limit_cutover.sql`。非公開の管理・招待・監査、専用 RPC、切替。既存 migration と seed は維持する。 |
| サーバー | `frontend/src/types/database.ts`、`frontend/src/lib/guardian/contracts.ts`、`frontend/src/lib/guardian/server.ts`、`frontend/src/actions/guardian-actions.ts`、`frontend/src/actions/deck-actions.ts`。RPC 型と DTO、first-party 認証、再認証、本人用設定。 |
| UI | `frontend/app/(auth)/guardian/page.tsx`、`frontend/src/components/guardian/GuardianSettings.tsx`、`frontend/app/(auth)/decks/page.tsx`、`frontend/app/(auth)/decks/[deckId]/page.tsx`。既存フォームと画面構成を再利用する。 |
| 隔離検証 | `scripts/guardian-study-limit-local.sh`、`frontend/src/lib/guardian/local-db-gate.ts`。一時 Supabase の起動・前後比較と、実 Auth／Data API による許可拒否・回帰検証。 |

## Review Focus

| 条件 | 所有タスクと固定する確認 |
| --- | --- |
| 親を削除しても旧トークンの期限が残る | 2・5。管理行保持、旧親拒否、本人編集拒否、履歴比較。 |
| 同じ親と再連携した後に以前のフォームが届く | 2・4。古い連携 ID での保存・停止・解除を拒否。 |
| 一般ロールにテーブル単位と列単位の grant が混在する | 4・5。実効 privilege と REST の双方で拒否を確認し、Web／MCP INSERT は通す。 |
| 旧版クライアントが切替中に保存している | 4・5。切替境界までの許可、連携有効化後の拒否、既存履歴・作成の継続。 |
| 上限を下げた時点で回答表示済み・既学習あり | 5。既存キューを維持し、次回新規開始は JST 当日の残枠を使う。 |

## Task 1 — 隔離検証の入口とベースライン

**Files:** Create `scripts/guardian-study-limit-local.sh`、`frontend/src/lib/guardian/local-db-gate.ts`。

**Interfaces:** ルートから `bash scripts/guardian-study-limit-local.sh baseline|upgrade|fresh|ui`。シェルから TypeScript へローカル API URL、DB URL、ローカル anon／service role キーとモードを渡す。gate は `cd frontend && npm exec -- vite-node -c vitest.config.ts src/lib/guardian/local-db-gate.ts "$guardian_mode"` で呼ぶ。通常の `npm test` から隔離 DB を自動起動しない。

- [ ] **テスト入口を作る。** 作業ディレクトリは `mktemp -d` 配下で、専用の `project_id` と未使用のローカルポートを当てる。設定と migration を複製し、他のスタックと衝突しそうなら操作前にエラーにする。`supabase status --output env --workdir "$guardian_dir"` は出力を外に出さず、期待する project・loopback・ポートを照合する。接続拒否のテストは外部接続を行わず URL 検査だけで行う。秘密・JWT を標準出力や恒久ファイルに残さない。終了時はその専用 project のみ停止する。
- [ ] **ベースを取得する。** `cd frontend && npm ci`。ルートから `bash scripts/guardian-study-limit-local.sh baseline`。内部で `supabase start --workdir "$guardian_dir"` と `supabase db reset --local --version 20260802000000 --no-seed --workdir "$guardian_dir"` を使う。実 Auth が作ったローカル fixture の親、子2人、第三者を用意し、子の古い上限（例 12）、カード、レビュー、セッションを保存する。旧版 `updateDeckStudyLimit` と同じ JWT／列／フィルターの Data API 契約で本人保存が成立することと、実効 grant を記録する。CLI の既定 grant の差でベースが失敗した場合は、他環境から権限を推測せず、S-17 本来の契約との差を証跡に残す。
- [ ] **本物のトークンを準備する。** 直接ログインは `signInWithPassword`。使い捨て設定で `[auth.oauth_server]` を有効にし、`auth.admin.oauth.createClient` で loopback callback の public client を登録する。Auth の Authorization Code＋PKCE、ローカルユーザーの承認、`/auth/v1/oauth/token` のコード交換で、同じ親 subject の OAuth access token を作る。MCP／TimeCoin の実トークン判定に必要な非対称鍵は専用設定で使う。`supabase gen signing-key --help` を確認し、`supabase gen signing-key --algorithm ES256 --workdir "$guardian_dir"` の鍵を一時設定の `auth.signing_keys_path` に参照させる。実トークンで `role/aud/client_id/sub` の差を確認し、種類の判定と actor 検証に使う。SQL の packed claims fixture は DB 競合／権限テスト用とし、実トークン確認の証跡には数えない。[Supabase OAuth サーバー設定](https://supabase.com/docs/guides/auth/oauth-server/getting-started) · [OAuth と RLS](https://supabase.com/docs/guides/auth/oauth-server/token-security) · [JWT 署名キー](https://supabase.com/docs/guides/auth/signing-keys)
- [ ] **ベースラインを確認する。** `bash -n scripts/guardian-study-limit-local.sh && bash scripts/guardian-study-limit-local.sh baseline`。期待は fixture と旧経路、両 Auth トークンの識別を確認できること。隔離スタックや OAuth 署名の契約を成立させられない場合は未検証として coordinator に具体的に返し、実データや Hosted で代替しない。

## Task 2 — DB 拡張と管理 RPC

**Files:** Create `supabase/migrations/<expand>_guardian_study_limit_expand.sql`。Modify `frontend/src/types/database.ts`、`frontend/src/lib/guardian/local-db-gate.ts`。

**Interfaces:** PostgreSQL の引数名も型に反映する。UUID はアプリとの境界で UUID 文字列。各 RPC の成功値を下表の形に絞り、拒否は安全なエラーへ写像する。

| RPC | 入力 → 成功値 |
| --- | --- |
| `guardian_bootstrap()` | なし → `{enabled, self: {status, linkId}, children, pending}`。status は `unmanaged/managed/suspended`、未連携の linkId は null。子一覧は `{childId, linkId, label}[]`。申請情報は本人が当事者の `{inviteId, status, expiresAt, verificationCode}[]`（申請前の照合値は null）。 |
| `guardian_set_own_limit(p_deck_id uuid, p_limit integer)` | 所有者本人の deck → `{deckId, dailyStudyLimit}`。拡張段階から動作。 |
| `guardian_create_invite()`、`guardian_claim_invite(p_code text)` | 生成 → `{inviteId, code, expiresAt}`、親申請 → `{inviteId, verificationCode, expiresAt}`。平文招待は生成時のみ。 |
| `guardian_cancel_invite(p_invite_id uuid)`、`guardian_confirm_invite(p_invite_id uuid, p_verification_code text)` | 当事者の取消／子の確定 → `{inviteId}`／`{linkId}`。確定は保存済み照合値と候補親の一致を確認。 |
| `guardian_list_child_decks(p_child_id uuid, p_link_id uuid)` | 有効な関係 → `{deckId, name, dailyStudyLimit}[]`。 |
| `guardian_set_child_limit(p_child_id uuid, p_link_id uuid, p_deck_id uuid, p_limit integer)` | 有効な親と子の deck → `{deckId, dailyStudyLimit}`。 |
| `guardian_suspend(p_link_id uuid)`、`guardian_release(p_actor_id uuid, p_child_id uuid, p_link_id uuid)` | 子の異議、有効な親の通常解除 → `{linkId}`。後者は `service_role` 専用。 |

- [ ] **RED を追加する。** `upgrade` モードにベース fixture からの前後比較を追加。拡張直後は旧本人・新本人の両保存が成功し、招待と親更新は拒否される。管理の DB 権限テストは Task 4 の最終 migration で有効化する分岐として準備する。RPC 不在で新本人ケースが落ちることを確認。
- [ ] **拡張する。** `supabase migration new guardian_study_limit_expand` で採番。非公開 schema に管理一意キー `child_id`、世代 `link_id`、親参照 `ON DELETE SET NULL`、停止記録、親一覧用インデックス、招待と監査を作る。親参照が NULL の管理行は停止扱い。監査 actor は削除を阻まない。招待は一回限りで短命（実装の既定は10分）、ハッシュと照合値を用途別に保持し、有効な招待・申請の重複と試行数を DB で制限する。招待取消・消費・再発行は原子的に処理する。
- [ ] **RPC の認可を揃える。** packed claims の認証済み UUID subject と first-party `aud`、OAuth の `client_id` を検証し、実トークンの値と照合。同じ account に対する書込はトランザクションロック、二者は一定順、次に管理／招待、最後にデッキ。ロック後に世代・状態・所有者・論理削除を再確認。上限は NULL を含め範囲外拒否。一般ロールには親子テーブルの直接権限を付けず RLS を有効化し、各 definer は repo 規約の owner、固定 `search_path`、署名単位 revoke/grant。通常解除は `authenticated` に EXECUTE を付けない。親子 RPC は DB の切替状態を確認し、拡張時点では連携を成立させない。[Supabase Data API の権限](https://supabase.com/docs/guides/api/securing-your-api) · [PostgreSQL のロック順と advisory lock](https://www.postgresql.org/docs/current/explicit-locking.html)
- [ ] **GREEN を確認する。** ルートの `bash scripts/guardian-study-limit-local.sh upgrade` で当タスク時点の拡張検証まで通す。アップグレードでは `db reset --version 20260802000000` の後に fixture を作り、`supabase migration up --local --workdir "$guardian_dir"` を使う。Task 4 追加後も、切替 SQL を一時コピーから退避して拡張だけを確認し、同じ DB に切替を適用する。元の既存 migration を書き換えない。

## Task 3 — Web の認証・本人保存・保護者設定

**Files:** Create `frontend/src/lib/guardian/contracts.ts`、`frontend/src/lib/guardian/server.ts`、`frontend/src/actions/guardian-actions.ts`、`frontend/src/actions/guardian-actions.test.ts`、`frontend/app/(auth)/guardian/page.tsx`、`frontend/src/components/guardian/GuardianSettings.tsx`、`frontend/src/components/guardian/GuardianSettings.test.tsx`。Modify `frontend/src/actions/deck-actions.ts` と `deck-actions.test.ts`、`frontend/app/(auth)/decks/page.tsx`、`frontend/app/(auth)/decks/[deckId]/page.tsx` と `frontend/src/app/decks/[deckId]/page.test.tsx`。

**Interfaces:** `getGuardianBootstrap()`、`listGuardianChildDecks(childId, linkId)` は Task 2 の DTO を返す server-only read。フォーム更新は `guardianActions(previousState, formData)` の単一汎用処理に集約せず、`createGuardianInvite`、`claimGuardianInvite`、`cancelGuardianInvite`、`confirmGuardianInvite`、`saveGuardianDeckLimit`、`suspendGuardianLink`、`releaseGuardianLink` の名前付き Action にする。各 Action は `(previousState: GuardianActionState, formData: FormData): Promise<GuardianActionState>`。状態は `idle/success/error` の判別と操作の結果。既存 `updateDeckStudyLimit` の入力／結果契約は維持する。

- [ ] **RED を追加する。** `deck-actions.test.ts` は本人 RPC の引数、認証失敗で呼出なし、拒否時の安全なエラー、RPC 不在で直接更新しないこと。新 Action テストは親・子の入力の検証、解除パスワード誤り／別 Auth ID／OAuth セッションで service-role 呼出なし、同じ親でのみサーバー由来 actor を渡すこと。画面テストは拡張中に連携導線なし、管理中・停止中はフォームなし、子の選択変更で別の子の入力が残らないことを固定。
- [ ] **RED を実行する。** `cd frontend && npm test -- src/actions/deck-actions.test.ts src/actions/guardian-actions.test.ts src/components/guardian/GuardianSettings.test.tsx 'src/app/decks/[deckId]/page.test.tsx'`。期待は未実装の RPC／画面契約の失敗。
- [ ] **Actions と画面を実装する。** 認証・入力検証後にユーザー JWT で RPC を呼ぶ。通常解除だけは検証済みの first-party セッションの本人メールと入力パスワードを、永続化・Cookie 更新なしの Supabase client で照合し、同一 Auth ID を確認してから既存 service-role client を使う。結果やログに資格情報を含めない。親子のログイン Cookie を共有せず、親画面は選択中の子のデッキのみ取得する。連携状態を DB から取得できない場合に編集可能へフォールバックしない。誘導、空、通信失敗、成功、停止、再認証確認と 48px 操作を確定方針に沿って実装する。
- [ ] **GREEN を確認する。** 同じ Vitest コマンド。拡張済み DB で通常保存が成立し、親子の有効化前に半端な連携が作成されないことも確認する。

## Task 4 — 列権限切替と関係の有効化

**Files:** Create `supabase/migrations/<cutover>_guardian_study_limit_cutover.sql`。Modify `frontend/src/lib/guardian/local-db-gate.ts`、`scripts/guardian-study-limit-local.sh`。

**Interfaces:** Task 2 は API を維持する。切替後の直接 INSERT の許可列は `owner_user_id,name`。親・本人の上限設定はそれぞれ専用 RPC。

- [ ] **RED を追加する。** 有効化後の actor matrix と grant を追加。本人未連携成功、管理中の子・第三者の変更拒否、有効な親の対象 deck 成功、別の子／削除済み deck／旧連携 ID／停止済み・匿名・OAuth の拒否を確認。直接設定更新・上限指定作成が拒否され、通常作成が20枚であること。フェーズ境界では互換セットごとに旧アプリの実際の Data API 呼出と新 Action の RPC 契約を比較する。
- [ ] **RED を実行する。** ルートで `bash scripts/guardian-study-limit-local.sh fresh`。切替前の状態から親子有効化や列権限の期待値に届かず落ちることを確認する。
- [ ] **切替を実装する。** `supabase migration new guardian_study_limit_cutover`。`decks` を既存直接書込に対して直列化し、同一トランザクションで table／column の直接権限を閉じ、許可列だけ付与した後に DB の連携受付を有効化する。実効権限は `has_table_privilege`／`has_column_privilege`／`has_function_privilege` で確認し、`PUBLIC` と継承も点検。INSERT の RLS と S-29 削除 RPC、内部 import owner の必要権限を残す。既存管理を維持したまま導線を止められるようにし、旧版アプリへの切戻しで grant を復活させない。[PostgreSQL のテーブル権限と列権限](https://www.postgresql.org/docs/current/ddl-priv.html)
- [ ] **GREEN を確認する。** ルートから `bash scripts/guardian-study-limit-local.sh upgrade && bash scripts/guardian-study-limit-local.sh fresh`。upgrade は旧→拡張→切替を同一 fixture で比較。fresh は一時ローカルの `supabase db reset --local --no-seed --workdir "$guardian_dir"` で全適用。兼任・競合承認、連携確定と本人更新、親更新と停止・解除・親削除は独立接続を使い、二つの確定順を試す。待合せは fixture の状態確認または明示ロック境界で制御し、時間任せにしない。結果は安全な権限分離と履歴保持だけを記録する。

## Task 5 — 通常経路の回帰と別担当への引き渡し

**Files:** Modify `frontend/src/actions/session-actions.test.ts`、`frontend/src/lib/guardian/local-db-gate.ts`。Create `specs/stories/S-30-guardian-study-limit/{story.md,requirements.md}` と `specs/adr/ADR-015-guardian-study-limit-access-boundary.md`。参照する実装は `frontend/src/lib/mcp/services.ts`、`frontend/src/lib/ai-import/app-ai-repository.ts`、`frontend/src/lib/deck/daily-study-status.ts`。回帰修正が必要なら原因に必要な箇所に限定する。

- [ ] **回帰を固定する。** `session-actions.test.ts` で上限20→10、回答済み active session の旧キュー、次回新規セッションで既学習分を引く、当日枠0、JST 日替わりと Retry を確認。隔離 gate では Web／MCP の通常作成、Web AI と Remote MCP の既存デッキへの import と初回自動作成、S-29 の論理削除、親削除後の状態を確認する。実 Auth の OAuth bearer で MCP の既存 actor-scoped サービスと DB wrapper を使用し、生成済みの合成 fixture を commit する。外部 AI へ送信しない。同じデッキの上限変更が `getDailyStudyStatusForActor` と TimeCoin の既存投影に反映し、他者のデッキが集計されないことを確認する。ルートの既存 HTTPS／issuer 条件は変更しない。MCP／TimeCoin のルート単体試験と、実 bearer／実 DB でのサービス試験の証跡を区別する。
- [ ] **自動検証を通す。** ルートから `bash scripts/guardian-study-limit-local.sh upgrade && bash scripts/guardian-study-limit-local.sh fresh`。一時 DB を起動している間に gate 内から `cd frontend && S14_TEST_DATABASE_URL="$guardian_db_url" npm test -- src/lib/mcp/real-db.int.test.ts` を実行する。隔離接続変数はコマンドの子プロセスだけに渡す。続けて `cd frontend && npm test -- src/actions/deck-actions.test.ts src/actions/session-actions.test.ts src/lib/deck/daily-study-status.test.ts src/lib/mcp/services.test.ts src/lib/mcp/route-contract.test.ts src/lib/timecoin/daily-study-status-route.test.ts src/lib/srs/daily-study-limit-migration-contract.test.ts src/lib/deck/deck-delete-migration-contract.test.ts` と `npm run check && npm run build`。全体 Vitest の skipped と、隔離 gate で実行した結果を区別する。
- [ ] **別端末相当の UI を検証する。** ルートから `bash scripts/guardian-study-limit-local.sh ui`。全 migration 適用後、合成 fixture を準備し、3つの Supabase 環境変数がローカル値であることを照合して、私用設定のない一時作業領域で `npm exec -- next dev --hostname 127.0.0.1 --port 4317` を起動する。UI 確認中はその専用 DB を維持し、コマンド終了時に閉じる。独立したブラウザセッションで二端末照合、子の選択、親の保存、管理下の子の表示、通常解除、別の子での停止を確認する。狭幅とキーボードでエラーとフォーカスを確認する。OAuth のテスト設定が別途必要でも、外部 HTTPS 環境を作らない。
- [ ] **証跡を渡す。** 認可境界を変えるため Story／ADR に確定契約を照合して記録する。ローカルの適用順、実行コマンドと結果、fixture の前後、残課題と対象 revision を担当者レビュー・QA に渡す。既存の権限と上限を保ったまま無効化できることを確認し、外部反映は別段階へ残す。

## 参照

実装時は既存の `frontend/src/lib/mcp/real-db.int.test.ts`、S-10 DB testkit、`.claude/steering/{database-conventions,security-standards,infrastructure-testing,testing-guide}.md` を参照する。CLI 2.109.1 の `db reset --help`、`migration up --help`、`start --help` と Docker の応答を本計画の作成時に確認した。コマンドは実装後に専用 project で実行する。[Supabase Changelog](https://supabase.com/changelog.md) · [CLI のローカル設定](https://supabase.com/docs/guides/local-development/cli/config)
