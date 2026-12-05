import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedactorState } from './redactor.svelte';
import { WorkerManager } from './WorkerManager';

describe('RedactorState copy safety', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('keeps copying disabled when the latest scan fails', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		vi.spyOn(workerManager, 'scan').mockRejectedValue(new Error('Worker failed'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const state = new RedactorState(workerManager);
		state.handleInput('New text with unrecognized PII');

		await vi.advanceTimersByTimeAsync(120);

		expect(state.isProcessing).toBe(false);
		expect(state.isScanStale).toBe(true);
		expect(state.canCopy).toBe(false);
		expect(state.verifyBeforeCopy().valid).toBe(false);

		state.destroy();
	});

	it('populates verificationReports and redacts Swedish SSNs by default', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		// Force synchronous regex fallback path for deterministic testing
		workerManager.worker?.terminate();
		workerManager.worker = null;

		const state = new RedactorState(workerManager);
		state.handleInput('Applicant SSN: 811218-9876');

		await vi.advanceTimersByTimeAsync(120);

		expect(state.sanitizedText).toBe('Applicant SSN: [SSN]');
		expect(state.verificationReports).toHaveLength(1);
		expect(state.verificationReports[0]).toMatchObject({
			ruleId: 'swedish-ssn-check',
			status: 'DETECTED',
			matchesCount: 1,
			message: 'SSN Pattern Detected - 1 Masked'
		});

		state.handleInput('');
		expect(state.verificationReports).toEqual([]);

		state.destroy();
	});

	it('numbers pseudonyms stably across edits, restores replies, and clears the mapping', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		workerManager.worker?.terminate();
		workerManager.worker = null;

		const state = new RedactorState(workerManager);
		state.setLabelMode('NUMBERED');
		state.handleInput('Mail anna@x.se and erik@x.se, then anna@x.se again.');
		await vi.advanceTimersByTimeAsync(120);

		expect(state.sanitizedText).toBe('Mail [EMAIL_1] and [EMAIL_2], then [EMAIL_1] again.');

		// Rescan with edited text: existing numbers stay, new values get the next number
		state.handleInput('Ask erik@x.se and lars@x.se.');
		await vi.advanceTimersByTimeAsync(120);
		expect(state.sanitizedText).toBe('Ask [EMAIL_2] and [EMAIL_3].');

		// Restore still works for values no longer in the input
		state.setRestoreInput('Forward [EMAIL_1] to [EMAIL_3]; ignore [EMAIL_7].');
		expect(state.restoreResult.text).toBe('Forward anna@x.se to lars@x.se; ignore [EMAIL_7].');
		expect(state.restoreResult.unknownPlaceholders).toEqual(['[EMAIL_7]']);

		// Generic mode keeps the old behaviour without losing the mapping
		state.setLabelMode('GENERIC');
		expect(state.sanitizedText).toBe('Ask [EMAIL] and [EMAIL].');
		expect(state.pseudonymEntries).toHaveLength(3);

		state.setLabelMode('NUMBERED');
		state.clearPseudonyms();
		expect(state.restoreInput).toBe('');
		expect(state.sanitizedText).toBe('Ask [EMAIL_1] and [EMAIL_2].');

		state.destroy();
	});

	it('blocks copy when a redacted value still appears unredacted elsewhere', () => {
		const state = new RedactorState();
		state.rawText = 'Erik called. Later, Erik emailed.';
		state.entities = [{ type: 'PER', start: 0, end: 4, source: 'NER', confidence: 0.9 }];

		const result = state.verifyBeforeCopy();
		expect(result.valid).toBe(false);
		expect(result.warnings.join(' ')).toContain('"Erik"');

		state.destroy();
	});

	it('only requests the optional phone/address model when enabled, and rescans on change', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		const scan = vi.spyOn(workerManager, 'scan').mockResolvedValue({
			type: 'SCAN_SUCCESS',
			jobId: 1,
			entities: []
		});

		const state = new RedactorState(workerManager);
		state.handleInput('Call 070-123 45 67');
		await vi.advanceTimersByTimeAsync(120);
		expect(scan.mock.calls.at(-1)?.[1]).toMatchObject({ extendedModel: false });

		state.setExtendedModel(true);
		await vi.advanceTimersByTimeAsync(120);
		expect(scan).toHaveBeenCalledTimes(2);
		expect(scan.mock.calls.at(-1)?.[1]).toMatchObject({ extendedModel: true });

		state.destroy();
	});

	it('applies manual redactions to every occurrence, keeps them across rescans, and removes them', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		workerManager.worker?.terminate();
		workerManager.worker = null;

		const state = new RedactorState(workerManager);
		state.handleInput('Ticket from Acme Corp (anna@x.se). Acme Corp is waiting.');
		await vi.advanceTimersByTimeAsync(120);
		expect(state.sanitizedText).toBe('Ticket from Acme Corp ([EMAIL]). Acme Corp is waiting.');

		state.addManualRedaction('Acme Corp', 'customer');
		expect(state.sanitizedText).toBe('Ticket from [CUSTOMER] ([EMAIL]). [CUSTOMER] is waiting.');

		// Survives editing and rescanning
		state.handleInput('Acme Corp called again.');
		await vi.advanceTimersByTimeAsync(120);
		expect(state.sanitizedText).toBe('[CUSTOMER] called again.');

		// Re-adding the same phrase replaces its label instead of duplicating it
		state.addManualRedaction('Acme Corp', 'org');
		expect(state.manualRedactions).toHaveLength(1);
		expect(state.sanitizedText).toBe('[ORG] called again.');

		state.removeManualRedaction(state.manualRedactions[0].id);
		await vi.advanceTimersByTimeAsync(120);
		expect(state.sanitizedText).toBe('Acme Corp called again.');

		state.destroy();
	});

	it('lets a manual redaction override an overlapping automatic detection', async () => {
		vi.useFakeTimers();
		const workerManager = new WorkerManager();
		workerManager.worker?.terminate();
		workerManager.worker = null;

		const state = new RedactorState(workerManager);
		state.handleInput('Mail anna@x.se now');
		await vi.advanceTimersByTimeAsync(120);

		state.addManualRedaction('anna@x.se', 'support inbox');
		expect(state.sanitizedText).toBe('Mail [SUPPORT_INBOX] now');
		expect(state.entities.filter((e) => e.type === 'EMAIL')).toHaveLength(0);

		state.destroy();
	});

	it('saves a phrase with its label to the dictionary, updates it, and applies it in a new session', async () => {
		vi.useFakeTimers();
		const newState = () => {
			const workerManager = new WorkerManager();
			workerManager.worker?.terminate();
			workerManager.worker = null;
			return new RedactorState(workerManager);
		};

		const state = newState();
		await state.init();
		const first = await state.saveToDictionary(' Acme Corp ', 'customer');
		expect(first).toEqual({ ok: true, error: undefined });
		const rule = state.customRuleStore.rules.find((r) => r.value === 'Acme Corp');
		expect(rule).toMatchObject({ type: 'EXACT', caseSensitive: true, label: 'CUSTOMER' });

		// Saving again updates the label instead of adding a duplicate
		const second = await state.saveToDictionary('Acme Corp', 'client');
		expect(second).toMatchObject({ ok: true, updated: true });
		expect(state.customRuleStore.rules.filter((r) => r.value === 'Acme Corp')).toHaveLength(1);
		state.destroy();

		// A fresh session loads it from IndexedDB and redacts with the saved label
		const next = newState();
		await next.init();
		next.handleInput('Ticket from Acme Corp, not acme corp.');
		await vi.advanceTimersByTimeAsync(120);
		expect(next.sanitizedText).toBe('Ticket from [CLIENT], not acme corp.');

		const saved = next.customRuleStore.rules.find((r) => r.value === 'Acme Corp');
		if (saved) await next.removeCustomRule(saved.id);
		next.destroy();
	});
});
