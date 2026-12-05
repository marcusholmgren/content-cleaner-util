import { clampToWordBoundaries, isTypeEnabled } from './Engine';
import type { EntityType, RedactionEntity, ScanConfig } from './types';

/**
 * Support for the optional Piiranha model (`onnx-community/piiranha-v1-detect-personal-information-ONNX`).
 *
 * In its 8-bit build the model was reliable for phone numbers and partly for street addresses, but
 * missed names and emails and over-extends USERNAME, so only those two classes are used here.
 * Everything else is left to the regex engine and the BERT NER model.
 *
 * transformers.js' token-classification pipeline returns no character offsets, and Piiranha uses
 * SentencePiece (no `##` markers), so tokens are aligned back to the text sequentially.
 */

export const PII_MODEL_ID = 'onnx-community/piiranha-v1-detect-personal-information-ONNX';
/** Piiranha was trained with a 256-token context. */
export const PII_MAX_TOKENS = 256;

export type PiiClass = 'PHONE' | 'ADDRESS';

const LABEL_TO_CLASS: Record<string, PiiClass> = {
	TELEPHONENUM: 'PHONE',
	STREET: 'ADDRESS',
	BUILDINGNUM: 'ADDRESS',
	ZIPCODE: 'ADDRESS'
};

/** Characters allowed between two tokens of the same entity. */
const GAP_BY_CLASS: Record<PiiClass, RegExp> = {
	PHONE: /^[ \t]*$/,
	ADDRESS: /^[ \t]*,?[ \t]*$/
};

const MIN_TOKEN_SCORE = 0.5;
const MIN_SPAN_SCORE = 0.6;

export interface PiiToken {
	/** Model label, e.g. `I-TELEPHONENUM` or `O`. */
	label: string;
	score: number;
	/** The token's text with SentencePiece's leading `▁` already removed (`''` for special/blank tokens). */
	text: string;
}

/** Trims punctuation that tokens drag along, such as the `.` in `67.` or the `,` in `12,`. */
function trimEdges(text: string, start: number, end: number): { start: number; end: number } {
	let s = start;
	let e = end;
	while (e > s && /[\s.,;:!?)]/.test(text[e - 1])) e--;
	while (s < e && /\s/.test(text[s])) s++;
	return { start: s, end: e };
}

/**
 * Convert per-token model output for one chunk into entities with absolute offsets.
 * `chunkOffset` is where `chunkText` begins inside `fullText`.
 */
export function alignPiiTokens(
	tokens: PiiToken[],
	chunkText: string,
	chunkOffset: number,
	fullText: string,
	config?: Partial<ScanConfig>
): RedactionEntity[] {
	interface Placed {
		cls: PiiClass | null;
		start: number;
		end: number;
		score: number;
	}

	const placed: Placed[] = [];
	let cursor = 0;

	for (const token of tokens) {
		if (!token.text) continue;
		const found = chunkText.indexOf(token.text, cursor);
		// Pieces appear in order, so only whitespace may separate a piece from the previous one.
		if (found === -1 || !/^\s*$/.test(chunkText.slice(cursor, found))) continue;

		const cls = LABEL_TO_CLASS[token.label.replace(/^[BI]-/, '')] ?? null;
		placed.push({
			cls: cls && token.score >= MIN_TOKEN_SCORE ? cls : null,
			start: found,
			end: found + token.text.length,
			score: token.score
		});
		cursor = found + token.text.length;
	}

	const spans: Array<{ cls: PiiClass; start: number; end: number; scores: number[] }> = [];
	let open: (typeof spans)[number] | null = null;
	let lastEnd = 0;

	for (const tok of placed) {
		if (!tok.cls) {
			open = null;
			lastEnd = tok.end;
			continue;
		}
		const gap = chunkText.slice(lastEnd, tok.start);
		// A trailing comma/semicolon inside a phone token ends that number (`0701…, 0702…` is two).
		const endsList =
			tok.cls === 'PHONE' && open !== null && /[,;]$/.test(chunkText.slice(open.start, open.end));
		if (open && open.cls === tok.cls && !endsList && GAP_BY_CLASS[tok.cls].test(gap)) {
			open.end = tok.end;
			open.scores.push(tok.score);
		} else {
			open = { cls: tok.cls, start: tok.start, end: tok.end, scores: [tok.score] };
			spans.push(open);
		}
		lastEnd = tok.end;
	}

	const results: RedactionEntity[] = [];
	for (const span of spans) {
		const avg = span.scores.reduce((a, b) => a + b, 0) / span.scores.length;
		if (avg < MIN_SPAN_SCORE) continue;

		const trimmed = trimEdges(fullText, chunkOffset + span.start, chunkOffset + span.end);
		const clamped = clampToWordBoundaries(fullText, trimmed.start, trimmed.end);
		const final = trimEdges(fullText, clamped.start, clamped.end);
		if (final.end <= final.start) continue;
		// The word-boundary clamp drops the `+` of international numbers; put it back.
		if (span.cls === 'PHONE' && fullText[final.start - 1] === '+') final.start--;

		const type: EntityType = span.cls;
		if (!isTypeEnabled(type, config?.enabledTypes)) continue;

		results.push({
			type,
			start: final.start,
			end: final.end,
			source: 'NER',
			confidence: Number(avg.toFixed(4)),
			redacted: true
		});
	}
	return results;
}
