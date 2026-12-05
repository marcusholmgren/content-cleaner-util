import type { RedactionEntity } from './types';

/**
 * Manual redactions: the user selects text and gives it a label. Every occurrence of that exact
 * phrase is then redacted for the rest of the session, overriding automatic detections.
 * Kept in memory only, since the phrases are usually the very PII being removed.
 */

export interface ManualRedaction {
	id: string;
	/** The exact phrase to redact (case-sensitive). */
	value: string;
	/** Normalized label without brackets, e.g. `CUSTOMER`. */
	label: string;
}

export const DEFAULT_MANUAL_LABEL = 'REDACTED';

/** Labels offered as suggestions in the UI. Any other label can be typed. */
export const COMMON_MANUAL_LABELS = [
	'REDACTED',
	'NAME',
	'CUSTOMER',
	'ORG',
	'PROJECT',
	'EMAIL',
	'PHONE',
	'ADDRESS',
	'ID',
	'NUMBER',
	'SECRET',
	'URL'
];

const MAX_LABEL_LENGTH = 30;

/**
 * Turns user input into a safe placeholder label: uppercase ASCII letters, digits and `_`
 * (`Företag nr` -> `FORETAG_NR`). Brackets typed by the user are ignored. Empty -> `REDACTED`.
 */
export function normalizeManualLabel(raw: string): string {
	const label = raw
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, MAX_LABEL_LENGTH)
		.replace(/_+$/, '');
	return label || DEFAULT_MANUAL_LABEL;
}

/** Guesses a sensible default label for the selected text. */
export function suggestManualLabel(value: string): string {
	const v = value.trim();
	if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'EMAIL';
	if (/^https?:\/\/\S+$/i.test(v)) return 'URL';

	const digits = v.replace(/\D/g, '').length;
	if (/^\+?[\d\s\-().]+$/.test(v) && digits > 0) {
		return /^(\+|0)/.test(v) && digits >= 7 && digits <= 15 ? 'PHONE' : 'NUMBER';
	}
	if (/^\p{Lu}[\p{L}'’-]*(\s+\p{Lu}[\p{L}'’-]*){0,3}$/u.test(v)) return 'NAME';
	return DEFAULT_MANUAL_LABEL;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Finds every occurrence of each manual phrase. A phrase that starts or ends with a letter/digit only
 * matches whole words, so redacting `Erik` leaves `Eriksson` alone. Longer phrases win overlaps.
 */
export function findManualMatches(text: string, redactions: ManualRedaction[]): RedactionEntity[] {
	if (!text || redactions.length === 0) return [];

	const taken: RedactionEntity[] = [];
	const ordered = [...redactions].sort((a, b) => b.value.length - a.value.length);

	for (const r of ordered) {
		if (!r.value) continue;
		const needsStartBoundary = WORD_CHAR.test(r.value[0]);
		const needsEndBoundary = WORD_CHAR.test(r.value[r.value.length - 1]);

		let from = 0;
		while (from <= text.length - r.value.length) {
			const start = text.indexOf(r.value, from);
			if (start === -1) break;
			const end = start + r.value.length;
			from = start + 1;

			if (needsStartBoundary && start > 0 && WORD_CHAR.test(text[start - 1])) continue;
			if (needsEndBoundary && end < text.length && WORD_CHAR.test(text[end])) continue;
			if (taken.some((e) => start < e.end && end > e.start)) continue;

			taken.push({
				type: 'MANUAL',
				source: 'MANUAL',
				start,
				end,
				confidence: 1,
				redacted: true,
				label: r.label,
				ruleId: r.id
			});
			from = end;
		}
	}

	return taken.sort((a, b) => a.start - b.start);
}

/** Manual redactions take precedence: automatic detections that overlap one are dropped. */
export function mergeManualEntities(
	detected: RedactionEntity[],
	manual: RedactionEntity[]
): RedactionEntity[] {
	const kept = detected.filter(
		(e) => e.source !== 'MANUAL' && !manual.some((m) => e.start < m.end && e.end > m.start)
	);
	return [...kept, ...manual].sort((a, b) => a.start - b.start || b.end - a.end);
}
