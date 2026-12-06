"use client";

import {
	cancelGuardianInvite,
	claimGuardianInvite,
	confirmGuardianInvite,
	createGuardianInvite,
	releaseGuardianLink,
	saveGuardianDeckLimit,
	suspendGuardianLink,
} from "@/actions/guardian-actions";
import {
	GUARDIAN_IDLE,
	GUARDIAN_SAVE_UNCERTAIN,
	type GuardianActionState,
	type GuardianBootstrap,
	type GuardianDecks,
} from "@/lib/guardian/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { useFormState, useFormStatus } from "react-dom";

type Action = (state: GuardianActionState, form: FormData) => Promise<GuardianActionState>;
const field = "min-h-12 rounded-md border border-slate-300 px-3";

async function saveWithRecovery(state: GuardianActionState, form: FormData) {
	try {
		return await saveGuardianDeckLimit(state, form);
	} catch {
		return GUARDIAN_SAVE_UNCERTAIN;
	}
}

function Submit({
	children,
	blocked,
	keepSubmitFocusable,
}: { children: ReactNode; blocked: boolean; keepSubmitFocusable: boolean }) {
	const { pending } = useFormStatus();
	return (
		<button
			type="submit"
			disabled={blocked || (pending && !keepSubmitFocusable)}
			aria-disabled={pending && keepSubmitFocusable ? true : undefined}
			onClick={pending && keepSubmitFocusable ? (event) => event.preventDefault() : undefined}
			className="min-h-12 rounded-md border border-sky-700 px-4 font-medium text-sky-800 disabled:opacity-50 aria-disabled:opacity-50"
		>
			{pending ? "処理中…" : children}
		</button>
	);
}

function Operation({
	action,
	submit,
	children,
	openInviteId,
	keepSubmitFocusable = false,
}: {
	action: Action;
	submit: string;
	children?: ReactNode;
	openInviteId?: string;
	keepSubmitFocusable?: boolean;
}) {
	const [state, formAction] = useFormState(action, GUARDIAN_IDLE);
	return (
		<form action={formAction} className="flex flex-col gap-2">
			{children}
			<Submit blocked={state.status === "uncertain"} keepSubmitFocusable={keepSubmitFocusable}>
				{submit}
			</Submit>
			{state.status === "error" || state.status === "uncertain" ? (
				<p role="alert">{state.message}</p>
			) : null}
			{state.status === "success" ? <output>{state.message}</output> : null}
			{state.status === "success" && state.invite && state.invite.inviteId === openInviteId ? (
				<p>
					招待コード <code className="break-all select-all">{state.invite.code}</code>（10分間有効）
				</p>
			) : null}
		</form>
	);
}

function Hidden({ name, value }: { name: string; value: string }) {
	return <input type="hidden" name={name} value={value} />;
}

function DeckLimitInput({ deckId, savedLimit }: { deckId: string; savedLimit: number }) {
	const [edit, setEdit] = useState({ savedLimit, value: String(savedLimit) });
	// Keep the input mounted when a new saved value arrives so its focus survives.
	if (edit.savedLimit !== savedLimit) {
		setEdit({ savedLimit, value: String(savedLimit) });
	}
	return (
		<input
			id={deckId}
			name="dailyStudyLimit"
			className={field}
			type="number"
			min={1}
			max={100}
			step={1}
			required
			value={edit.value}
			onChange={(event) => setEdit({ savedLimit, value: event.currentTarget.value })}
		/>
	);
}

export function GuardianSettings({
	settings,
	selected,
	decks,
}: {
	settings: GuardianBootstrap;
	selected: GuardianBootstrap["children"][number] | undefined;
	decks: GuardianDecks | null;
}) {
	const router = useRouter();
	const openInviteId = settings.pending.find((invite) => invite.status === "open")?.inviteId;
	return (
		<div className="mt-5 grid gap-6">
			<button
				type="button"
				onClick={() => router.refresh()}
				className="min-h-12 justify-self-start text-sky-800"
			>
				連携状況を更新
			</button>
			{settings.self.status === "managed" && settings.self.linkId ? (
				<section className="grid gap-3">
					<p>一日最大枚数は保護者が設定します。</p>
					<details>
						<summary className="min-h-12 cursor-pointer">覚えのない連携を停止する</summary>
						<p>
							保護者のアクセスを止めます。現在の上限で学習を続けられます。この画面から連携を再開することはできません。
						</p>
						<Operation action={suspendGuardianLink} submit="保護者のアクセスを停止">
							<Hidden name="linkId" value={settings.self.linkId} />
						</Operation>
					</details>
				</section>
			) : null}
			{settings.self.status === "suspended" ? (
				<p>保護者のアクセスは停止しています。現在の上限で学習を続けられます。</p>
			) : null}
			{!settings.enabled ? <p>新しい親子連携の受付を停止しています。</p> : null}
			{settings.enabled && settings.self.status === "unmanaged" ? (
				<>
					{settings.canInvite ? (
						<section className="grid gap-2">
							<h2 className="text-lg font-semibold">保護者を招待</h2>
							<p>このアカウントを使う子どもの端末で招待コードを発行します。</p>
							<Operation
								action={createGuardianInvite}
								submit="招待コードを発行"
								openInviteId={openInviteId}
							/>
						</section>
					) : null}
					<section className="grid gap-2">
						<h2 className="text-lg font-semibold">子どもと連携</h2>
						<Operation action={claimGuardianInvite} submit="連携を申請">
							<label htmlFor="guardian-code">子どもの端末に表示された招待コード</label>
							<input
								id="guardian-code"
								name="code"
								className={field}
								required
								autoComplete="off"
								spellCheck={false}
							/>
						</Operation>
					</section>
				</>
			) : null}
			{settings.pending.map((invite) => (
				<section key={invite.inviteId} className="grid gap-2 rounded-lg border p-4">
					{invite.status === "open" ? <p>保護者からの申請を待っています。</p> : null}
					{invite.verificationCode ? (
						<p>
							照合コード <code>{invite.verificationCode}</code>
						</p>
					) : null}
					{invite.status === "waiting" ? (
						<p>子どもの端末で同じ照合コードを確認してください。</p>
					) : null}
					{settings.enabled && invite.status === "confirm" && invite.verificationCode ? (
						<Operation action={confirmGuardianInvite} submit="照合コードが一致したので連携する">
							<p>連携すると保護者が一日最大枚数を変更できるようになります。</p>
							<Hidden name="inviteId" value={invite.inviteId} />
							<Hidden name="verificationCode" value={invite.verificationCode} />
						</Operation>
					) : null}
					<Operation action={cancelGuardianInvite} submit="招待を取り消す">
						<Hidden name="inviteId" value={invite.inviteId} />
					</Operation>
				</section>
			))}
			{settings.children.length > 0 ? (
				<nav aria-label="連携済みの子ども" className="grid gap-2">
					<h2 className="text-lg font-semibold">連携済みの子ども</h2>
					{settings.children.map((child) => (
						<Link
							key={child.linkId}
							href={`/guardian?child=${child.childId}`}
							aria-current={selected?.linkId === child.linkId ? "page" : undefined}
							className="flex min-h-12 items-center rounded-md border px-3"
						>
							{child.label}
						</Link>
					))}
				</nav>
			) : null}
			{selected ? (
				<section key={selected.linkId} className="grid gap-4">
					<h2 className="text-lg font-semibold">{selected.label}の学習設定</h2>
					{decks === null ? (
						<p role="alert">デッキを取得できませんでした。設定を開き直してください。</p>
					) : null}
					{decks?.length === 0 ? <p>デッキがまだありません。</p> : null}
					{decks?.length ? (
						<a
							href={`/guardian?child=${selected.childId}`}
							className="inline-flex min-h-12 items-center text-sky-800"
						>
							保存値を再取得して入力を戻す
						</a>
					) : null}
					{decks?.map((deck) => (
						<div key={deck.deckId} className="rounded-lg border p-4">
							<p>取得済みの保存値 {deck.dailyStudyLimit}枚</p>
							<Operation action={saveWithRecovery} submit="一日最大枚数を保存" keepSubmitFocusable>
								<label htmlFor={deck.deckId}>{deck.name}の一日最大枚数 入力値（未保存）</label>
								<Hidden name="childId" value={selected.childId} />
								<Hidden name="linkId" value={selected.linkId} />
								<Hidden name="deckId" value={deck.deckId} />
								<DeckLimitInput deckId={deck.deckId} savedLimit={deck.dailyStudyLimit} />
							</Operation>
						</div>
					))}
					<details>
						<summary className="min-h-12 cursor-pointer">保護者による管理を終了する</summary>
						<Operation action={releaseGuardianLink} submit="再認証して管理を終了">
							<p>管理終了後は、子どもが自分で一日最大枚数を変更できます。</p>
							<Hidden name="childId" value={selected.childId} />
							<Hidden name="linkId" value={selected.linkId} />
							<label htmlFor="guardian-password">保護者アカウントのパスワード</label>
							<input
								id="guardian-password"
								className={field}
								name="password"
								type="password"
								autoComplete="current-password"
								required
							/>
						</Operation>
					</details>
				</section>
			) : null}
		</div>
	);
}
