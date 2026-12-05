import { getStudyIllustrationPreload } from "@/actions/session-actions";
import { z } from "zod";

export const dynamic = "force-dynamic";

const querySchema = z.object({ sessionId: z.uuid(), cardId: z.uuid() });
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request): Promise<Response> {
	const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
	if (!query.success) {
		return new Response(null, { status: 400, headers });
	}

	try {
		const { sessionId, cardId } = query.data;
		const preload = await getStudyIllustrationPreload(sessionId, cardId);
		return preload
			? Response.json(preload, { headers })
			: new Response(null, { status: 204, headers });
	} catch {
		return new Response(null, { status: 204, headers });
	}
}
