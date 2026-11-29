import { describe, expect, it } from 'vitest';
import { applyRedactions } from './Engine';
import {
	assignPseudonyms,
	createPseudonymMap,
	findUnredactedRepeats,
	listPseudonyms,
	lookupPseudonym,
	normalizeEntityValue,
	restorePseudonyms
} from './Pseudonymizer';
import type { EntityType, RedactionEntity } from './types';

function span(
	text: string,
	value: string,
	type: EntityType,
	from = 0,
	extra: Partial<RedactionEntity> = {}
): RedactionEntity {
	const start = text.indexOf(value, from);
	if (start === -1) throw new Error(`"${value}" not found`);
	return { type, start, end: start + value.length, source: 'NER', confidence: 0.9, ...extra };
}

function pseudonymize(text: string, entities: RedactionEntity[], map = createPseudonymMap()) {
	const next = assignPseudonyms(text, entities, map);
	const output = applyRedactions(text, entities, (e, original) =>
		lookupPseudonym(next, e, original)
	);
	return { map: next, output };
}

describe('Pseudonymizer', () => {
	const text = "Anna told Erik that Erik's manager at Volvo approved it.";
	const entities = [
		span(text, 'Anna', 'PER'),
		span(text, 'Erik', 'PER'),
		span(text, 'Erik', 'PER', 12),
		span(text, 'Volvo', 'ORG')
	];

	it('gives each distinct value a stable numbered placeholder in text order', () => {
		const { output } = pseudonymize(text, entities);
		expect(output).toBe(
			"[PERSON_1] told [PERSON_2] that [PERSON_2]'s manager at [ORG_1] approved it."
		);
	});

	it('keeps existing numbers stable across rescans and only grows the map', () => {
		const first = pseudonymize(text, entities).map;

		const edited = 'Lars and Erik met at Volvo.';
		const second = pseudonymize(
			edited,
			[span(edited, 'Lars', 'PER'), span(edited, 'Erik', 'PER'), span(edited, 'Volvo', 'ORG')],
			first
		);

		expect(second.output).toBe('[PERSON_3] and [PERSON_2] met at [ORG_1].');
		expect(first.byPlaceholder['[PERSON_3]']).toBeUndefined();
	});

	it('returns the same map instance when nothing new was assigned', () => {
		const { map } = pseudonymize(text, entities);
		expect(assignPseudonyms(text, entities, map)).toBe(map);
	});

	it('merges case and separator variants but treats tokens case-sensitively', () => {
		expect(normalizeEntityValue('  ERIK  Svensson ', 'PER')).toBe('erik svensson');
		expect(normalizeEntityValue('811218-9876', 'SSN')).toBe(
			normalizeEntityValue('8112189876', 'SSN')
		);
		expect(normalizeEntityValue('AbC123', 'TOKEN')).toBe('AbC123');

		const t = 'Mail ERIK@x.se or erik@x.se';
		const { output } = pseudonymize(t, [
			span(t, 'ERIK@x.se', 'EMAIL'),
			span(t, 'erik@x.se', 'EMAIL')
		]);
		expect(output).toBe('Mail [EMAIL_1] or [EMAIL_1]');
	});

	it('does not number entities the user chose to preserve', () => {
		const ents = [span(text, 'Anna', 'PER', 0, { redacted: false }), ...entities.slice(1)];
		const { output, map } = pseudonymize(text, ents);
		expect(output.startsWith('Anna told [PERSON_1]')).toBe(true);
		expect(Object.keys(map.byPlaceholder)).not.toContain('[PERSON_2]');
	});

	it('round-trips: redact then restore gives back the original text', () => {
		const { output, map } = pseudonymize(text, entities);
		const result = restorePseudonyms(output, map);
		expect(result.text).toBe(text);
		expect(result.restoredCount).toBe(4);
		expect(result.unknownPlaceholders).toEqual([]);
	});

	it('restores bracketless and differently-cased placeholders, and reports unknown ones', () => {
		const { map } = pseudonymize(text, entities);
		const reply = 'Dear PERSON_1, please thank [person_2] and [ ORG_1 ]. Also ask [PERSON_9].';
		const result = restorePseudonyms(reply, map);
		expect(result.text).toBe('Dear Anna, please thank Erik and Volvo. Also ask [PERSON_9].');
		expect(result.restoredCount).toBe(3);
		expect(result.unknownPlaceholders).toEqual(['[PERSON_9]']);
	});

	it('does not touch look-alike words that are not placeholders', () => {
		const { map } = pseudonymize(text, entities);
		expect(restorePseudonyms('SUPERPERSON_1 and PERSON_1X', map).text).toBe(
			'SUPERPERSON_1 and PERSON_1X'
		);
	});

	it('lists entries grouped by prefix and sorted numerically', () => {
		let map = createPseudonymMap();
		const names = Array.from({ length: 11 }, (_, i) => `Name${String.fromCharCode(65 + i)}`);
		const t = names.join(' ') + ' Volvo';
		map = assignPseudonyms(
			t,
			[...names.map((n) => span(t, n, 'PER')), span(t, 'Volvo', 'ORG')],
			map
		);
		const placeholders = listPseudonyms(map).map((e) => e.placeholder);
		expect(placeholders[0]).toBe('[ORG_1]');
		expect(placeholders.slice(-2)).toEqual(['[PERSON_10]', '[PERSON_11]']);
	});
});

describe('findUnredactedRepeats', () => {
	it('flags a redacted value that the detector missed elsewhere', () => {
		const t = 'Erik called. Later, Erik emailed.';
		const ents = [span(t, 'Erik', 'PER')];
		expect(findUnredactedRepeats(t, ents, applyRedactions(t, ents))).toEqual(['Erik']);
	});

	it('ignores fully redacted text, preserved values, partial words and different case', () => {
		const t = 'Erik and Erik. Apple pie, apple juice. Eriksson.';
		const all = [span(t, 'Erik', 'PER'), span(t, 'Erik', 'PER', 5)];
		expect(findUnredactedRepeats(t, all, applyRedactions(t, all))).toEqual([]);

		const preserved = [
			span(t, 'Erik', 'PER'),
			span(t, 'Erik', 'PER', 5, { redacted: false }),
			span(t, 'Apple', 'ORG')
		];
		expect(findUnredactedRepeats(t, preserved, applyRedactions(t, preserved))).toEqual([]);
	});
});
