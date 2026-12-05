import type { EntityType, RedactionEntity } from './types';

/**
 * Pseudonymization: replaces each distinct sensitive value with a stable, numbered
 * placeholder (`[PERSON_1]`, `[ORG_2]`, ...) and keeps a local mapping so that text
 * containing those placeholders (e.g. an LLM reply) can be restored to the originals.
 *
 * The mapping never leaves the browser and is held in memory only.
 */

export type LabelMode = 'GENERIC' | 'NUMBERED';

export const PSEUDONYM_PREFIXES: Record<EntityType, string> = {
	PER: 'PERSON',
	AMBIGUOUS_PER: 'PERSON',
	ORG: 'ORG',
	AMBIGUOUS_ORG: 'ORG',
	LOC: 'LOC',
	EMAIL: 'EMAIL',
	TOKEN: 'TOKEN',
	SUSPECTED_TOKEN: 'TOKEN',
	IP: 'IP',
	CREDIT_CARD: 'CARD',
	SSN: 'SSN',
	PHONE: 'PHONE',
	ADDRESS: 'ADDRESS',
	CUSTOM_RULE: 'CUSTOM',
	MANUAL: 'REDACTED'
};

const KNOWN_PREFIXES = [...new Set(Object.values(PSEUDONYM_PREFIXES))];

export interface PseudonymEntry {
	placeholder: string;
	original: string;
	prefix: string;
}

export interface PseudonymMap {
	/** `${prefix}|${normalizedValue}` -> placeholder */
	byKey: Record<string, string>;
	/** placeholder -> entry (first-seen surface form of the original) */
	byPlaceholder: Record<string, PseudonymEntry>;
	/** prefix -> last number handed out */
	counters: Record<string, number>;
}

export function createPseudonymMap(): PseudonymMap {
	return { byKey: {}, byPlaceholder: {}, counters: {} };
}

/** Types whose values are case-sensitive and must be compared exactly. */
const CASE_SENSITIVE_TYPES = new Set<EntityType>(['TOKEN', 'SUSPECTED_TOKEN']);
/** Types where separators are cosmetic (`8112189876` == `811218-9876`). */
const DIGITS_ONLY_TYPES = new Set<EntityType>(['CREDIT_CARD', 'SSN', 'PHONE']);

export function normalizeEntityValue(value: string, type: EntityType): string {
	if (DIGITS_ONLY_TYPES.has(type)) {
		const digits = value.replace(/\D/g, '');
		if (digits) return digits;
	}
	const collapsed = value.trim().replace(/\s+/g, ' ');
	return CASE_SENSITIVE_TYPES.has(type) ? collapsed : collapsed.toLowerCase();
}

/** Manual redactions use their own label as the prefix (`[CUSTOMER_1]`). */
function prefixOf(entity: RedactionEntity): string {
	return entity.label || (PSEUDONYM_PREFIXES[entity.type] ?? entity.type);
}

function entityKey(entity: RedactionEntity, original: string): string {
	return `${prefixOf(entity)}|${normalizeEntityValue(original, entity.type)}`;
}

function isValidSpan(text: string, entity: RedactionEntity): boolean {
	return (
		Number.isFinite(entity.start) &&
		Number.isFinite(entity.end) &&
		entity.start >= 0 &&
		entity.end > entity.start &&
		entity.end <= text.length
	);
}

/**
 * Returns a new map with a placeholder assigned to every redacted entity that does not have one yet.
 * Existing assignments are never changed, so placeholders stay stable while the user edits text.
 * Numbers are handed out in text order.
 */
export function assignPseudonyms(
	text: string,
	entities: RedactionEntity[],
	map: PseudonymMap
): PseudonymMap {
	let next: PseudonymMap | null = null;
	const sorted = [...entities].sort((a, b) => a.start - b.start);

	for (const entity of sorted) {
		if (entity.redacted === false || !isValidSpan(text, entity)) continue;
		const original = text.slice(entity.start, entity.end);
		const key = entityKey(entity, original);
		if (!normalizeEntityValue(original, entity.type)) continue;

		const current: PseudonymMap = next ?? map;
		if (current.byKey[key]) continue;

		if (!next) {
			next = {
				byKey: { ...map.byKey },
				byPlaceholder: { ...map.byPlaceholder },
				counters: { ...map.counters }
			};
		}

		const prefix = prefixOf(entity);
		const n = (next.counters[prefix] ?? 0) + 1;
		const placeholder = `[${prefix}_${n}]`;
		next.counters[prefix] = n;
		next.byKey[key] = placeholder;
		next.byPlaceholder[placeholder] = { placeholder, original, prefix };
	}

	return next ?? map;
}

/** Looks up the placeholder for an entity, or `null` if none has been assigned. */
export function lookupPseudonym(
	map: PseudonymMap,
	entity: RedactionEntity,
	original: string
): string | null {
	return map.byKey[entityKey(entity, original)] ?? null;
}

export function listPseudonyms(map: PseudonymMap): PseudonymEntry[] {
	return Object.values(map.byPlaceholder).sort((a, b) => {
		if (a.prefix !== b.prefix) return a.prefix.localeCompare(b.prefix);
		return placeholderNumber(a.placeholder) - placeholderNumber(b.placeholder);
	});
}

function placeholderNumber(placeholder: string): number {
	const match = /_(\d+)\]$/.exec(placeholder);
	return match ? Number(match[1]) : 0;
}

export interface RestoreResult {
	text: string;
	restoredCount: number;
	/** Placeholder-looking tokens with no entry in the map (e.g. invented by the LLM). */
	unknownPlaceholders: string[];
}

/**
 * Builds the placeholder matcher. Matches `[PERSON_1]` and, because LLMs sometimes drop the
 * brackets, a bare `PERSON_1` as a whole word. Matching is case-insensitive (`[Person_1]`).
 */
function buildPlaceholderRegex(map: PseudonymMap): RegExp {
	// Built-in prefixes plus custom labels from manual redactions; longest first so `ID_2` beats `ID`.
	const all = new Set([
		...KNOWN_PREFIXES,
		...Object.values(map.byPlaceholder).map((e) => e.prefix)
	]);
	const prefixes = [...all]
		.sort((a, b) => b.length - a.length)
		.map(escapeRegExp)
		.join('|');
	return new RegExp(`\\[\\s*(${prefixes})_(\\d+)\\s*\\]|\\b(${prefixes})_(\\d+)\\b`, 'gi');
}

/** Replaces placeholders in `text` with the original values from `map`. Runs fully locally. */
export function restorePseudonyms(text: string, map: PseudonymMap): RestoreResult {
	if (!text) return { text: '', restoredCount: 0, unknownPlaceholders: [] };

	let restoredCount = 0;
	const unknown = new Set<string>();

	const restored = text.replace(
		buildPlaceholderRegex(map),
		(match, bPrefix?: string, bNum?: string, rPrefix?: string, rNum?: string) => {
			const prefix = (bPrefix ?? rPrefix ?? '').toUpperCase();
			const num = bNum ?? rNum ?? '';
			const placeholder = `[${prefix}_${Number(num)}]`;
			const entry = map.byPlaceholder[placeholder];
			if (!entry) {
				unknown.add(placeholder);
				return match;
			}
			restoredCount++;
			return entry.original;
		}
	);

	return { text: restored, restoredCount, unknownPlaceholders: [...unknown] };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Consistency check: a value that was redacted somewhere in the text must not still appear
 * verbatim elsewhere in the sanitized output (e.g. the NER model caught "Erik" once but missed
 * a later mention). Values the user explicitly preserved somewhere are skipped.
 * Returns the distinct leaked values in first-seen form.
 */
export function findUnredactedRepeats(
	text: string,
	entities: RedactionEntity[],
	sanitizedText: string
): string[] {
	// Compared case-sensitively on purpose: a redacted "Apple" should not flag the fruit "apple".
	const redacted = new Set<string>();
	const preserved = new Set<string>();

	for (const entity of entities) {
		if (!isValidSpan(text, entity)) continue;
		const surface = text.slice(entity.start, entity.end).trim().replace(/\s+/g, ' ');
		if (entity.redacted === false) preserved.add(surface);
		else redacted.add(surface);
	}

	const leaks: string[] = [];
	for (const surface of redacted) {
		if (preserved.has(surface) || surface.length < 2) continue;
		const pattern = escapeRegExp(surface).replace(/ /g, '\\s+');
		const re = new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`, 'u');
		if (re.test(sanitizedText)) leaks.push(surface);
	}
	return leaks;
}
