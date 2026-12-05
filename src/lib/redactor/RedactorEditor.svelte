<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { buildHighlightSegments, getViewportCharRange, validateCustomRule } from './Engine';
	import { RedactorState } from './redactor.svelte';
	import {
		COMMON_MANUAL_LABELS,
		normalizeManualLabel,
		suggestManualLabel
	} from './ManualRedactions';
	import type { LabelMode } from './Pseudonymizer';
	import type { CustomRule, CustomRuleType, EntityType, RedactionEntity } from './types';

	const LABEL_MODES: Array<{ mode: LabelMode; label: string; title: string }> = [
		{ mode: 'GENERIC', label: 'Generic', title: 'Every name becomes [NAME], every org [ORG], ...' },
		{
			mode: 'NUMBERED',
			label: 'Numbered',
			title: 'Each distinct value gets a stable tag like [PERSON_1], reversible via Restore'
		}
	];

	const redactorState = new RedactorState();

	let textarea: HTMLTextAreaElement | undefined = $state();
	let highlightDiv: HTMLDivElement | undefined = $state();
	let scrollTop = $state(0);
	let viewportHeight = $state(256);
	let copied = $state(false);
	let showCopyDisclaimerToast = $state(false);
	let restoredCopied = $state(false);

	// Manual "redact selection" state
	let pendingSelection: { start: number; end: number; value: string } | null = $state(null);
	let manualLabel = $state('');
	let manualLabelInput: HTMLInputElement | undefined = $state();
	/** Remembered for the session so repeated saves need one checkbox click. */
	let saveManualToDictionary = $state(false);
	let manualSaveMessage: { kind: 'ok' | 'error'; text: string } | null = $state(null);
	let copyTimeout: ReturnType<typeof setTimeout> | null = null;
	let restoredCopyTimeout: ReturnType<typeof setTimeout> | null = null;
	let toastTimeout: ReturnType<typeof setTimeout> | null = null;

	// Custom Rule Builder form state
	let newRuleType: CustomRuleType = $state('PHRASE');
	let newRuleValue = $state('');
	let newRuleCaseSensitive = $state(false);
	let newRuleLabel = $state('');
	let ruleFormError: string | null = $state(null);

	// Inline editing state for existing custom rules
	let editingRuleId: string | null = $state(null);
	let editRuleType: CustomRuleType = $state('PHRASE');
	let editRuleValue = $state('');
	let editRuleLabel = $state('');
	let editRuleError: string | null = $state(null);

	// Tooltip inspector & verification badge hover state
	let inspectedEntityIndex: number | null = $state(null);
	let hoveredReportRuleId: string | null = $state(null);

	const RULE_ID_TO_ENTITY_TYPE: Record<string, EntityType> = {
		'swedish-ssn-check': 'SSN'
	};

	const FILTERABLE_TYPES: Array<{ type: EntityType; label: string }> = [
		{ type: 'PER', label: 'Names (PER)' },
		{ type: 'ORG', label: 'Organizations (ORG)' },
		{ type: 'LOC', label: 'Locations (LOC)' },
		{ type: 'EMAIL', label: 'Emails' },
		{ type: 'IP', label: 'IP Addresses' },
		{ type: 'TOKEN', label: 'Tokens & Secrets' },
		{ type: 'CREDIT_CARD', label: 'Credit Cards' },
		{ type: 'SSN', label: 'SSNs' },
		{ type: 'PHONE', label: 'Phone Numbers' },
		{ type: 'ADDRESS', label: 'Addresses' },
		{ type: 'CUSTOM_RULE', label: 'Custom Dictionary' }
	];

	const viewportRange = $derived(
		getViewportCharRange(redactorState.rawText, scrollTop, viewportHeight, 21, 200)
	);

	const highlightSegments = $derived(
		buildHighlightSegments(redactorState.rawText, redactorState.entities, viewportRange)
	);

	const inspectedEntity = $derived(
		inspectedEntityIndex !== null ? (redactorState.entities[inspectedEntityIndex] ?? null) : null
	);

	const highlightedEntityType = $derived(
		hoveredReportRuleId ? (RULE_ID_TO_ENTITY_TYPE[hoveredReportRuleId] ?? null) : null
	);

	const verificationBadges = $derived(
		redactorState.verificationReports.map((report) => ({
			...report,
			icon:
				report.status === 'NOT_DETECTED' ? '✅' : report.status === 'INVALID_FORMAT' ? '⚠️' : '❌'
		}))
	);

	onMount(() => {
		void redactorState.init();
	});

	function handleInput(event: Event) {
		const target = event.target as HTMLTextAreaElement;
		pendingSelection = null; // offsets are stale once the text changes
		redactorState.handleInput(target.value);
		syncScroll();
	}

	/**
	 * Captures the textarea selection for manual redaction. With `focusLabel` (mouse selection) the label
	 * field is focused with its suggested value selected, so typing replaces it and Enter confirms.
	 * Keyboard selection does not steal focus, so Shift+arrows can keep extending it.
	 */
	async function captureSelection(focusLabel: boolean) {
		if (!textarea) return;
		let start = textarea.selectionStart;
		let end = textarea.selectionEnd;
		const text = redactorState.rawText;
		while (start < end && /\s/.test(text[start])) start++;
		while (end > start && /\s/.test(text[end - 1])) end--;

		if (end <= start) {
			pendingSelection = null;
			return;
		}

		const value = text.slice(start, end);
		if (pendingSelection?.value !== value) {
			manualLabel = suggestManualLabel(value);
		}
		pendingSelection = { start, end, value };

		if (focusLabel) {
			await tick();
			manualLabelInput?.focus();
			manualLabelInput?.select();
		}
	}

	function handleTextareaKeyup(event: KeyboardEvent) {
		if (event.shiftKey || (event.key === 'a' && (event.ctrlKey || event.metaKey))) {
			void captureSelection(false);
		} else if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
			pendingSelection = null;
		}
	}

	async function confirmManualRedaction(event: SubmitEvent) {
		event.preventDefault();
		if (!pendingSelection) return;
		const { value } = pendingSelection;
		redactorState.addManualRedaction(value, manualLabel);
		pendingSelection = null;
		manualSaveMessage = null;
		textarea?.focus();

		if (saveManualToDictionary) {
			const label = normalizeManualLabel(manualLabel);
			const result = await redactorState.saveToDictionary(value, label);
			manualSaveMessage = result.ok
				? {
						kind: 'ok',
						text: `${result.updated ? 'Updated' : 'Saved'} "${truncate(value, 30)}" → [${label}] in the dictionary.`
					}
				: { kind: 'error', text: result.error ?? 'Could not save to the dictionary.' };
		}
	}

	function cancelManualRedaction() {
		pendingSelection = null;
		textarea?.focus();
	}

	function truncate(value: string, max = 40): string {
		return value.length > max ? `${value.slice(0, max - 1)}…` : value;
	}

	function syncScroll() {
		if (textarea) {
			scrollTop = textarea.scrollTop;
			viewportHeight = textarea.clientHeight || 256;
			if (highlightDiv) {
				highlightDiv.scrollTop = textarea.scrollTop;
				highlightDiv.scrollLeft = textarea.scrollLeft;
			}
		}
	}

	function handleTextareaClick() {
		if (!textarea) return;
		if (textarea.selectionStart !== textarea.selectionEnd) return;
		const pos = textarea.selectionStart;

		const clickedIdx = redactorState.entities.findIndex((e) => pos >= e.start && pos <= e.end);

		if (clickedIdx !== -1) {
			inspectedEntityIndex = clickedIdx;
			const entity = redactorState.entities[clickedIdx];
			if (entity.ambiguous || entity.type === 'AMBIGUOUS_PER' || entity.type === 'AMBIGUOUS_ORG') {
				redactorState.toggleEntityRedaction(clickedIdx);
			}
		} else {
			inspectedEntityIndex = null;
		}
	}

	async function handleAddRuleSubmit(event: SubmitEvent) {
		event.preventDefault();
		ruleFormError = null;

		const validation = validateCustomRule(newRuleType, newRuleValue);
		if (!validation.valid) {
			ruleFormError = validation.error ?? 'Invalid custom rule.';
			return;
		}

		const result = await redactorState.addCustomRule({
			type: newRuleType,
			value: newRuleValue,
			caseSensitive: newRuleCaseSensitive,
			enabled: true,
			label: newRuleLabel.trim() ? normalizeManualLabel(newRuleLabel) : undefined
		});

		if (!result.ok) {
			ruleFormError = result.error ?? 'Could not add custom rule.';
			return;
		}

		newRuleValue = '';
		newRuleLabel = '';
	}

	function startEditingRule(rule: CustomRule) {
		editingRuleId = rule.id;
		editRuleType = rule.type;
		editRuleValue = rule.value;
		editRuleLabel = rule.label ?? '';
		editRuleError = null;
	}

	function cancelEditingRule() {
		editingRuleId = null;
		editRuleValue = '';
		editRuleError = null;
	}

	async function saveEditedRule(id: string) {
		editRuleError = null;
		const result = await redactorState.updateCustomRule(id, {
			type: editRuleType,
			value: editRuleValue,
			label: editRuleLabel.trim() ? normalizeManualLabel(editRuleLabel) : undefined
		});
		if (!result.ok) {
			editRuleError = result.error ?? 'Invalid rule update.';
			return;
		}
		editingRuleId = null;
		editRuleValue = '';
	}

	async function copyRedacted(forceOverride = false) {
		if (!redactorState.canCopy) return;

		const verification = redactorState.verifyBeforeCopy();
		if (!verification.valid && !forceOverride) {
			return;
		}

		if (typeof navigator !== 'undefined' && navigator.clipboard) {
			await navigator.clipboard.writeText(redactorState.sanitizedText);
		}

		copied = true;
		showCopyDisclaimerToast = true;
		if (copyTimeout) clearTimeout(copyTimeout);
		copyTimeout = setTimeout(() => {
			copied = false;
		}, 2000);
		if (toastTimeout) clearTimeout(toastTimeout);
		toastTimeout = setTimeout(() => {
			showCopyDisclaimerToast = false;
		}, 5000);
	}

	async function copyRestored() {
		const text = redactorState.restoreResult.text;
		if (!text) return;
		if (typeof navigator !== 'undefined' && navigator.clipboard) {
			await navigator.clipboard.writeText(text);
		}
		restoredCopied = true;
		if (restoredCopyTimeout) clearTimeout(restoredCopyTimeout);
		restoredCopyTimeout = setTimeout(() => {
			restoredCopied = false;
		}, 2000);
	}

	function getHighlightClass(entity: RedactionEntity, isVerificationHighlighted = false): string {
		const isAmbiguous =
			entity.ambiguous || entity.type === 'AMBIGUOUS_PER' || entity.type === 'AMBIGUOUS_ORG';

		const emphasis = isVerificationHighlighted ? ' ring-2 ring-red-600 bg-red-300/90' : '';

		if (isAmbiguous) {
			if (entity.redacted) {
				return `bg-yellow-200/80 underline decoration-yellow-500 decoration-dotted decoration-2 rounded-xs${emphasis}`;
			}
			return `underline decoration-yellow-500 decoration-dotted decoration-2 rounded-xs${emphasis}`;
		}

		if (entity.redacted === false) {
			return `underline decoration-gray-400 decoration-dotted rounded-xs${emphasis}`;
		}

		if (entity.source === 'MANUAL') {
			return `bg-blue-200/80 underline decoration-blue-600 decoration-2 rounded-xs${emphasis}`;
		}

		if (entity.source === 'CUSTOM' || entity.type === 'CUSTOM_RULE') {
			return `bg-purple-200/75 underline decoration-purple-600 decoration-dashed decoration-2 rounded-xs${emphasis}`;
		}

		if (entity.source === 'REGEX') {
			return `bg-red-200/75 rounded-xs${emphasis}`;
		}

		return `bg-yellow-200/80 rounded-xs${emphasis}`;
	}

	function getEntityInspectorLabel(entity: RedactionEntity): string {
		const matchedText = redactorState.rawText.slice(entity.start, entity.end);
		if (entity.source === 'MANUAL') {
			return `Manually redacted as [${entity.label ?? 'REDACTED'}]: "${matchedText}"`;
		}
		if (entity.source === 'CUSTOM' || entity.type === 'CUSTOM_RULE') {
			return `Custom Rule Matched: "${entity.ruleValue ?? matchedText}"`;
		}
		if (entity.source === 'REGEX') {
			return `Built-in Regex Matched (${entity.type}): "${matchedText}"`;
		}
		return `NER Model Matched (${entity.type}, ${(entity.confidence * 100).toFixed(0)}%): "${matchedText}"`;
	}

	onDestroy(() => {
		if (copyTimeout) clearTimeout(copyTimeout);
		if (toastTimeout) clearTimeout(toastTimeout);
		if (restoredCopyTimeout) clearTimeout(restoredCopyTimeout);
		redactorState.destroy();
	});
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-4">
	<!-- Label suggestions shared by the selection bar and the dictionary form -->
	<datalist id="manual-label-options">
		{#each COMMON_MANUAL_LABELS as option (option)}
			<option value={option}></option>
		{/each}
	</datalist>

	<div class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="text-xl font-bold text-gray-900">PII Redactor</h2>
		<div class="flex items-center gap-4">
			<span
				class="rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-700"
				data-testid="status-indicator"
			>
				{redactorState.statusText}
			</span>
			<button
				type="button"
				class="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-50"
				onclick={() => copyRedacted(false)}
				disabled={!redactorState.canCopy}
			>
				{copied ? 'Copied!' : 'Copy Redacted'}
			</button>
		</div>
	</div>

	<!-- Configuration Bar -->
	<div
		class="flex flex-wrap items-center justify-between gap-3 rounded border border-gray-200 bg-white p-3 text-xs"
	>
		<div class="flex flex-wrap items-center gap-2">
			<span class="font-semibold text-gray-700">Detect:</span>
			{#each FILTERABLE_TYPES as item (item.type)}
				<button
					type="button"
					class="rounded border px-2 py-1 transition {redactorState.enabledTypes.includes(item.type)
						? 'border-blue-500 bg-blue-50 text-blue-700'
						: 'border-gray-200 bg-gray-50 text-gray-500'}"
					onclick={() => redactorState.toggleEntityType(item.type)}
				>
					{item.label}
				</button>
			{/each}
		</div>

		<div class="flex flex-wrap items-center gap-3">
			<div class="flex items-center gap-1.5" role="group" aria-label="Redaction labels">
				<span class="font-semibold text-gray-700">Labels:</span>
				<div class="inline-flex overflow-hidden rounded border border-gray-200">
					{#each LABEL_MODES as item (item.mode)}
						<button
							type="button"
							class="px-2 py-1 transition {redactorState.labelMode === item.mode
								? 'bg-blue-600 text-white'
								: 'bg-gray-50 text-gray-600 hover:bg-gray-100'}"
							aria-pressed={redactorState.labelMode === item.mode}
							title={item.title}
							data-testid="label-mode-{item.mode.toLowerCase()}"
							onclick={() => redactorState.setLabelMode(item.mode)}
						>
							{item.label}
						</button>
					{/each}
				</div>
			</div>

			<label
				class="flex cursor-pointer items-center gap-1.5 font-medium text-gray-700"
				title="Detects phone numbers and street addresses with a second model. One-time ~317 MB download, cached by the browser."
			>
				<input
					type="checkbox"
					class="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
					data-testid="extended-model-toggle"
					checked={redactorState.extendedModel}
					onchange={(e) => redactorState.setExtendedModel((e.target as HTMLInputElement).checked)}
				/>
				Phone &amp; address model (317&nbsp;MB)
			</label>

			<label class="flex cursor-pointer items-center gap-1.5 font-medium text-gray-700">
				<input
					type="checkbox"
					class="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
					checked={redactorState.aggressiveMode}
					onchange={(e) => redactorState.setAggressiveMode((e.target as HTMLInputElement).checked)}
				/>
				Aggressive Mode
			</label>
		</div>
	</div>

	{#if redactorState.verificationWarnings.length > 0}
		<div
			class="flex flex-wrap items-center justify-between gap-3 rounded border border-amber-400 bg-amber-50 p-3 text-sm text-amber-900"
			role="alert"
			data-testid="verification-warning"
		>
			<div class="flex flex-col gap-1">
				{#each redactorState.verificationWarnings as warning, i (i)}
					<p class="font-medium">{warning}</p>
				{/each}
			</div>
			{#if redactorState.canCopy}
				<button
					type="button"
					class="rounded bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-800"
					data-testid="copy-override-btn"
					onclick={() => copyRedacted(true)}
				>
					Copy Anyway
				</button>
			{/if}
		</div>
	{/if}

	{#if redactorState.errorMessage}
		<div class="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800" role="alert">
			{redactorState.errorMessage}
		</div>
	{/if}

	{#if showCopyDisclaimerToast}
		<div
			class="flex items-center justify-between gap-3 rounded border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-medium text-white shadow-sm"
			role="status"
			aria-live="polite"
			data-testid="copy-disclaimer-toast"
		>
			<span>
				Data copied to clipboard. Disclaimer: Automated verification is not a guarantee against all
				PII leaks. Please review manually.
			</span>
			<button
				type="button"
				class="text-slate-300 transition hover:text-white"
				onclick={() => {
					showCopyDisclaimerToast = false;
				}}
			>
				Dismiss
			</button>
		</div>
	{/if}

	<!-- Twin-Layer Synchronized Editor -->
	<div class="relative h-64 w-full overflow-hidden rounded border border-gray-300 bg-white">
		<!-- Highlight Layer -->
		<div
			bind:this={highlightDiv}
			class="pointer-events-none absolute inset-0 overflow-auto p-3 font-mono text-sm leading-normal break-words whitespace-pre-wrap text-transparent"
			aria-hidden="true"
			data-testid="highlight-layer"
		>
			{#each highlightSegments as segment, i (i)}{#if segment.entity}<span
						class="{getHighlightClass(
							segment.entity,
							highlightedEntityType === segment.entity.type
						)} text-transparent"
						data-entity-type={segment.entity.type}
						data-entity-source={segment.entity.source}
						data-ambiguous={segment.entity.ambiguous ? 'true' : undefined}
						data-redacted={segment.entity.redacted !== false ? 'true' : 'false'}
						data-verification-highlighted={highlightedEntityType === segment.entity.type
							? 'true'
							: undefined}>{segment.text}</span
					>{:else}{segment.text}{/if}{/each}{#if redactorState.rawText.endsWith('\n')}<br />{/if}
		</div>

		<!-- Input Layer -->
		<textarea
			bind:this={textarea}
			class="absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent p-3 font-mono text-sm leading-normal break-words whitespace-pre-wrap text-gray-900 caret-black focus:ring-2 focus:ring-blue-500 focus:outline-none"
			value={redactorState.rawText}
			oninput={handleInput}
			onscroll={syncScroll}
			onclick={handleTextareaClick}
			onmouseup={() => captureSelection(true)}
			onkeyup={handleTextareaKeyup}
			placeholder="Paste your text here..."></textarea>
	</div>

	{#if pendingSelection}
		<form
			class="flex flex-wrap items-center gap-2 rounded border border-blue-300 bg-blue-50 px-3 py-2 text-xs text-blue-950"
			data-testid="manual-redaction-bar"
			onsubmit={confirmManualRedaction}
		>
			<span>
				Redact <span class="font-mono font-semibold">"{truncate(pendingSelection.value)}"</span> as
			</span>
			<input
				bind:this={manualLabelInput}
				bind:value={manualLabel}
				list="manual-label-options"
				aria-label="Redaction label"
				data-testid="manual-label-input"
				maxlength="40"
				class="w-36 rounded border border-blue-300 bg-white px-2 py-1 font-mono text-xs uppercase focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
				onkeydown={(e) => {
					if (e.key === 'Escape') {
						e.preventDefault();
						cancelManualRedaction();
					}
				}}
			/>
			<span class="font-mono text-blue-700" data-testid="manual-label-preview">
				→ [{normalizeManualLabel(manualLabel)}]
			</span>
			<label class="flex cursor-pointer items-center gap-1.5 font-medium">
				<input
					type="checkbox"
					class="rounded border-blue-300 text-blue-600 focus:ring-blue-500"
					data-testid="manual-save-to-dictionary"
					bind:checked={saveManualToDictionary}
				/>
				Also save to dictionary
			</label>
			<button
				type="submit"
				class="rounded bg-blue-600 px-3 py-1 font-medium text-white transition hover:bg-blue-700"
				data-testid="manual-redact-btn"
			>
				Redact
			</button>
			<button
				type="button"
				class="font-medium text-blue-800 hover:text-blue-950"
				onclick={cancelManualRedaction}
			>
				Cancel
			</button>
			<span class="basis-full text-[11px] text-blue-800/80">
				{saveManualToDictionary
					? "Every occurrence is redacted, and the phrase is saved in this browser's dictionary for future sessions."
					: 'Every occurrence is redacted for this session (not saved).'}
				Enter to confirm, Esc to cancel.
			</span>
		</form>
	{/if}

	{#if manualSaveMessage}
		<p
			class="text-xs font-medium {manualSaveMessage.kind === 'ok'
				? 'text-green-700'
				: 'text-red-600'}"
			role={manualSaveMessage.kind === 'error' ? 'alert' : 'status'}
			data-testid="manual-save-message"
		>
			{manualSaveMessage.text}
		</p>
	{/if}

	{#if redactorState.manualRedactions.length > 0}
		<div class="flex flex-wrap items-center gap-2 text-xs" data-testid="manual-redaction-list">
			<span class="font-semibold text-gray-700">Manual redactions:</span>
			{#each redactorState.manualRedactions as item (item.id)}
				<span
					class="inline-flex items-center gap-1.5 rounded border border-blue-300 bg-blue-50 py-0.5 pr-1 pl-2 font-mono text-blue-900"
				>
					"{truncate(item.value, 30)}" → [{item.label}]
					<button
						type="button"
						class="rounded px-1 text-blue-700 hover:bg-blue-100 hover:text-blue-950"
						aria-label="Stop redacting {item.value}"
						onclick={() => redactorState.removeManualRedaction(item.id)}
					>
						×
					</button>
				</span>
			{/each}
		</div>
	{/if}

	{#if verificationBadges.length > 0}
		<div class="mt-3 flex flex-wrap gap-2" data-testid="verification-status-panel">
			{#each verificationBadges as report (report.ruleId)}
				<span
					role="status"
					data-testid="verification-report-badge"
					data-rule-id={report.ruleId}
					data-report-status={report.status}
					onmouseenter={() => {
						hoveredReportRuleId = report.ruleId;
					}}
					onmouseleave={() => {
						if (hoveredReportRuleId === report.ruleId) {
							hoveredReportRuleId = null;
						}
					}}
					class="inline-flex cursor-default items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition"
					class:bg-green-50={report.status === 'NOT_DETECTED'}
					class:text-green-700={report.status === 'NOT_DETECTED'}
					class:border-green-200={report.status === 'NOT_DETECTED'}
					class:bg-red-50={report.status === 'DETECTED'}
					class:text-red-700={report.status === 'DETECTED'}
					class:border-red-200={report.status === 'DETECTED'}
					class:bg-yellow-50={report.status === 'INVALID_FORMAT'}
					class:text-yellow-700={report.status === 'INVALID_FORMAT'}
					class:border-yellow-200={report.status === 'INVALID_FORMAT'}
				>
					{report.icon}&nbsp;{report.message}
				</span>
			{/each}
		</div>
	{/if}

	{#if redactorState.entities.length > 0}
		<div class="mt-1 flex flex-col gap-3">
			<div>
				<h3 class="mb-2 text-sm font-semibold text-gray-800">
					Detected Entities (hover to inspect, click to toggle redaction):
				</h3>
				<div class="flex flex-wrap gap-2">
					{#each redactorState.entities as entity, i (`${entity.start}-${entity.end}-${entity.type}-${i}`)}
						<button
							type="button"
							onclick={() => {
								inspectedEntityIndex = i;
								redactorState.toggleEntityRedaction(i);
							}}
							onmouseenter={() => {
								inspectedEntityIndex = i;
							}}
							onfocus={() => {
								inspectedEntityIndex = i;
							}}
							class="cursor-pointer rounded border px-2 py-1 font-mono text-xs transition {entity.ambiguous ||
							entity.type === 'AMBIGUOUS_PER' ||
							entity.type === 'AMBIGUOUS_ORG'
								? 'border-yellow-400 bg-yellow-50 text-yellow-900 underline decoration-yellow-500 decoration-dotted'
								: entity.redacted === false
									? 'border-gray-200 bg-gray-50 text-gray-400 line-through'
									: entity.source === 'CUSTOM' || entity.type === 'CUSTOM_RULE'
										? 'border-purple-400 bg-purple-50 text-purple-900 underline decoration-purple-600 decoration-dashed'
										: 'border-gray-300 bg-gray-100 text-gray-800'}"
							title={getEntityInspectorLabel(entity)}
						>
							{entity.type} ({entity.confidence.toFixed(2)})
							{entity.redacted === false ? '[Preserved]' : '[Redacted]'}
						</button>
					{/each}
				</div>

				{#if inspectedEntity}
					<div
						class="mt-2 flex items-center justify-between rounded border border-purple-200 bg-purple-50/70 px-3 py-1.5 font-mono text-xs text-purple-950"
						data-testid="entity-inspector-tooltip"
					>
						<span>{getEntityInspectorLabel(inspectedEntity)}</span>
						<button
							type="button"
							class="ml-3 text-xs text-gray-500 hover:text-gray-800"
							onclick={() => {
								inspectedEntityIndex = null;
							}}
						>
							Dismiss
						</button>
					</div>
				{/if}
			</div>

			<div class="rounded border border-gray-200 bg-gray-50 p-3">
				<h3 class="mb-1 text-xs font-semibold tracking-wide text-gray-500 uppercase">
					Sanitized Output Preview
				</h3>
				<pre
					class="max-h-40 overflow-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-gray-800"
					data-testid="sanitized-preview">{redactorState.sanitizedText}</pre>
			</div>
		</div>
	{/if}

	{#if redactorState.labelMode === 'NUMBERED'}
		<!-- Pseudonym Mapping & Restore -->
		<section
			class="rounded border border-gray-200 bg-white p-4 shadow-2xs"
			aria-labelledby="restore-heading"
			data-testid="restore-section"
		>
			<div class="mb-3 flex flex-wrap items-start justify-between gap-2">
				<div>
					<h3 id="restore-heading" class="text-base font-semibold text-gray-900">
						Restore AI Response
					</h3>
					<p class="text-xs text-gray-500">
						Paste a reply that uses placeholders like [PERSON_1] to swap the original values back
						in. Runs locally; the mapping is kept in memory only and is lost on reload.
					</p>
				</div>
				<button
					type="button"
					class="rounded border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-50"
					data-testid="clear-mapping-btn"
					disabled={redactorState.pseudonymEntries.length === 0}
					onclick={() => redactorState.clearPseudonyms()}
				>
					Clear mapping
				</button>
			</div>

			{#if redactorState.pseudonymEntries.length === 0}
				<p
					class="rounded border border-dashed border-gray-200 py-4 text-center text-xs text-gray-500"
					data-testid="empty-mapping"
				>
					No placeholders yet. Redacted values get a numbered placeholder as they are detected.
				</p>
			{:else}
				<details class="mb-3 rounded border border-gray-200 text-xs">
					<summary class="cursor-pointer px-3 py-2 font-medium text-gray-700">
						Placeholder mapping ({redactorState.pseudonymEntries.length})
					</summary>
					<table class="min-w-full divide-y divide-gray-200 text-left" data-testid="mapping-table">
						<tbody class="divide-y divide-gray-100 font-mono">
							{#each redactorState.pseudonymEntries as entry (entry.placeholder)}
								<tr>
									<td class="px-3 py-1.5 whitespace-nowrap text-blue-700">{entry.placeholder}</td>
									<td class="px-3 py-1.5 break-all text-gray-900">{entry.original}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</details>

				<label for="restore-input" class="mb-1 block text-xs font-medium text-gray-700">
					AI response with placeholders
				</label>
				<textarea
					id="restore-input"
					class="h-32 w-full resize-y rounded border border-gray-300 p-3 font-mono text-sm text-gray-900 focus:ring-2 focus:ring-blue-500 focus:outline-none"
					placeholder="Paste the reply here..."
					value={redactorState.restoreInput}
					oninput={(e) => redactorState.setRestoreInput((e.target as HTMLTextAreaElement).value)}
				></textarea>

				{#if redactorState.restoreInput}
					{#if redactorState.restoreResult.unknownPlaceholders.length > 0}
						<p
							class="mt-2 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-900"
							role="alert"
							data-testid="unknown-placeholders"
						>
							Unknown placeholder(s) left as-is: {redactorState.restoreResult.unknownPlaceholders.join(
								', '
							)}. The reply may reference values that were never in your text.
						</p>
					{/if}
					<div class="mt-2 rounded border border-gray-200 bg-gray-50 p-3">
						<div class="mb-1 flex items-center justify-between gap-2">
							<h4 class="text-xs font-semibold tracking-wide text-gray-500 uppercase">
								Restored ({redactorState.restoreResult.restoredCount}
								{redactorState.restoreResult.restoredCount === 1 ? 'value' : 'values'})
							</h4>
							<button
								type="button"
								class="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-blue-700"
								onclick={copyRestored}
							>
								{restoredCopied ? 'Copied!' : 'Copy Restored'}
							</button>
						</div>
						<pre
							class="max-h-60 overflow-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-gray-800"
							data-testid="restored-output">{redactorState.restoreResult.text}</pre>
					</div>
				{/if}
			{/if}
		</section>
	{/if}

	<!-- Custom Redaction Dictionary & Rule Manager -->
	<section
		class="mt-2 rounded border border-gray-200 bg-white p-4 shadow-2xs"
		aria-labelledby="custom-dictionary-heading"
		data-testid="custom-dictionary-section"
	>
		<div class="mb-3 flex items-center justify-between">
			<div>
				<h3 id="custom-dictionary-heading" class="text-base font-semibold text-gray-900">
					Custom Redaction Dictionary
				</h3>
				<p class="text-xs text-gray-500">
					Add custom phrases, exact words, or regular expressions to always redact (takes priority
					over NER).
				</p>
			</div>
			<span class="rounded-full bg-purple-100 px-2.5 py-0.5 text-xs font-medium text-purple-800">
				{redactorState.customRuleStore.rules.length}
				{redactorState.customRuleStore.rules.length === 1 ? 'rule' : 'rules'}
			</span>
		</div>

		<!-- Add Custom Phrase / Rule Form -->
		<form onsubmit={handleAddRuleSubmit} class="mb-4">
			<fieldset class="flex flex-col gap-3">
				<legend class="sr-only">Add a custom redaction phrase or pattern</legend>
				<div class="flex flex-wrap items-end gap-3">
					<div class="flex flex-col gap-1">
						<label for="custom-rule-type" class="text-xs font-medium text-gray-700">
							Rule Type
						</label>
						<select
							id="custom-rule-type"
							name="ruleType"
							bind:value={newRuleType}
							onchange={() => {
								ruleFormError = null;
							}}
							class="rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-900 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
						>
							<option value="PHRASE">Phrase Match</option>
							<option value="EXACT">Exact Word</option>
							<option value="REGEX">Regular Expression</option>
						</select>
					</div>

					<div class="flex min-w-56 flex-1 flex-col gap-1">
						<label for="custom-rule-value" class="text-xs font-medium text-gray-700">
							Custom Phrase or Pattern
						</label>
						<input
							id="custom-rule-value"
							name="ruleValue"
							type="text"
							bind:value={newRuleValue}
							oninput={() => {
								if (ruleFormError) ruleFormError = null;
							}}
							aria-describedby={ruleFormError ? 'custom-rule-error' : undefined}
							placeholder={newRuleType === 'REGEX' ? 'e.g. PROJ-[0-9]{4}' : 'e.g. Project Titan'}
							class="w-full rounded border border-gray-300 px-3 py-1.5 font-mono text-xs text-gray-900 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
						/>
					</div>

					<label
						for="custom-rule-case"
						class="flex cursor-pointer items-center gap-1.5 pb-1.5 text-xs font-medium text-gray-700"
					>
						<input
							id="custom-rule-case"
							name="caseSensitive"
							type="checkbox"
							bind:checked={newRuleCaseSensitive}
							class="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
						/>
						Match Case
					</label>

					<div class="flex flex-col gap-1">
						<label for="custom-rule-label" class="text-xs font-medium text-gray-700">
							Label (optional)
						</label>
						<input
							id="custom-rule-label"
							type="text"
							list="manual-label-options"
							bind:value={newRuleLabel}
							placeholder="CUSTOM"
							maxlength="40"
							class="w-32 rounded border border-gray-300 px-2.5 py-1.5 font-mono text-xs text-gray-900 uppercase focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
						/>
					</div>

					<button
						type="submit"
						data-testid="add-custom-rule-btn"
						class="rounded bg-purple-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-purple-700 disabled:opacity-50"
						disabled={!newRuleValue.trim()}
					>
						Add Phrase
					</button>
				</div>

				{#if ruleFormError}
					<p
						id="custom-rule-error"
						class="text-xs font-medium text-red-600"
						role="alert"
						aria-live="polite"
						data-testid="custom-rule-error"
					>
						{ruleFormError}
					</p>
				{/if}
			</fieldset>
		</form>

		<!-- Custom Rules List / Table -->
		{#if redactorState.customRuleStore.rules.length === 0}
			<p
				class="rounded border border-dashed border-gray-200 py-4 text-center text-xs text-gray-500"
				data-testid="empty-custom-rules"
			>
				No custom phrases added yet. Add a phrase, exact word, or regex above to redact it
				automatically.
			</p>
		{:else}
			<div class="overflow-x-auto rounded border border-gray-200">
				<table class="min-w-full divide-y divide-gray-200 text-left text-xs">
					<thead class="bg-gray-50 font-semibold text-gray-700">
						<tr>
							<th scope="col" class="px-3 py-2">Type</th>
							<th scope="col" class="px-3 py-2">Phrase / Pattern</th>
							<th scope="col" class="px-3 py-2">Label</th>
							<th scope="col" class="px-3 py-2">Match Case</th>
							<th scope="col" class="px-3 py-2">Enabled</th>
							<th scope="col" class="px-3 py-2 text-right">Actions</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-gray-200 bg-white">
						{#each redactorState.customRuleStore.rules as rule (rule.id)}
							<tr data-testid="custom-rule-row">
								<td class="px-3 py-2 whitespace-nowrap">
									{#if editingRuleId === rule.id}
										<select
											aria-label="Edit rule type"
											bind:value={editRuleType}
											class="rounded border border-gray-300 px-2 py-1 text-xs"
										>
											<option value="PHRASE">PHRASE</option>
											<option value="EXACT">EXACT</option>
											<option value="REGEX">REGEX</option>
										</select>
									{:else}
										<span
											class="inline-block rounded bg-purple-50 px-2 py-0.5 font-mono text-[11px] font-medium text-purple-800"
										>
											{rule.type}
										</span>
									{/if}
								</td>

								<td class="px-3 py-2 font-mono text-gray-900">
									{#if editingRuleId === rule.id}
										<div class="flex flex-col gap-1">
											<input
												type="text"
												aria-label="Edit rule value"
												bind:value={editRuleValue}
												class="w-full rounded border border-gray-300 px-2 py-1 font-mono text-xs"
											/>
											{#if editRuleError}
												<span class=" font-sans text-[11px] text-red-600">{editRuleError}</span>
											{/if}
										</div>
									{:else}
										<span class={!rule.enabled ? 'text-gray-400 line-through' : ''}>
											{rule.value}
										</span>
									{/if}
								</td>

								<td class="px-3 py-2 font-mono whitespace-nowrap" data-testid="custom-rule-label">
									{#if editingRuleId === rule.id}
										<input
											type="text"
											aria-label="Edit rule label"
											list="manual-label-options"
											bind:value={editRuleLabel}
											placeholder="CUSTOM"
											class="w-28 rounded border border-gray-300 px-2 py-1 font-mono text-xs uppercase"
										/>
									{:else}
										<span class={rule.label ? 'text-blue-800' : 'text-gray-400'}
											>[{rule.label ?? 'CUSTOM'}]</span
										>
									{/if}
								</td>

								<td class="px-3 py-2 whitespace-nowrap">
									<input
										type="checkbox"
										aria-label="Match case for {rule.value}"
										checked={rule.caseSensitive}
										onchange={() => redactorState.toggleCustomRuleCaseSensitivity(rule.id)}
										class="rounded border-gray-300 text-purple-600 focus:ring-purple-500"
									/>
								</td>

								<td class="px-3 py-2 whitespace-nowrap">
									<input
										type="checkbox"
										aria-label="Enable rule {rule.value}"
										checked={rule.enabled}
										onchange={() => redactorState.toggleCustomRule(rule.id)}
										class="rounded border-gray-300 text-purple-600 focus:ring-purple-500"
									/>
								</td>

								<td class="px-3 py-2 text-right whitespace-nowrap">
									<div class="inline-flex items-center gap-2">
										{#if editingRuleId === rule.id}
											<button
												type="button"
												onclick={() => saveEditedRule(rule.id)}
												class="font-medium text-blue-600 hover:text-blue-800"
											>
												Save
											</button>
											<button
												type="button"
												onclick={cancelEditingRule}
												class="font-medium text-gray-500 hover:text-gray-700"
											>
												Cancel
											</button>
										{:else}
											<button
												type="button"
												onclick={() => startEditingRule(rule)}
												class="font-medium text-gray-600 hover:text-gray-900"
											>
												Edit
											</button>
											<button
												type="button"
												data-testid="remove-custom-rule-btn"
												onclick={() => redactorState.removeCustomRule(rule.id)}
												class="font-medium text-red-600 hover:text-red-800"
											>
												Remove
											</button>
										{/if}
									</div>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</section>

	<footer class="mt-1 text-center text-xs text-gray-500" data-testid="assistive-tool-disclaimer">
		Auto-redaction is an assistive tool.
	</footer>
</div>
