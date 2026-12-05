import type { GuardianBootstrap } from "@/lib/guardian/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { GuardianSettings } from "./GuardianSettings";

vi.mock("react-dom", () => ({
	useFormState: (_action: unknown, state: unknown) => [state, "/fixture"],
	useFormStatus: () => ({ pending: false }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const first = { childId: "child-a", linkId: "link-a", label: "学習者A" };
const second = { childId: "child-b", linkId: "link-b", label: "学習者B" };
const settings: GuardianBootstrap = {
	enabled: true,
	canInvite: false,
	self: { status: "unmanaged", linkId: null },
	children: [first, second],
	pending: [],
};

it("only renders controls for the selected child and deck", () => {
	const html = renderToStaticMarkup(
		<GuardianSettings
			settings={settings}
			selected={second}
			decks={[{ deckId: "deck-b", name: "漢字", dailyStudyLimit: 12 }]}
		/>
	);
	expect(html).toContain("学習者Bの学習設定");
	expect(html).toContain('name="linkId" value="link-b"');
	expect(html).not.toContain('name="linkId" value="link-a"');
	expect(html).toMatch(/name="dailyStudyLimit"[^>]*value="12"/u);
});

it("keeps a suspended learner read-only without invitation or release controls", () => {
	const html = renderToStaticMarkup(
		<GuardianSettings
			settings={{ ...settings, self: { status: "suspended", linkId: "link-c" }, children: [] }}
			selected={undefined}
			decks={null}
		/>
	);
	expect(html).toContain("現在の上限で学習を続けられます");
	expect(html).not.toContain("招待コードを発行");
	expect(html).not.toContain("再認証して管理を終了");
});
