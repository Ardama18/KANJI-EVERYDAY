import { GuardianSettings } from "@/components/guardian/GuardianSettings";
import { guardianSettingsAvailable } from "@/lib/guardian/contracts";
import { getGuardianBootstrap, listGuardianChildDecks } from "@/lib/guardian/server";
import Link from "next/link";

export default async function GuardianPage({ searchParams }: { searchParams: { child?: string } }) {
	const settings = await getGuardianBootstrap();
	const selected = settings?.children.find((child) => child.childId === searchParams.child);
	const decks = selected ? await listGuardianChildDecks(selected.childId, selected.linkId) : null;
	return (
		<main className="mx-auto max-w-xl px-4 py-6">
			<Link href="/decks" className="inline-flex min-h-12 items-center">
				デッキ一覧へ
			</Link>
			<h1 className="text-2xl font-bold">保護者設定</h1>
			{settings && guardianSettingsAvailable(settings) ? (
				<GuardianSettings settings={settings} selected={selected} decks={decks} />
			) : (
				<p>保護者設定を利用できません。</p>
			)}
		</main>
	);
}
