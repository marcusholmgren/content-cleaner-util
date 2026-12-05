import { CustomRuleStore } from './CustomRuleStore.svelte';
import {
	DEFAULT_ENABLED_TYPES,
	applyRedactions,
	verifySanitizedText,
	type VerificationResult
} from './Engine';
import {
	findManualMatches,
	mergeManualEntities,
	normalizeManualLabel,
	type ManualRedaction
} from './ManualRedactions';
import {
	assignPseudonyms,
	createPseudonymMap,
	findUnredactedRepeats,
	listPseudonyms,
	lookupPseudonym,
	restorePseudonyms,
	type LabelMode,
	type PseudonymMap
} from './Pseudonymizer';
import { WorkerManager } from './WorkerManager';
import type {
	CustomRule,
	EntityType,
	RedactionEntity,
	RuntimeDevice,
	VerificationReport
} from './types';

export class RedactorState {
	rawText = $state('');
	isProcessing = $state(false);
	isScanStale = $state(false);
	entities = $state<RedactionEntity[]>([]);
	aggressiveMode = $state(false);
	enabledTypes = $state<EntityType[]>([...DEFAULT_ENABLED_TYPES]);
	/** Opt-in second model (phone numbers, addresses); a ~317 MB one-time download. */
	extendedModel = $state(false);
	runtimeDevice = $state<RuntimeDevice>('regex-only');
	lastDurationMs = $state<number | null>(null);
	verificationWarnings = $state<string[]>([]);
	verificationReports = $state<VerificationReport[]>([]);
	errorMessage = $state<string | null>(null);
	labelMode = $state<LabelMode>('GENERIC');
	/** In-memory only: maps placeholders back to originals. Never persisted or sent anywhere. */
	pseudonymMap = $state<PseudonymMap>(createPseudonymMap());
	restoreInput = $state('');
	/** Phrases the user selected and redacted by hand. In memory only (they are usually real PII). */
	manualRedactions = $state<ManualRedaction[]>([]);

	workerManager: WorkerManager;
	customRuleStore: CustomRuleStore;
	private timeoutId: ReturnType<typeof setTimeout> | null = null;
	private lastJobId = -1;
	private latestInputSeq = 0;
	private unsubscribeDevice?: () => void;

	constructor(workerManager?: WorkerManager) {
		this.workerManager = workerManager ?? new WorkerManager();
		this.runtimeDevice = this.workerManager.runtimeDevice;
		this.unsubscribeDevice = this.workerManager.onDeviceChange((device) => {
			this.runtimeDevice = device;
		});
		this.customRuleStore = new CustomRuleStore(this.workerManager, () => {
			if (this.rawText.trim().length > 0) {
				this.handleInput(this.rawText);
			}
		});
	}

	sanitizedText = $derived.by(() => {
		if (this.labelMode !== 'NUMBERED') {
			return applyRedactions(this.rawText, this.entities);
		}
		const map = this.pseudonymMap;
		return applyRedactions(this.rawText, this.entities, (entity, original) =>
			lookupPseudonym(map, entity, original)
		);
	});

	pseudonymEntries = $derived(listPseudonyms(this.pseudonymMap));

	restoreResult = $derived(restorePseudonyms(this.restoreInput, this.pseudonymMap));

	canCopy = $derived.by(() => {
		return this.rawText.trim().length > 0 && !this.isProcessing && !this.isScanStale;
	});

	statusText = $derived.by(() => {
		if (this.isProcessing) {
			return 'Processing...';
		}
		if (this.lastDurationMs === null) {
			if (this.runtimeDevice === 'webgpu') return 'WebGPU Active';
			if (this.runtimeDevice === 'wasm') return 'WASM Fallback';
			return 'Idle';
		}
		const ms = `${this.lastDurationMs}ms`;
		if (this.runtimeDevice === 'webgpu') {
			return `WebGPU Active (${ms})`;
		}
		if (this.runtimeDevice === 'wasm') {
			return `WASM Fallback (${ms})`;
		}
		return `Regex Engine (${ms})`;
	});

	async init() {
		await this.customRuleStore.loadCustomRules();
	}

	handleInput(text: string) {
		this.rawText = text;
		this.verificationWarnings = [];
		this.errorMessage = null;
		const seq = ++this.latestInputSeq;

		if (this.timeoutId) {
			clearTimeout(this.timeoutId);
			this.timeoutId = null;
		}

		if (!text || text.trim().length === 0) {
			this.entities = [];
			this.isProcessing = false;
			this.isScanStale = false;
			this.lastDurationMs = null;
			this.verificationReports = [];
			return;
		}

		this.isProcessing = true;
		this.isScanStale = true;

		this.timeoutId = setTimeout(async () => {
			await this.runScan(text, seq);
		}, 120);
	}

	private async runScan(text: string, seq: number) {
		try {
			const result = await this.workerManager.scan(text, {
				aggressiveMode: Boolean(this.aggressiveMode),
				enabledTypes: $state.snapshot(this.enabledTypes),
				extendedModel: this.extendedModel
			});

			// Drop stale responses if newer input has already arrived or resolved
			if (seq !== this.latestInputSeq) {
				return;
			}

			if (result.jobId >= this.lastJobId) {
				this.lastJobId = result.jobId;
				this.entities = mergeManualEntities(
					result.entities ?? [],
					findManualMatches(text, this.manualRedactions)
				);
				this.refreshPseudonyms();
				this.isScanStale = false;
				this.verificationReports = result.verificationReports ?? [];
				if (result.runtimeDevice) {
					this.runtimeDevice = result.runtimeDevice;
				}
				if (typeof result.durationMs === 'number') {
					this.lastDurationMs = result.durationMs;
				}
			}
		} catch (error) {
			if (seq === this.latestInputSeq) {
				this.errorMessage = error instanceof Error ? error.message : 'Scanning failed';
				console.error('Scanning failed', error);
			}
		} finally {
			if (seq === this.latestInputSeq) {
				this.isProcessing = false;
			}
		}
	}

	toggleEntityRedaction(index: number) {
		if (index < 0 || index >= this.entities.length) return;
		this.entities = this.entities.map((entity, i) =>
			i === index ? { ...entity, redacted: entity.redacted === false } : entity
		);
		this.refreshPseudonyms();
	}

	/** Assigns placeholders to newly redacted values; existing assignments never change. */
	private refreshPseudonyms() {
		this.pseudonymMap = assignPseudonyms(this.rawText, this.entities, this.pseudonymMap);
	}

	/**
	 * Redacts every occurrence of `value` with `[LABEL]` for the rest of the session.
	 * Adding the same phrase again replaces its label.
	 */
	addManualRedaction(value: string, label: string) {
		const phrase = value.trim();
		if (!phrase) return;
		const normalized = normalizeManualLabel(label);
		const others = this.manualRedactions.filter((r) => r.value !== phrase);
		this.manualRedactions = [
			...others,
			{ id: `manual-${Date.now()}-${others.length}`, value: phrase, label: normalized }
		];
		this.applyManualRedactions();
	}

	/**
	 * Persists a phrase to the custom dictionary with its label, so it is redacted in future sessions.
	 * Matches like a manual redaction (case-sensitive, whole words). Saving an existing phrase again
	 * updates its label.
	 */
	async saveToDictionary(
		value: string,
		label: string
	): Promise<{ ok: boolean; error?: string; updated?: boolean }> {
		const phrase = value.trim();
		if (!phrase) return { ok: false, error: 'Nothing to save.' };
		const normalized = normalizeManualLabel(label);
		// EXACT checks word boundaries per edge, the same way manual redactions match.
		const type = 'EXACT';

		const existing = this.customRuleStore.rules.find(
			(r) => r.type === type && r.caseSensitive && r.value === phrase
		);
		if (existing) {
			const result = await this.customRuleStore.updateCustomRule(existing.id, {
				label: normalized,
				enabled: true
			});
			return { ...result, updated: true };
		}

		const result = await this.customRuleStore.addCustomRule({
			type,
			value: phrase,
			caseSensitive: true,
			enabled: true,
			label: normalized
		});
		return { ok: result.ok, error: result.error };
	}

	removeManualRedaction(id: string) {
		this.manualRedactions = this.manualRedactions.filter((r) => r.id !== id);
		// Rescan so automatic detections that the manual redaction had overridden come back.
		if (this.rawText.trim().length > 0) {
			this.handleInput(this.rawText);
		}
	}

	/** Re-applies manual redactions on top of the latest automatic detections, without a rescan. */
	private applyManualRedactions() {
		this.entities = mergeManualEntities(
			this.entities,
			findManualMatches(this.rawText, this.manualRedactions)
		);
		this.refreshPseudonyms();
	}

	setLabelMode(mode: LabelMode) {
		this.labelMode = mode;
	}

	setRestoreInput(text: string) {
		this.restoreInput = text;
	}

	/** Forgets every placeholder mapping (and the pasted reply), then renumbers the current text. */
	clearPseudonyms() {
		this.pseudonymMap = createPseudonymMap();
		this.restoreInput = '';
		this.refreshPseudonyms();
	}

	setAggressiveMode(enabled: boolean) {
		this.aggressiveMode = enabled;
		if (this.rawText.trim().length > 0) {
			this.handleInput(this.rawText);
		}
	}

	setExtendedModel(enabled: boolean) {
		this.extendedModel = enabled;
		if (this.rawText.trim().length > 0) {
			this.handleInput(this.rawText);
		}
	}

	toggleEntityType(type: EntityType) {
		const related: EntityType[] =
			type === 'PER'
				? ['PER', 'AMBIGUOUS_PER']
				: type === 'ORG'
					? ['ORG', 'AMBIGUOUS_ORG']
					: type === 'TOKEN'
						? ['TOKEN', 'SUSPECTED_TOKEN']
						: [type];

		const isCurrentlyEnabled = this.enabledTypes.includes(type);
		if (isCurrentlyEnabled) {
			this.enabledTypes = this.enabledTypes.filter((t) => !related.includes(t));
		} else {
			const additions = related.filter((t) => !this.enabledTypes.includes(t));
			this.enabledTypes = [...this.enabledTypes, ...additions];
		}

		if (this.rawText.trim().length > 0) {
			this.handleInput(this.rawText);
		}
	}

	async addCustomRule(rule: Omit<CustomRule, 'id' | 'createdAt'>) {
		return this.customRuleStore.addCustomRule(rule);
	}

	async updateCustomRule(id: string, updates: Partial<Omit<CustomRule, 'id' | 'createdAt'>>) {
		return this.customRuleStore.updateCustomRule(id, updates);
	}

	async removeCustomRule(id: string) {
		await this.customRuleStore.removeCustomRule(id);
	}

	async toggleCustomRule(id: string) {
		await this.customRuleStore.toggleRule(id);
	}

	async toggleCustomRuleCaseSensitivity(id: string) {
		await this.customRuleStore.toggleCaseSensitivity(id);
	}

	verifyBeforeCopy(): VerificationResult {
		if (this.isProcessing || this.isScanStale) {
			const warnings = [
				'Scanning is incomplete for the current text. Wait for it to finish or edit the text to retry before copying.'
			];
			this.verificationWarnings = warnings;
			return {
				valid: false,
				warnings
			};
		}
		const result = verifySanitizedText(this.sanitizedText);
		const repeats = findUnredactedRepeats(this.rawText, this.entities, this.sanitizedText);
		if (repeats.length > 0) {
			const shown = repeats
				.slice(0, 5)
				.map((v) => `"${v}"`)
				.join(', ');
			const more = repeats.length > 5 ? ` and ${repeats.length - 5} more` : '';
			result.warnings.push(
				`Redacted value(s) still appear unredacted elsewhere in the text: ${shown}${more}.`
			);
			result.valid = false;
		}
		this.verificationWarnings = result.warnings;
		return result;
	}

	destroy() {
		if (this.timeoutId) {
			clearTimeout(this.timeoutId);
			this.timeoutId = null;
		}
		this.unsubscribeDevice?.();
		this.workerManager.destroy();
	}
}
