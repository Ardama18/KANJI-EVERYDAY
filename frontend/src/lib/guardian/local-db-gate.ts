import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createAppAiImportRepository } from "@/lib/ai-import/app-ai-repository";
import { hashImportRequest } from "@/lib/ai-import/canonical-request";
import type { ClientDeckInput } from "@/lib/ai-import/schema";
import { validateImportRequest } from "@/lib/ai-import/schema";
import { getDailyStudyStatusForActor } from "@/lib/deck/daily-study-status";
import { MCP_SCOPES } from "@/lib/mcp/metadata";
import { createMcpToolServices } from "@/lib/mcp/services";
import type { Database } from "@/types/database";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { actorStatement, sqlText, waitForDatabase, withHeldTransaction } from "./local-lock-gate";

const mode = process.argv[2];
const url = new URL(process.env.GUARDIAN_API_URL ?? "");
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
	throw new Error("The guardian gate requires a dedicated loopback Supabase API");
}
const anon = process.env.GUARDIAN_ANON_KEY ?? "";
const service = process.env.GUARDIAN_SERVICE_KEY ?? "";
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient<Database>(url.origin, service, options);
const previewEnvelope = z.object({
	ok: z.literal(true),
	data: z.object({
		importRequestHash: z.string(),
		previewToken: z.string(),
		cardReservationKey: z.string(),
	}),
});

function fixtureSql(sql: string) {
	const db = new URL(process.env.GUARDIAN_DB_URL ?? "");
	assert.equal(db.hostname, "127.0.0.1");
	const password = db.password;
	db.password = "";
	return execFileSync("psql", [db.href, "-X", "-At", "-v", "ON_ERROR_STOP=1"], {
		encoding: "utf8",
		input: sql,
		env: { ...process.env, PGPASSWORD: password },
	}).trim();
}

function baselineFixture(userId: string) {
	assert.ok(/^[0-9a-f-]{36}$/.test(userId));
	fixtureSql(
		`INSERT INTO public.decks (owner_user_id, name, daily_study_limit) VALUES ('${userId}', 'Guardian local gate', 12)`
	);
}

const studyCardId = "ad000010-0000-4000-8000-000000000010";
const studySessionId = "ad000011-0000-4000-8000-000000000011";

function seedStudyFixture(
	userId: string,
	deckId: string,
	cardId = studyCardId,
	sessionId = studySessionId
) {
	assert.ok(/^[0-9a-f-]{36}$/.test(userId) && /^[0-9a-f-]{36}$/.test(deckId));
	fixtureSql(`
		INSERT INTO public.cards (id,owner_user_id,visibility,skill,pattern,front_text,back_text,card_key)
		  VALUES ('${cardId}','${userId}','private','reading','R1','月','つき',repeat('1',64));
		INSERT INTO public.deck_cards (deck_id,card_id) VALUES ('${deckId}','${cardId}');
		INSERT INTO public.review_states (user_id,card_id,level,due_date) VALUES ('${userId}','${cardId}',1,'2000-01-01');
		INSERT INTO public.study_sessions (id,user_id,deck_id,queue_learn,current_card_id,revealed)
		  VALUES ('${sessionId}','${userId}','${deckId}',jsonb_build_array('${cardId}'::text),'${cardId}',true);
	`);
}

async function assertStudyFixture(
	actor: Awaited<ReturnType<typeof signIn>>,
	cardId = studyCardId,
	sessionId = studySessionId
) {
	const session = await actor.client
		.from("study_sessions")
		.select("queue_learn,current_card_id,revealed,finished_at")
		.eq("id", sessionId)
		.single();
	assert.deepEqual(session.data, {
		queue_learn: [cardId],
		current_card_id: cardId,
		revealed: true,
		finished_at: null,
	});
	const review = await actor.client
		.from("review_states")
		.select("level,due_date")
		.eq("card_id", cardId)
		.single();
	assert.deepEqual(review.data, { level: 1, due_date: "2000-01-01" });
}

function importRequest<Deck extends ClientDeckInput>(deck: Deck, front: string, back: string) {
	return {
		deck,
		items: [
			{
				clientItemId: "local-item",
				conceptId: "local-concept",
				pattern: "R1" as const,
				front,
				back,
				tags: [],
				image: { mode: "none" as const },
			},
		],
	};
}

async function appImport(userId: string, deck: ClientDeckInput, front: string, back: string) {
	assert.ok(/^[0-9a-f-]{36}$/.test(userId));
	const item = await validateImportRequest(importRequest(deck, front, back));
	assert.ok(item.success);
	const key = randomUUID();
	const hash = await hashImportRequest(item.data);
	fixtureSql(`INSERT INTO public.ai_quota_reservations
		(owner_user_id,reservation_key,kind,source,generation_request_hash,usage_date,units,status,provider_started_at)
		VALUES ('${userId}','${key}','card_generation','app_ai','${hash}',current_date,1,'reserved',now())`);
	const result = await createAppAiImportRepository(admin, userId).commit({
		idempotencyKey: randomUUID(),
		importRequestHash: hash,
		request: item.data,
		cardReservationKey: key,
		previewToken: "repository-fixture",
	});
	assert.equal(result.error, null, "existing Web import repository commits the synthetic item");
}

async function signIn(label: string, password: string) {
	const email = `guardian-${label}@example.test`;
	const existing = (await admin.auth.admin.listUsers()).data.users.find(
		(user) => user.email === email
	);
	if (!existing) {
		const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
		assert.equal(error?.code, undefined, "local synthetic signup");
	}
	const client = createClient(url.origin, anon, options);
	const { data, error } = await client.auth.signInWithPassword({ email, password });
	assert.equal(error?.code, undefined, "local password login");
	assert.ok(data.user);
	return { client, id: data.user.id };
}

async function rpc(actor: Awaited<ReturnType<typeof signIn>>, name: string, args = {}) {
	const { data, error } = await actor.client.rpc(name, args);
	assert.equal(error?.code, undefined, `${name}: ${error?.message ?? ""}`);
	return data;
}

async function pair(
	child: Awaited<ReturnType<typeof signIn>>,
	parent: Awaited<ReturnType<typeof signIn>>
) {
	const invite = await rpc(child, "guardian_create_invite");
	const claim = await rpc(parent, "guardian_claim_invite", { p_code: invite.code });
	const params = {
		p_invite_id: invite.inviteId,
		p_verification_code: claim.verificationCode,
	};
	const attempts = await Promise.all([
		child.client.rpc("guardian_confirm_invite", params),
		child.client.rpc("guardian_confirm_invite", params),
	]);
	assert.equal(attempts.filter((result) => result.error === null && result.data).length, 1);
	return attempts.find((result) => result.error === null)?.data;
}

async function waitForRpc(name: string) {
	await waitForDatabase(
		() =>
			fixtureSql(`SELECT EXISTS (SELECT FROM pg_stat_activity
			WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
			  AND query LIKE ${sqlText(`%${name}%`)})`) === "t",
		`second operation did not wait for the first: ${name}`
	);
}

async function expiresWhileWaiting(
	child: Awaited<ReturnType<typeof signIn>>,
	parent: Awaited<ReturnType<typeof signIn>>,
	phase: "claim" | "confirm"
) {
	const invite = await rpc(child, "guardian_create_invite");
	const claim =
		phase === "confirm"
			? await rpc(parent, "guardian_claim_invite", { p_code: invite.code })
			: null;
	const row = `id = ${sqlText(invite.inviteId)}`;
	fixtureSql(
		`UPDATE guardian_private.invites SET expires_at = clock_timestamp() + interval '2 seconds' WHERE ${row}`
	);
	const result = await withHeldTransaction(
		`SELECT id FROM guardian_private.invites WHERE ${row} FOR UPDATE;`,
		async () => {
			const deadlineReached = () =>
				fixtureSql(
					`SELECT clock_timestamp() >= expires_at FROM guardian_private.invites WHERE ${row}`
				) === "t";
			assert.equal(deadlineReached(), false, "request begins before expiry");
			const pending =
				phase === "claim"
					? parent.client.rpc("guardian_claim_invite", { p_code: invite.code }).then((x) => x)
					: child.client
							.rpc("guardian_confirm_invite", {
								p_invite_id: invite.inviteId,
								p_verification_code: claim.verificationCode,
							})
							.then((x) => x);
			await waitForRpc(`guardian_${phase}_invite`);
			await waitForDatabase(deadlineReached, "database clock did not reach invite expiry");
			return { pending };
		}
	);
	const settled = await result.pending;
	assert.equal(settled.data, null, `${phase} must not succeed after expiry`);
	assert.equal((await rpc(child, "guardian_bootstrap")).self.status, "unmanaged");
}

async function ordered<T>(first: string, secondName: string, startSecond: () => PromiseLike<T>) {
	const { pending } = await withHeldTransaction(first, async () => {
		const pending = Promise.resolve(startSecond());
		await waitForRpc(secondName);
		return { pending };
	});
	return await pending;
}

async function assertLimit(
	child: Awaited<ReturnType<typeof signIn>>,
	deckId: string,
	expected: number
) {
	const result = await child.client
		.from("decks")
		.select("daily_study_limit")
		.eq("id", deckId)
		.single();
	assert.equal(result.data?.daily_study_limit, expected);
}

async function checkParentSaveAndSuspendOrder(
	child: Awaited<ReturnType<typeof signIn>>,
	parent: Awaited<ReturnType<typeof signIn>>,
	deckId: string,
	linkId: string,
	oldLimit: number,
	parentSaveFirst: boolean
) {
	const target = { p_child_id: child.id, p_link_id: linkId };
	const save = { ...target, p_deck_id: deckId, p_limit: 7 };
	await assertLimit(child, deckId, oldLimit);
	if (parentSaveFirst) {
		const outcome = await ordered(
			actorStatement(
				parent.id,
				`SELECT public.guardian_set_child_limit(${sqlText(child.id)}, ${sqlText(linkId)}, ${sqlText(deckId)}, 7)`
			),
			"guardian_suspend",
			() => child.client.rpc("guardian_suspend", { p_link_id: linkId })
		);
		assert.equal(outcome.error, null);
	} else {
		const outcome = await ordered(
			actorStatement(child.id, `SELECT public.guardian_suspend(${sqlText(linkId)})`),
			"guardian_set_child_limit",
			() => parent.client.rpc("guardian_set_child_limit", save)
		);
		assert.equal(outcome.error?.code, "42501");
	}
	assert.equal((await rpc(child, "guardian_bootstrap")).self.status, "suspended");
	const afterStop = await parent.client.rpc("guardian_set_child_limit", { ...save, p_limit: 19 });
	assert.equal(afterStop.error?.code, "42501");
	await assertLimit(child, deckId, parentSaveFirst ? 7 : oldLimit);
}

async function checkConfirmationAndReleaseOrders(
	child: Awaited<ReturnType<typeof signIn>>,
	parent: Awaited<ReturnType<typeof signIn>>,
	deckId: string
) {
	for (const ownSaveFirst of [true, false]) {
		const invite = await rpc(child, "guardian_create_invite");
		const claim = await rpc(parent, "guardian_claim_invite", { p_code: invite.code });
		const confirm = { p_invite_id: invite.inviteId, p_verification_code: claim.verificationCode };
		const ownSave = { p_deck_id: deckId, p_limit: ownSaveFirst ? 14 : 19 };
		if (ownSaveFirst) {
			const outcome = await ordered(
				actorStatement(child.id, `SELECT public.guardian_set_own_limit(${sqlText(deckId)}, 14)`),
				"guardian_confirm_invite",
				() => child.client.rpc("guardian_confirm_invite", confirm)
			);
			assert.equal(outcome.error, null);
		} else {
			const outcome = await ordered(
				actorStatement(
					child.id,
					`SELECT public.guardian_confirm_invite(${sqlText(invite.inviteId)}, ${sqlText(claim.verificationCode)})`
				),
				"guardian_set_own_limit",
				() => child.client.rpc("guardian_set_own_limit", ownSave)
			);
			assert.equal(outcome.error?.code, "42501");
		}
		const { linkId } = (await rpc(child, "guardian_bootstrap")).self;
		await assertLimit(child, deckId, 14);
		await assertStudyFixture(child);
		assert.equal(
			(
				await admin.rpc("guardian_release", {
					p_actor_id: parent.id,
					p_child_id: child.id,
					p_link_id: linkId,
				})
			).error,
			null
		);
	}
	for (const parentSaveFirst of [true, false]) {
		const { linkId } = await pair(child, parent);
		const target = { p_child_id: child.id, p_link_id: linkId };
		const release = { ...target, p_actor_id: parent.id };
		if (parentSaveFirst) {
			const outcome = await ordered(
				actorStatement(
					parent.id,
					`SELECT public.guardian_set_child_limit(${sqlText(child.id)}, ${sqlText(linkId)}, ${sqlText(deckId)}, 15)`
				),
				"guardian_release",
				() => admin.rpc("guardian_release", release)
			);
			assert.equal(outcome.error, null);
		} else {
			const outcome = await ordered(
				actorStatement(
					parent.id,
					`SELECT public.guardian_release(${sqlText(parent.id)}, ${sqlText(child.id)}, ${sqlText(linkId)})`,
					"service_role"
				),
				"guardian_set_child_limit",
				() =>
					parent.client.rpc("guardian_set_child_limit", {
						...target,
						p_deck_id: deckId,
						p_limit: 19,
					})
			);
			assert.equal(outcome.error?.code, "42501");
		}
		assert.equal((await rpc(child, "guardian_bootstrap")).self.status, "unmanaged");
		await assertLimit(child, deckId, 15);
		await assertStudyFixture(child);
	}
	console.log(
		"ordered owner save/confirmation and parent save/release: both commit orders verified"
	);
}

async function checkParentDeletionOrders(password: string) {
	for (const parentSaveFirst of [true, false]) {
		const child = await signIn(`delete-child-${Number(parentSaveFirst)}`, password);
		const parent = await signIn(`delete-parent-${Number(parentSaveFirst)}`, password);
		const cardId = randomUUID();
		const sessionId = randomUUID();
		const { data: deck } = await child.client
			.from("decks")
			.insert({ owner_user_id: child.id, name: "Deletion order" })
			.select("id")
			.single();
		assert.ok(deck);
		seedStudyFixture(child.id, deck.id, cardId, sessionId);
		const { linkId } = await pair(child, parent);
		const deleteParent = `/* guardian_delete_second */ DELETE FROM auth.users WHERE id = ${sqlText(parent.id)};`;
		const target = { p_child_id: child.id, p_link_id: linkId };
		if (parentSaveFirst) {
			await ordered(
				actorStatement(
					parent.id,
					`SELECT public.guardian_set_child_limit(${sqlText(child.id)}, ${sqlText(linkId)}, ${sqlText(deck.id)}, 16)`
				),
				"guardian_delete_second",
				() => withHeldTransaction(deleteParent, async () => undefined)
			);
		} else {
			const outcome = await ordered(deleteParent, "guardian_set_child_limit", () =>
				parent.client.rpc("guardian_set_child_limit", {
					...target,
					p_deck_id: deck.id,
					p_limit: 16,
				})
			);
			assert.equal(outcome.error?.code, "42501");
		}
		assert.equal((await rpc(child, "guardian_bootstrap")).self.status, "suspended");
		assert.equal(
			(await child.client.rpc("guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 19 })).error
				?.code,
			"42501"
		);
		await assertLimit(child, deck.id, parentSaveFirst ? 16 : 20);
		await assertStudyFixture(child, cardId, sessionId);
	}
	console.log("ordered parent save/deletion: both commit orders verified");
}

async function oauthClient(actor: Awaited<ReturnType<typeof signIn>>) {
	const callback = process.env.GUARDIAN_CALLBACK ?? "";
	assert.ok(callback.startsWith("http://127.0.0.1:"));
	const registrationParams = {
		client_name: "Guardian local OAuth fixture",
		redirect_uris: [callback],
		client_type: "public",
		token_endpoint_auth_method: "none",
	};
	const registration = await admin.auth.admin.oauth.createClient(registrationParams);
	assert.equal(registration.error?.code, undefined, "local OAuth client registration");
	assert.ok(registration.data?.client_id);
	const clientId = registration.data.client_id;
	const verifier = randomBytes(48).toString("base64url");
	const state = randomBytes(16).toString("hex");
	const authorize = new URL("/auth/v1/oauth/authorize", url);
	authorize.search = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: callback,
		scope: "openid email profile",
		state,
		code_challenge_method: "S256",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
	}).toString();
	const start = await fetch(authorize, { redirect: "manual" });
	const location = start.headers.get("location");
	assert.ok(location, `local OAuth authorize redirect (${start.status})`);
	const authorizationId = new URL(location, url).searchParams.get("authorization_id");
	assert.ok(authorizationId, "local OAuth authorization ID");
	const details = await actor.client.auth.oauth.getAuthorizationDetails(authorizationId);
	assert.equal(details.error?.code, undefined, "local OAuth consent details");
	const approval = await actor.client.auth.oauth.approveAuthorization(authorizationId, {
		skipBrowserRedirect: true,
	});
	assert.equal(approval.error?.code, undefined, "local OAuth approval");
	assert.ok(approval.data?.redirect_url);
	const redirected = new URL(approval.data.redirect_url);
	assert.equal(redirected.searchParams.get("state"), state);
	const code = redirected.searchParams.get("code");
	assert.ok(code);
	const exchange = await fetch(new URL("/auth/v1/oauth/token", url), {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			redirect_uri: callback,
			code,
			code_verifier: verifier,
		}),
	});
	assert.equal(exchange.status, 200, "local OAuth code exchange");
	const { access_token: token } = await exchange.json();
	assert.equal(typeof token, "string");
	const verified = await actor.client.auth.getClaims(token);
	const claims = verified.data?.claims;
	assert.equal(claims?.sub, actor.id);
	assert.equal(claims?.client_id, clientId);
	assert.ok(claims?.session_id);
	return {
		client: createClient<Database>(url.origin, anon, {
			...options,
			accessToken: async () => token,
		}),
		actor: {
			userId: actor.id,
			clientId,
			sessionId: claims.session_id,
			issuer: claims.iss,
			audience: String(claims.aud),
			scopes: MCP_SCOPES,
		},
	};
}

async function main() {
	const password = process.env.GUARDIAN_FIXTURE_PASSWORD ?? randomBytes(24).toString("base64url");
	const child = await signIn("child", password);
	const parent = await signIn("parent", password);
	const other = await signIn("other", password);
	if (mode === "ui") {
		const { error } = await child.client
			.from("decks")
			.insert({ owner_user_id: child.id, name: "親子設定テスト" });
		assert.equal(error?.code, undefined);
		return;
	}
	const fixtureName = "Guardian local gate";
	let { data: deck } = await child.client
		.from("decks")
		.select("id,daily_study_limit")
		.eq("name", fixtureName)
		.maybeSingle();
	if (!deck) {
		const result = await child.client
			.from("decks")
			.insert({ owner_user_id: child.id, name: fixtureName })
			.select("id,daily_study_limit")
			.single();
		if (mode === "baseline" && result.error?.code === "42501") {
			console.log(
				"baseline: local default grants deny the legacy insert; fixture seeded with the isolated DB owner"
			);
			baselineFixture(child.id);
			deck = (
				await child.client
					.from("decks")
					.select("id,daily_study_limit")
					.eq("name", fixtureName)
					.single()
			).data;
		} else {
			assert.equal(result.error?.code, undefined, "owner insert");
			deck = result.data;
			assert.equal(deck?.daily_study_limit, 20);
		}
	}
	assert.ok(deck);
	if (mode === "baseline" || mode === "fresh") seedStudyFixture(child.id, deck.id);
	await assertStudyFixture(child);
	const oldSave = await child.client
		.from("decks")
		.update({ daily_study_limit: 12 })
		.eq("id", deck.id)
		.eq("owner_user_id", child.id)
		.is("deleted_at", null)
		.select("id")
		.maybeSingle();
	if (mode === "baseline" && oldSave.error?.code === "42501") {
		console.log(
			"baseline: local default grants deny legacy update; expand explicitly restores the intended S-17 path"
		);
	} else if (mode === "baseline" || mode === "expand") {
		assert.equal(oldSave.error?.code, undefined, "legacy owner save");
		assert.equal(oldSave.data?.id, deck.id);
	}
	if (mode === "expand") {
		assert.equal((await rpc(child, "guardian_bootstrap")).enabled, false);
		assert.ok((await child.client.rpc("guardian_create_invite")).error);
		await rpc(child, "guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 12 });
	}
	if (mode !== "fresh" && mode !== "cutover") return;

	assert.ok(oldSave.error, "old direct writes are denied");
	const directClaims = (await child.client.auth.getClaims()).data?.claims;
	assert.ok(directClaims, "verified first-party claims");
	assert.deepEqual([directClaims.aud].flat(), ["authenticated"], "first-party audience");
	assert.equal(directClaims.client_id ?? null, null, "first-party token has no OAuth client");
	await rpc(child, "guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 12 });
	await expiresWhileWaiting(child, parent, "claim");
	await expiresWhileWaiting(child, parent, "confirm");
	console.log("invitation claims and confirmations expire while waiting for a database lock");
	await checkConfirmationAndReleaseOrders(child, parent, deck.id);
	await checkParentDeletionOrders(password);
	await rpc(child, "guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 12 });
	const { linkId: firstLink } = await pair(child, parent);
	const releaseArgs = { p_actor_id: parent.id, p_child_id: child.id, p_link_id: firstLink };
	assert.ok((await parent.client.rpc("guardian_release", releaseArgs)).error);
	const pauseInvite = await rpc(other, "guardian_create_invite");
	const pauseClaim = await rpc(parent, "guardian_claim_invite", { p_code: pauseInvite.code });
	const openChild = await signIn("paused-open-child", password);
	const unclaimed = await rpc(openChild, "guardian_create_invite");
	fixtureSql("UPDATE guardian_private.rollout SET enabled = false WHERE singleton");
	assert.ok((await other.client.rpc("guardian_create_invite")).error);
	assert.equal(
		(await parent.client.rpc("guardian_claim_invite", { p_code: unclaimed.code })).data,
		null
	);
	assert.deepEqual(
		(await rpc(openChild, "guardian_bootstrap")).pending.map(
			(entry: { status: string }) => entry.status
		),
		["open"]
	);
	assert.equal(
		(
			await other.client.rpc("guardian_confirm_invite", {
				p_invite_id: pauseInvite.inviteId,
				p_verification_code: pauseClaim.verificationCode,
			})
		).error?.code,
		"42501"
	);
	await rpc(other, "guardian_cancel_invite", { p_invite_id: pauseInvite.inviteId });
	await rpc(openChild, "guardian_cancel_invite", { p_invite_id: unclaimed.inviteId });
	assert.equal(
		(
			await rpc(parent, "guardian_list_child_decks", { p_child_id: child.id, p_link_id: firstLink })
		)[0].dailyStudyLimit,
		12
	);
	await rpc(parent, "guardian_set_child_limit", {
		p_child_id: child.id,
		p_link_id: firstLink,
		p_deck_id: deck.id,
		p_limit: 12,
	});
	assert.equal((await admin.rpc("guardian_release", releaseArgs)).error, null);
	fixtureSql("UPDATE guardian_private.rollout SET enabled = true WHERE singleton");
	assert.equal(
		(await rpc(child, "guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 12 }))
			.dailyStudyLimit,
		12
	);
	const { linkId } = await pair(child, parent);
	const target = { p_child_id: child.id, p_link_id: linkId };
	assert.notEqual(firstLink, linkId);
	assert.ok(
		(await parent.client.rpc("guardian_list_child_decks", { ...target, p_link_id: firstLink }))
			.error
	);
	const limit = { ...target, p_deck_id: deck.id, p_limit: 8 };
	assert.ok(
		(await child.client.rpc("guardian_set_own_limit", { p_deck_id: deck.id, p_limit: 100 })).error
	);
	assert.ok((await other.client.rpc("guardian_set_child_limit", limit)).error);
	assert.ok(
		(await parent.client.rpc("guardian_set_child_limit", { ...limit, p_limit: 101 })).error
	);
	assert.ok(
		(
			await child.client
				.from("decks")
				.insert({ owner_user_id: child.id, name: "Invalid default", daily_study_limit: 100 })
		).error
	);
	assert.deepEqual(await rpc(parent, "guardian_list_child_decks", target), [
		{ deckId: deck.id, name: fixtureName, dailyStudyLimit: 12 },
	]);
	assert.equal((await rpc(parent, "guardian_set_child_limit", limit)).dailyStudyLimit, 8);
	const createdWhileManaged = await child.client
		.from("decks")
		.insert({ owner_user_id: child.id, name: "Managed new deck" })
		.select("id,daily_study_limit")
		.single();
	assert.equal(createdWhileManaged.data?.daily_study_limit, 20);
	assert.ok(createdWhileManaged.data);
	assert.equal(
		(
			await child.client.rpc("delete_deck_with_closed_sessions", {
				p_deck_id: createdWhileManaged.data.id,
			})
		).error,
		null,
		"managed child retains the normal S-29 delete action"
	);
	assert.ok(
		(
			await parent.client.rpc("guardian_set_child_limit", {
				...target,
				p_deck_id: createdWhileManaged.data.id,
				p_limit: 5,
			})
		).error
	);
	const parentHistory = await parent.client
		.from("study_sessions")
		.select("id")
		.eq("id", studySessionId)
		.maybeSingle();
	assert.equal(parentHistory.data, null, "parent cannot read the child's study history");
	const oauth = await oauthClient(parent);
	assert.ok(
		(await oauth.client.rpc("guardian_list_child_decks", target)).error,
		"same parent OAuth token lacks guardian access"
	);
	const previewSecret = randomBytes(24).toString("hex");
	fixtureSql(`INSERT INTO s14_private.remote_mcp_runtime_config (key,value)
	  VALUES ('ai_preview_hmac_secret','${previewSecret}')
	  ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
	const mcp = createMcpToolServices({
		...oauth,
		previewSecret,
		nowSeconds: Math.floor(Date.now() / 1000),
		createReservationKey: randomUUID,
		createCorrelationId: randomUUID,
	});
	assert.ok(await mcp.createDeck({ name: "OAuth-owned local deck" }));
	const mcpDeck = await parent.client
		.from("decks")
		.select("id,daily_study_limit")
		.eq("name", "OAuth-owned local deck")
		.single();
	assert.equal(mcpDeck.data?.daily_study_limit, 20);
	assert.ok(mcpDeck.data?.id);
	const request = importRequest({ id: mcpDeck.data.id }, "川", "かわ");
	const preview = previewEnvelope.safeParse(await mcp.previewCardImport({ request }));
	assert.ok(preview.success, "MCP import preview on an existing deck");
	const { importRequestHash, previewToken, cardReservationKey } = preview.data.data;
	const committed = await mcp.commitCardImport({
		request,
		importRequestHash,
		previewToken,
		cardReservationKey,
		confirmedWarnings: true,
		idempotencyKey: randomUUID(),
	});
	assert.ok(
		typeof committed === "object" && committed && "ok" in committed && committed.ok === true,
		"MCP import commit"
	);
	await appImport(child.id, { id: deck.id }, "海", "うみ");
	await appImport(other.id, { create: { name: "First import local deck" } }, "山", "やま");
	const importedDeck = await other.client
		.from("decks")
		.select("daily_study_limit")
		.eq("name", "First import local deck")
		.single();
	assert.equal(importedDeck.data?.daily_study_limit, 20);
	const daily = await getDailyStudyStatusForActor(child.client, { userId: child.id });
	assert.equal(daily.contractVersion, 1);
	assert.equal(daily.state, "IN_PROGRESS");
	const saveFirstChild = await signIn("suspend-save-first-child", password);
	const saveFirstParent = await signIn("suspend-save-first-parent", password);
	const { data: saveFirstDeck } = await saveFirstChild.client
		.from("decks")
		.insert({ owner_user_id: saveFirstChild.id, name: "Save before suspension" })
		.select("id")
		.single();
	assert.ok(saveFirstDeck);
	const saveFirstCard = randomUUID();
	const saveFirstSession = randomUUID();
	seedStudyFixture(saveFirstChild.id, saveFirstDeck.id, saveFirstCard, saveFirstSession);
	const { linkId: saveFirstLink } = await pair(saveFirstChild, saveFirstParent);

	fixtureSql("UPDATE guardian_private.rollout SET enabled = false WHERE singleton");
	await checkParentSaveAndSuspendOrder(child, parent, deck.id, linkId, 8, false);
	assert.ok((await parent.client.rpc("guardian_list_child_decks", target)).error);
	assert.ok((await child.client.rpc("guardian_create_invite")).error);
	await assertStudyFixture(child);
	assert.ok((await admin.rpc("guardian_release", { p_actor_id: parent.id, ...target })).error);
	await checkParentSaveAndSuspendOrder(
		saveFirstChild,
		saveFirstParent,
		saveFirstDeck.id,
		saveFirstLink,
		20,
		true
	);
	await assertStudyFixture(saveFirstChild, saveFirstCard, saveFirstSession);
	console.log("ordered parent save/child suspension: both commit orders verified");

	fixtureSql("UPDATE guardian_private.rollout SET enabled = true WHERE singleton");
	const { linkId: otherLink } = await pair(other, parent);
	const otherTarget = { p_child_id: other.id, p_link_id: otherLink };
	const otherDecks = await rpc(parent, "guardian_list_child_decks", otherTarget);
	assert.equal(otherDecks.length, 1);
	assert.equal(
		(await admin.auth.admin.deleteUser(parent.id)).error,
		null,
		"remove only the local fixture parent"
	);
	assert.ok((await parent.client.rpc("guardian_list_child_decks", otherTarget)).error);
	assert.equal((await rpc(other, "guardian_bootstrap")).self.status, "suspended");
	assert.ok(
		(
			await other.client.rpc("guardian_set_own_limit", {
				p_deck_id: otherDecks[0].deckId,
				p_limit: 1,
			})
		).error
	);
	assert.equal(
		(
			await other.client
				.from("decks")
				.select("daily_study_limit")
				.eq("id", otherDecks[0].deckId)
				.single()
		).data?.daily_study_limit,
		20
	);
}

await main();
console.log(`guardian local gate: ${mode} passed`);
