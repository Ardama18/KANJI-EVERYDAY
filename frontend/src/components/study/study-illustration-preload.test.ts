import { describe, expect, it } from "vitest";

import {
	type StudyIllustrationPreload,
	reusableStudyIllustrationUrl,
} from "./study-illustration-preload";

const url = "https://example.supabase.co/storage/v1/object/sign/illustrations/user/ready.png";
const earlyUrl = `${url}?token=early`;
const revealedUrl = `${url}?token=revealed`;

const createPreload = (
	image: Pick<HTMLImageElement, "complete" | "naturalWidth">
): StudyIllustrationPreload => ({
	url: earlyUrl,
	reuseUntil: Date.now() + 60_000,
	image: image as HTMLImageElement,
});

describe("reusableStudyIllustrationUrl", () => {
	it.each([
		{ complete: true, naturalWidth: 512 },
		{ complete: false, naturalWidth: 0 },
	])("同じ画像なら読込済み・読込中ともに先読みURLを再利用する", (image) => {
		expect(reusableStudyIllustrationUrl(createPreload(image), revealedUrl)).toBe(earlyUrl);
	});

	it("裏面が別の画像を指すか非表示の場合は先読みURLを使わない", () => {
		const preload = createPreload({ complete: true, naturalWidth: 512 });
		expect(
			reusableStudyIllustrationUrl(preload, revealedUrl.replace("ready.png", "new.png"))
		).toBeNull();
		expect(reusableStudyIllustrationUrl(preload, null)).toBeNull();
	});

	it("期限切れ・読込失敗の場合は先読みURLを使わない", () => {
		const loaded = createPreload({ complete: true, naturalWidth: 512 });
		const failed = createPreload({ complete: true, naturalWidth: 0 });
		expect(
			reusableStudyIllustrationUrl({ ...loaded, reuseUntil: Date.now() }, revealedUrl)
		).toBeNull();
		expect(reusableStudyIllustrationUrl(failed, revealedUrl)).toBeNull();
	});
});
