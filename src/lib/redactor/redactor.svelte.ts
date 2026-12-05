import { CustomRuleStore } from './CustomRuleStore.svelte';
import {
	DEFAULT_ENABLED_TYPES,
	applyRedactions,
	verifySanitizedText,
	type VerificationResult
} from './Engine';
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
				this.entities = result.entities ?? [];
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
