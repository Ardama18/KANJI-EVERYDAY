import { z } from "zod";

export const guardianId = z.uuid();
const link = z.object({ childId: guardianId, linkId: guardianId, label: z.string() });
export const guardianBootstrap = z.object({
	enabled: z.boolean(),
	canInvite: z.boolean(),
	self: z.object({
		status: z.enum(["unmanaged", "managed", "suspended"]),
		linkId: guardianId.nullable(),
	}),
	children: z.array(link),
	pending: z.array(
		z.object({
			inviteId: guardianId,
			status: z.enum(["open", "confirm", "waiting"]),
			expiresAt: z.string(),
			verificationCode: z.string().nullable(),
		})
	),
});
export const guardianDecks = z.array(
	z.object({
		deckId: guardianId,
		name: z.string(),
		dailyStudyLimit: z.number().int().min(1).max(100),
	})
);
export const guardianInvite = z.object({
	inviteId: guardianId,
	code: z.string(),
	expiresAt: z.string(),
});
export type GuardianBootstrap = z.infer<typeof guardianBootstrap>;
export type GuardianDecks = z.infer<typeof guardianDecks>;

export type GuardianActionState =
	| { status: "idle" }
	| { status: "error"; message: string }
	| { status: "success"; message: string; invite?: z.infer<typeof guardianInvite> };

export const GUARDIAN_IDLE: GuardianActionState = { status: "idle" };
