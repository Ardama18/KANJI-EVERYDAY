import { createServerClient } from "@/lib/supabase/server";
import { guardianBootstrap, guardianDecks } from "./contracts";

export async function getGuardianBootstrap() {
	const client = createServerClient();
	const { data, error } = await client.rpc("guardian_bootstrap");
	return error ? null : (guardianBootstrap.safeParse(data).data ?? null);
}

export async function listGuardianChildDecks(childId: string, linkId: string) {
	const client = createServerClient();
	const { data, error } = await client.rpc("guardian_list_child_decks", {
		p_child_id: childId,
		p_link_id: linkId,
	});
	return error ? null : (guardianDecks.safeParse(data).data ?? null);
}
