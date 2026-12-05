import { describe, expect, it } from 'vitest';
import { CustomRuleEngine, applyRedactions } from './Engine';
import {
	findManualMatches,
	mergeManualEntities,
	normalizeManualLabel,
	suggestManualLabel,
	type ManualRedaction
} from './ManualRedactions';
import {
	assignPseudonyms,
	createPseudonymMap,
	lookupPseudonym,
	restorePseudonyms
} from './Pseudonymizer';
import type { RedactionEntity } from './types';

const manual = (value: string, label = 'REDACTED', id = value): ManualRedaction => ({
	id,
	value,
	label
});

describe('normalizeManualLabel', () => {
	it('produces safe uppercase placeholder labels', () => {
		expect(normalizeManualLabel('customer')).toBe('CUSTOMER');
		expect(normalizeManualLabel('  Företag nr ')).toBe('FORETAG_NR');
		expect(normalizeManualLabel('[ticket-id]')).toBe('TICKET_ID');
		expect(normalizeManualLabel('')).toBe('REDACTED');
		expect(normalizeManualLabel('!!!')).toBe('REDACTED');
		expect(normalizeManualLabel('x'.repeat(50))).toHaveLength(30);
	});
});

describe('suggestManualLabel', () => {
	it.each([
		['erik@example.se', 'EMAIL'],
		['https://intranet.local/x', 'URL'],
		['070-123 45 67', 'PHONE'],
		['+46 8 123 456', 'PHONE'],
		['4711', 'NUMBER'],
		['2024-03-02', 'NUMBER'],
		['Erik Svensson', 'NAME'],
		['Göteborg', 'NAME'],
		['some lowercase words', 'REDACTED'],
		['proj_titan_v2', 'REDACTED']
	])('%s -> %s', (value, expected) => {
		expect(suggestManualLabel(value)).toBe(expected);
	});
});

describe('findManualMatches', () => {
	it('redacts every whole-word occurrence, not partial words', () => {
		const text = 'Erik and Eriksson met Erik.';
		const entities = findManualMatches(text, [manual('Erik', 'NAME')]);
		expect(applyRedactions(text, entities)).toBe('[NAME] and Eriksson met [NAME].');
	});

	it('matches phrases with punctuation edges anywhere', () => {
		const text = 'id=#4711# and #4711#x';
		const entities = findManualMatches(text, [manual('#4711#', 'ID')]);
		expect(applyRedactions(text, entities)).toBe('id=[ID] and [ID]x');
	});

	it('is case-sensitive and lets longer phrases win overlaps', () => {
		const text = 'Project Titan, titan, Titan';
		const entities = findManualMatches(text, [
			manual('Titan', 'CODENAME'),
			manual('Project Titan', 'PROJECT')
		]);
		expect(applyRedactions(text, entities)).toBe('[PROJECT], titan, [CODENAME]');
	});
});

describe('mergeManualEntities', () => {
	it('drops automatic detections that overlap a manual redaction and replaces stale manual ones', () => {
		const detected: RedactionEntity[] = [
			{ type: 'ORG', start: 0, end: 10, source: 'NER', confidence: 0.9 },
			{ type: 'EMAIL', start: 15, end: 22, source: 'REGEX', confidence: 1 },
			{ type: 'MANUAL', start: 30, end: 33, source: 'MANUAL', confidence: 1, label: 'OLD' }
		];
		const manualEntities: RedactionEntity[] = [
			{ type: 'MANUAL', start: 0, end: 4, source: 'MANUAL', confidence: 1, label: 'NAME' }
		];
		const merged = mergeManualEntities(detected, manualEntities);
		expect(merged.map((e) => e.type)).toEqual(['MANUAL', 'EMAIL']);
		expect(merged[0].label).toBe('NAME');
	});
});

describe('manual redactions with numbered placeholders', () => {
	it('numbers per custom label and restores them', () => {
		const text = 'Acme Corp emailed Beta AB; Acme Corp again.';
		const entities = findManualMatches(text, [
			manual('Acme Corp', 'CUSTOMER'),
			manual('Beta AB', 'CUSTOMER')
		]);
		const map = assignPseudonyms(text, entities, createPseudonymMap());
		const redacted = applyRedactions(text, entities, (e, original) =>
			lookupPseudonym(map, e, original)
		);
		expect(redacted).toBe('[CUSTOMER_1] emailed [CUSTOMER_2]; [CUSTOMER_1] again.');

		const restored = restorePseudonyms('Reply to customer_2 and [CUSTOMER_1].', map);
		expect(restored.text).toBe('Reply to Beta AB and Acme Corp.');
		expect(restored.unknownPlaceholders).toEqual([]);
	});

	it('restores labels that contain digits and underscores', () => {
		const text = 'ref ABC-1 here';
		const entities = findManualMatches(text, [manual('ABC-1', 'ID_2')]);
		const map = assignPseudonyms(text, entities, createPseudonymMap());
		expect(restorePseudonyms('see [ID_2_1]', map).text).toBe('see ABC-1');
	});
});

describe('labelled dictionary rules', () => {
	it('uses the rule label as the replacement and falls back to [CUSTOM]', () => {
		const engine = new CustomRuleEngine([
			{
				id: 'r1',
				type: 'EXACT',
				value: 'Acme Corp',
				caseSensitive: true,
				enabled: true,
				createdAt: 0,
				label: 'CUSTOMER'
			},
			{
				id: 'r2',
				type: 'PHRASE',
				value: 'titan',
				caseSensitive: false,
				enabled: true,
				createdAt: 0
			}
		]);
		const text = 'Acme Corp runs Titan';
		expect(applyRedactions(text, engine.scan(text))).toBe('[CUSTOMER] runs [CUSTOM]');

		// Recompiling without the label drops it
		engine.compile([
			{
				id: 'r1',
				type: 'EXACT',
				value: 'Acme Corp',
				caseSensitive: true,
				enabled: true,
				createdAt: 0
			}
		]);
		expect(applyRedactions(text, engine.scan(text))).toBe('[CUSTOM] runs Titan');
	});
});
