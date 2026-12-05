"use client";

import {
	type CardBackData,
	type CardFrontData,
	type StudySessionState,
	type StudySummary,
	rateCard,
	revealCard,
} from "@/actions/session-actions";
import type { Rating } from "@/lib/srs/types";
import { useEffect, useRef, useState } from "react";

import { CardBack } from "./CardBack";
import { CardFront } from "./CardFront";
import { SessionComplete } from "./SessionComplete";
import {
	type StudyIllustrationPreload,
	preloadStudyIllustration,
	reusableStudyIllustrationUrl,
} from "./study-illustration-preload";

type StudyClientProps = {
	deckId: string;
	deckName: string;
	initialState: StudySessionState;
};

type StudyState =
	| { phase: "front"; card: CardFrontData }
	| {
			phase: "back";
			card: CardFrontData;
			backData: CardBackData;
			preloadedIllustrationUrl?: string | null;
	  }
	| { phase: "complete"; summary: StudySummary };

const toInitialStudyState = (initialState: StudySessionState): StudyState => {
	switch (initialState.phase) {
		case "front":
			return { phase: "front", card: initialState.card };
		case "back":
			return { phase: "back", card: initialState.card, backData: initialState.backData };
		case "complete":
			return { phase: "complete", summary: initialState.summary };
	}
};

export function StudyClient({ deckId, deckName, initialState }: StudyClientProps) {
	const [state, setState] = useState<StudyState>(toInitialStudyState(initialState));
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const actionInFlight = useRef(false);
	const preloadedIllustration = useRef<{
		card: CardFrontData;
		value: StudyIllustrationPreload;
	} | null>(null);
	const preloadCard = state.phase === "front" ? state.card : null;

	useEffect(() => {
		if (!preloadCard) {
			return;
		}

		const controller = new AbortController();
		void preloadStudyIllustration(preloadCard.sessionId, preloadCard.cardId, controller.signal)
			.then((value) => {
				if (value && !controller.signal.aborted) {
					preloadedIllustration.current = { card: preloadCard, value };
				}
			})
			.catch(() => {
				// The regular reveal response still supplies the illustration.
			});

		return () => {
			controller.abort();
			preloadedIllustration.current = null;
		};
	}, [preloadCard]);

	const runStudyAction = async (action: () => Promise<void>, failureMessage: string) => {
		// Lock immediately so repeated clicks in the same render can only submit once.
		if (actionInFlight.current) {
			return;
		}

		actionInFlight.current = true;
		setIsSubmitting(true);
		setErrorMessage(null);

		try {
			await action();
		} catch {
			setErrorMessage(failureMessage);
		} finally {
			actionInFlight.current = false;
			setIsSubmitting(false);
		}
	};

	const handleReveal = () => {
		if (state.phase !== "front") {
			return;
		}

		const currentCard = state.card;
		void runStudyAction(async () => {
			const backData = await revealCard(currentCard.sessionId);
			const preload = preloadedIllustration.current;
			setState({
				phase: "back",
				card: currentCard,
				backData,
				preloadedIllustrationUrl:
					preload?.card === currentCard && backData.cardId === currentCard.cardId
						? reusableStudyIllustrationUrl(preload.value, backData.illustrationUrl)
						: null,
			});
		}, "答えの表示に失敗しました。もう一度ためしてください。");
	};

	const handleRate = (rating: Rating) => {
		if (state.phase !== "back") {
			return;
		}

		const currentCard = state.card;
		void runStudyAction(async () => {
			const result = await rateCard(currentCard.sessionId, rating);
			if (result.nextCard) {
				setState({ phase: "front", card: result.nextCard });
				return;
			}

			setState({
				phase: "complete",
				summary: result.summary ?? {
					message: "今日の学習おわり！",
					studiedUniqueCards: currentCard.progress.total,
				},
			});
		}, "評価の保存に失敗しました。もう一度ためしてください。");
	};

	const currentSessionId = state.phase === "complete" ? null : state.card.sessionId;

	return (
		<main className="mx-auto w-full max-w-lg px-4 py-2" aria-busy={isSubmitting}>
			{errorMessage ? (
				<div className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
					{errorMessage}
				</div>
			) : null}

			{state.phase === "front" ? (
				<CardFront
					card={state.card}
					deckId={deckId}
					deckName={deckName}
					disabled={isSubmitting}
					onReveal={handleReveal}
				/>
			) : null}

			{state.phase === "back" ? (
				<CardBack
					card={state.card}
					backData={state.backData}
					preloadedIllustrationUrl={state.preloadedIllustrationUrl}
					deckId={deckId}
					deckName={deckName}
					disabled={isSubmitting}
					onRate={handleRate}
				/>
			) : null}

			{state.phase === "complete" ? (
				<SessionComplete deckName={deckName} summary={state.summary} />
			) : null}

			{currentSessionId ? (
				<p className="sr-only" data-session-id={currentSessionId}>
					session
				</p>
			) : null}
		</main>
	);
}
