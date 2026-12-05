"use server";

import { getPublicEnvConfig } from "@/lib/env";
import {
	GUARDIAN_SAVE_UNCERTAIN,
	type GuardianActionState,
	guardianId,
	guardianInvite,
} from "@/lib/guardian/contracts";
import { createServerClient, createServiceRoleClient } from "@/lib/supabase/server";
import { createClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const error: GuardianActionState = {
	status: "error",
	message: "操作できませんでした。設定を開き直してお試しください。",
};

async function authenticatedClient() {
	const client = createServerClient();
	const { data, error } = await client.auth.getUser();
	return error || !data.user ? null : { client, user: data.user };
}

function done(message: string): GuardianActionState {
	revalidatePath("/guardian");
	revalidatePath("/decks");
	return { status: "success", message };
}

function getId(form: FormData, name: string) {
	return guardianId.safeParse(form.get(name)).data;
}

export async function createGuardianInvite(): Promise<GuardianActionState> {
	const actor = await authenticatedClient();
	if (!actor) return error;
	const result = await actor.client.rpc("guardian_create_invite");
	const invite = guardianInvite.safeParse(result.data);
	if (result.error || !invite.success) return error;
	revalidatePath("/guardian");
	return { status: "success", message: "招待コードを発行しました。", invite: invite.data };
}

export async function claimGuardianInvite(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const code = z
		.string()
		.trim()
		.regex(/^[0-9a-f]{32}$/u)
		.safeParse(form.get("code")).data;
	if (!code) return error;
	const actor = await authenticatedClient();
	if (!actor) return error;
	const result = await actor.client.rpc("guardian_claim_invite", { p_code: code });
	return result.error || !result.data
		? error
		: done("申請しました。子どもの端末で確認してください。");
}

export async function cancelGuardianInvite(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const id = getId(form, "inviteId");
	if (!id) return error;
	const actor = await authenticatedClient();
	if (!actor) return error;
	const result = await actor.client.rpc("guardian_cancel_invite", { p_invite_id: id });
	return result.error || !result.data ? error : done("招待を取り消しました。");
}

export async function confirmGuardianInvite(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const id = getId(form, "inviteId");
	const code = z
		.string()
		.regex(/^[0-9a-f]{8}$/u)
		.safeParse(form.get("verificationCode")).data;
	if (!id || !code) return error;
	const actor = await authenticatedClient();
	if (!actor) return error;
	const result = await actor.client.rpc("guardian_confirm_invite", {
		p_invite_id: id,
		p_verification_code: code,
	});
	return result.error || !result.data ? error : done("保護者との連携が完了しました。");
}

export async function saveGuardianDeckLimit(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const childId = getId(form, "childId");
	const linkId = getId(form, "linkId");
	const deckId = getId(form, "deckId");
	const limit = z
		.string()
		.trim()
		.regex(/^\d{1,3}$/u)
		.transform(Number)
		.pipe(z.number().int().min(1).max(100))
		.safeParse(form.get("dailyStudyLimit")).data;
	if (!childId || !linkId || !deckId || limit === undefined) return error;
	const actor = await authenticatedClient();
	if (!actor) return error;
	try {
		const result = await actor.client.rpc("guardian_set_child_limit", {
			p_child_id: childId,
			p_link_id: linkId,
			p_deck_id: deckId,
			p_limit: limit,
		});
		if (result.status === 0 || result.status >= 500) return GUARDIAN_SAVE_UNCERTAIN;
		if (result.error) return error;
		if (!result.data) return GUARDIAN_SAVE_UNCERTAIN;
		revalidatePath(`/decks/${deckId}`);
		return done("一日最大枚数を保存しました。次に開始する学習から反映されます。");
	} catch {
		return GUARDIAN_SAVE_UNCERTAIN;
	}
}

export async function suspendGuardianLink(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const id = getId(form, "linkId");
	if (!id) return error;
	const actor = await authenticatedClient();
	if (!actor) return error;
	const result = await actor.client.rpc("guardian_suspend", { p_link_id: id });
	return result.error || !result.data ? error : done("保護者のアクセスを停止しました。");
}

export async function releaseGuardianLink(
	_: GuardianActionState,
	form: FormData
): Promise<GuardianActionState> {
	const childId = getId(form, "childId");
	const linkId = getId(form, "linkId");
	const password = z.string().min(1).max(1024).safeParse(form.get("password")).data;
	if (!childId || !linkId || !password) return error;
	const actor = await authenticatedClient();
	if (!actor?.user.email) return error;

	const { data, error: claimsError } = await actor.client.auth.getClaims();
	const claims = data?.claims;
	const audience = claims?.aud;
	const directAudience =
		audience === "authenticated" ||
		(Array.isArray(audience) && audience.length === 1 && audience[0] === "authenticated");
	if (
		claimsError ||
		!claims ||
		claims.sub !== actor.user.id ||
		claims.role !== "authenticated" ||
		!directAudience ||
		"client_id" in claims ||
		claims.is_anonymous === true
	) {
		return error;
	}
	const env = getPublicEnvConfig();
	const isolated = createClient(env.supabaseUrl, env.supabaseAnonKey, {
		auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
	});
	const reauth = await isolated.auth.signInWithPassword({ email: actor.user.email, password });
	if (reauth.error || reauth.data.user?.id !== actor.user.id) {
		return { status: "error", message: "パスワードを確認できませんでした。" };
	}
	// Terminate only the temporary session. The browser's existing cookie is unaffected.
	const { error: signOutError } = await isolated.auth.signOut({ scope: "local" });
	if (signOutError) return error;
	const result = await createServiceRoleClient().rpc("guardian_release", {
		p_actor_id: actor.user.id,
		p_child_id: childId,
		p_link_id: linkId,
	});
	return result.error || !result.data ? error : done("保護者による管理を終了しました。");
}
