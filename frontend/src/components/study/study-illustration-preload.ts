import { getImageProps } from "next/image";

export const STUDY_ILLUSTRATION_SIZE = {
	width: 512,
	height: 512,
	sizes: "(max-width: 768px) 280px, 280px",
} as const;

export type StudyIllustrationPreload = {
	url: string;
	reuseUntil: number;
	image: HTMLImageElement;
};

export async function preloadStudyIllustration(
	sessionId: string,
	cardId: string,
	signal: AbortSignal
): Promise<StudyIllustrationPreload | null> {
	const query = new URLSearchParams({ sessionId, cardId });
	const requestedAt = Date.now();
	const response = await fetch(`/api/study/illustration-preload?${query}`, { signal });
	if (response.status !== 200) {
		return null;
	}

	const { url, expiresInSeconds } = await response.json();
	// Use the request start and leave time for mounting and fetching the image after reveal.
	const reuseUntil = requestedAt + (expiresInSeconds - 60) * 1000;
	if (signal.aborted || Date.now() >= reuseUntil) {
		return null;
	}

	const { props } = getImageProps({ src: url, alt: "", ...STUDY_ILLUSTRATION_SIZE });
	const image = new window.Image();
	image.fetchPriority = "low";
	image.sizes = props.sizes ?? "";
	image.srcset = props.srcSet ?? "";
	image.src = props.src;
	return { url, reuseUntil, image };
}

export function reusableStudyIllustrationUrl(
	preload: StudyIllustrationPreload | null,
	revealedUrl: string | null
): string | null {
	if (
		!preload ||
		!revealedUrl ||
		Date.now() >= preload.reuseUntil ||
		(preload.image.complete && preload.image.naturalWidth === 0)
	) {
		return null;
	}

	try {
		const prefetched = new URL(preload.url);
		const revealed = new URL(revealedUrl);
		prefetched.searchParams.delete("token");
		revealed.searchParams.delete("token");
		return prefetched.href === revealed.href ? preload.url : null;
	} catch {
		return null;
	}
}
