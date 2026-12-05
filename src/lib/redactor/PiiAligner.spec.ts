import { describe, expect, it } from 'vitest';
import { applyRedactions } from './Engine';
import { alignPiiTokens, type PiiToken } from './PiiAligner';

/** Builds tokens from `text|LABEL score` pieces, mirroring real Piiranha output captured from the model. */
function toks(...pieces: Array<[string, string?, number?]>): PiiToken[] {
	return pieces.map(([text, label = 'O', score = 0.99]) => ({
		text,
		label: label === 'O' ? 'O' : `I-${label}`,
		score
	}));
}

function run(text: string, tokens: PiiToken[]) {
	const entities = alignPiiTokens(tokens, text, 0, text);
	return { entities, redacted: applyRedactions(text, entities) };
}

describe('alignPiiTokens', () => {
	it('merges a Swedish phone number and drops the trailing period', () => {
		const text = 'Call her on 070-123 45 67.';
		const { entities, redacted } = run(
			text,
			toks(
				['Call'],
				['her'],
				['on'],
				['070-', 'TELEPHONENUM', 0.96],
				['123', 'TELEPHONENUM', 0.7],
				['45', 'TELEPHONENUM', 0.72],
				['67.', 'TELEPHONENUM', 0.89]
			)
		);
		expect(entities).toHaveLength(1);
		expect(entities[0]).toMatchObject({ type: 'PHONE', source: 'NER', redacted: true });
		expect(redacted).toBe('Call her on [PHONE].');
	});

	it('handles international numbers after a blank piece', () => {
		const text = 'Phone +44 20 7946 0958, DOB later';
		const { redacted } = run(
			text,
			toks(
				['Phone'],
				['', 'TELEPHONENUM', 0.88],
				['+44', 'TELEPHONENUM', 1],
				['20', 'TELEPHONENUM', 1],
				['7', 'TELEPHONENUM', 1],
				['946', 'TELEPHONENUM', 1],
				['09', 'TELEPHONENUM', 1],
				['58,', 'TELEPHONENUM', 0.99],
				['DOB'],
				['later']
			)
		);
		expect(redacted).toBe('Phone [PHONE], DOB later');
	});

	it('merges street, building number and zip code into one address', () => {
		const text = 'bor på Storgatan 12, 411 38 Göteborg.';
		const { redacted } = run(
			text,
			toks(
				['bor'],
				['på'],
				['Stor', 'STREET', 0.65],
				['gatan', 'STREET', 0.7],
				['12,', 'BUILDINGNUM', 0.74],
				['411', 'ZIPCODE', 0.99],
				['38', 'ZIPCODE', 0.98],
				['Göteborg'],
				['.']
			)
		);
		expect(redacted).toBe('bor på [ADDRESS] Göteborg.');
	});

	it('keeps two phone numbers separated by a comma as separate entities', () => {
		const text = 'Tel 0701111111, 0702222222';
		const { redacted } = run(
			text,
			toks(['Tel'], ['0701111111,', 'TELEPHONENUM', 0.95], ['0702222222', 'TELEPHONENUM', 0.95])
		);
		expect(redacted).toBe('Tel [PHONE], [PHONE]');
	});

	it('ignores low-confidence tokens and classes it does not use (USERNAME, EMAIL)', () => {
		const text = 'login maria and a@b.se call 0701234567';
		const { entities } = run(
			text,
			toks(
				['login'],
				['maria', 'USERNAME', 0.98],
				['and'],
				['a@b.se', 'EMAIL', 0.99],
				['call'],
				['0701234567', 'TELEPHONENUM', 0.3]
			)
		);
		expect(entities).toEqual([]);
	});

	it('applies the chunk offset and respects enabled types', () => {
		const full = 'xxxx yyyy call 0701234567 now';
		const chunk = full.slice(10);
		const tokens = toks(['call'], ['0701234567', 'TELEPHONENUM', 0.95], ['now']);
		const [entity] = alignPiiTokens(tokens, chunk, 10, full);
		expect(full.slice(entity.start, entity.end)).toBe('0701234567');
		expect(alignPiiTokens(tokens, chunk, 10, full, { enabledTypes: ['EMAIL'] })).toEqual([]);
	});

	it('skips pieces it cannot place instead of mis-aligning', () => {
		const text = 'ring 0701234567';
		const { redacted } = run(
			text,
			toks(['ring'], ['???unplaceable', 'TELEPHONENUM', 0.99], ['0701234567', 'TELEPHONENUM', 0.95])
		);
		expect(redacted).toBe('ring [PHONE]');
	});
});
