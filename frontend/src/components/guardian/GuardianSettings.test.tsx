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
	expect(html).toContain("取得済みの保存値");
	expect(html).toContain("入力値（未保存）");
	expect(html).toMatch(
		/<a[^>]*href="\/guardian\?child=child-b"[^>]*>保存値を再取得して入力を戻す<\/a>/u
	);
});

it("keeps existing guardian controls available while new links are paused", () => {
	const html = renderToStaticMarkup(
		<GuardianSettings
			settings={{ ...settings, enabled: false, canInvite: false }}
			selected={second}
			decks={[{ deckId: "deck-b", name: "漢字", dailyStudyLimit: 12 }]}
		/>
	);
	expect(html).toContain("一日最大枚数を保存");
	expect(html).toContain("再認証して管理を終了");
	expect(html).not.toContain("連携を申請");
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
