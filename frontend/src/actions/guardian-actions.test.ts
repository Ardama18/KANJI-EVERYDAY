import { GUARDIAN_IDLE } from "@/lib/guardian/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getUser: vi.fn(),
	getClaims: vi.fn(),
	rpc: vi.fn(),
	privilegedRpc: vi.fn(),
	signIn: vi.fn(),
	signOut: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
	createServerClient: () => ({
		auth: { getUser: mocks.getUser, getClaims: mocks.getClaims },
		rpc: mocks.rpc,
	}),
	createServiceRoleClient: () => ({ rpc: mocks.privilegedRpc }),
}));
vi.mock("@/lib/env", () => ({
	getPublicEnvConfig: () => ({ supabaseUrl: "http://127.0.0.1:1", supabaseAnonKey: "test" }),
}));
vi.mock("@supabase/supabase-js", () => ({
	createClient: () => ({ auth: { signInWithPassword: mocks.signIn, signOut: mocks.signOut } }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { releaseGuardianLink, saveGuardianDeckLimit } from "./guardian-actions";

const childId = "de000001-0000-4000-8000-000000000001";
const linkId = "de000002-0000-4000-8000-000000000002";
const deckId = "de000003-0000-4000-8000-000000000003";
const parent = { id: "de000004-0000-4000-8000-000000000004", email: "person@example.test" };

const form = () => {
	const data = new FormData();
	for (const [key, value] of Object.entries({
		childId,
		linkId,
		deckId,
		dailyStudyLimit: "20",
		password: "fixture password",
		actorId: childId,
	})) {
		data.set(key, value);
	}
	return data;
};

describe("guardian actions", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.getUser.mockResolvedValue({ data: { user: parent }, error: null });
		mocks.getClaims.mockResolvedValue({
			data: { claims: { sub: parent.id, role: "authenticated", aud: "authenticated" } },
			error: null,
		});
		mocks.signIn.mockResolvedValue({ data: { user: parent }, error: null });
		mocks.signOut.mockResolvedValue({ error: null });
		mocks.privilegedRpc.mockResolvedValue({ data: { linkId }, error: null });
	});

	it("uses the authenticated client for a parent update and rejects a denied RPC", async () => {
		mocks.rpc.mockResolvedValue({ data: null, error: { message: "private DB detail" } });
		const result = await saveGuardianDeckLimit(GUARDIAN_IDLE, form());
		expect(mocks.rpc).toHaveBeenCalledWith("guardian_set_child_limit", {
			p_child_id: childId,
			p_link_id: linkId,
			p_deck_id: deckId,
			p_limit: 20,
		});
		expect(result.status).toBe("error");
		expect(result).not.toHaveProperty("message", "private DB detail");
		expect(mocks.privilegedRpc).not.toHaveBeenCalled();
	});

	it("rejects an update without a signed-in user", async () => {
		mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
		expect((await saveGuardianDeckLimit(GUARDIAN_IDLE, form())).status).toBe("error");
		expect(mocks.rpc).not.toHaveBeenCalled();
	});

	it("reports an uncertain outcome if the request may have committed before losing its response", async () => {
		mocks.rpc.mockResolvedValue({ data: null, error: { message: "connection lost" }, status: 0 });
		expect((await saveGuardianDeckLimit(GUARDIAN_IDLE, form())).status).toBe("uncertain");
	});

	it("takes the actor from the reauthenticated session and closes only the temporary session", async () => {
		expect((await releaseGuardianLink(GUARDIAN_IDLE, form())).status).toBe("success");
		expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
		expect(mocks.privilegedRpc).toHaveBeenCalledWith("guardian_release", {
			p_actor_id: parent.id,
			p_child_id: childId,
			p_link_id: linkId,
		});
	});

	it("accepts the single-audience array issued by local asymmetric Auth", async () => {
		mocks.getClaims.mockResolvedValue({
			data: { claims: { sub: parent.id, role: "authenticated", aud: ["authenticated"] } },
			error: null,
		});
		expect((await releaseGuardianLink(GUARDIAN_IDLE, form())).status).toBe("success");
	});

	it("rejects a different account at password confirmation", async () => {
		mocks.signIn.mockResolvedValue({ data: { user: { id: childId } }, error: null });
		expect((await releaseGuardianLink(GUARDIAN_IDLE, form())).status).toBe("error");
		expect(mocks.privilegedRpc).not.toHaveBeenCalled();
	});

	it("rejects a third-party OAuth session before password confirmation", async () => {
		mocks.getClaims.mockResolvedValue({
			data: {
				claims: {
					sub: parent.id,
					aud: "authenticated",
					role: "authenticated",
					client_id: "oauth-client",
				},
			},
			error: null,
		});
		expect((await releaseGuardianLink(GUARDIAN_IDLE, form())).status).toBe("error");
		expect(mocks.signIn).not.toHaveBeenCalled();
		expect(mocks.privilegedRpc).not.toHaveBeenCalled();
	});
});
