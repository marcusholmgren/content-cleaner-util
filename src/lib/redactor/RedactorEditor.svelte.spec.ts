import { page, userEvent } from 'vitest/browser';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import RedactorEditor from './RedactorEditor.svelte';

describe('RedactorEditor.svelte Custom Dictionary UI', () => {
	it('allows a user to add and remove custom redaction phrases', async () => {
		render(RedactorEditor);

		await expect
			.element(page.getByRole('heading', { name: 'Custom Redaction Dictionary' }))
			.toBeInTheDocument();

		const phraseInput = page.getByLabelText('Custom Phrase or Pattern');
		await phraseInput.fill('Project Titan');

		const addButton = page.getByTestId('add-custom-rule-btn');
		await addButton.click();

		// The new phrase appears in the custom dictionary table
		await expect.element(page.getByText('Project Titan')).toBeInTheDocument();

		// Remove the custom phrase
		const removeButton = page.getByTestId('remove-custom-rule-btn');
		await removeButton.click();

		await expect.element(page.getByTestId('empty-custom-rules')).toBeInTheDocument();
	});

	it('disables Copy Redacted while scan is in progress and enables it after completion', async () => {
		render(RedactorEditor);

		const copyBtn = page.getByRole('button', { name: 'Copy Redacted' });
		// Initially empty text, copy should be disabled
		await expect.element(copyBtn).toBeDisabled();

		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('John Doe at Apple');

		// Wait for scan completion
		await expect.element(copyBtn).toBeEnabled();
	});

	it('fails safe when verifyBeforeCopy reports a warning, requiring explicit override', async () => {
		render(RedactorEditor);

		let copiedText = '';
		Object.defineProperty(navigator, 'clipboard', {
			value: {
				writeText: async (text: string) => {
					copiedText = text;
				}
			},
			configurable: true,
			writable: true
		});

		const textarea = page.getByPlaceholder('Paste your text here...');
		// Text containing unmasked SSN which triggers verifySanitizedText warning
		await textarea.fill('My SSN is 123-45-6789.');

		const copyBtn = page.getByRole('button', { name: /Copy Redacted|Copied!/ });
		await expect.element(copyBtn).toBeEnabled();

		// Click Copy Redacted
		await copyBtn.click();

		// Warning banner should appear with warning message and explicit override button
		const warningBanner = page.getByTestId('verification-warning');
		await expect.element(warningBanner).toBeInTheDocument();
		await expect.element(page.getByText('Potential unmasked SSN detected.')).toBeInTheDocument();

		// Fail safe: copiedText should NOT be set, and button should NOT show 'Copied!'
		expect(copiedText).toBe('');
		await expect.element(copyBtn).toHaveTextContent('Copy Redacted');

		// Click the explicit override button
		const overrideBtn = page.getByTestId('copy-override-btn');
		await expect.element(overrideBtn).toBeInTheDocument();
		await overrideBtn.click();

		// Should have copied with override
		expect(copiedText).toBe('My SSN is 123-45-6789.');
		await expect.element(copyBtn).toHaveTextContent('Copied!');
		await expect.element(page.getByTestId('copy-disclaimer-toast')).toBeInTheDocument();
	});

	it('detects Swedish SSN, renders Verification Status Panel, and highlights SSN span on badge hover', async () => {
		render(RedactorEditor);

		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('Personal ID: 811218-9876');

		const statusPanel = page.getByTestId('verification-status-panel');
		await expect.element(statusPanel).toBeInTheDocument();

		const badge = page.getByTestId('verification-report-badge');
		await expect.element(badge).toHaveTextContent('SSN Pattern Detected - 1 Masked');

		const sanitizedPreview = page.getByTestId('sanitized-preview');
		await expect.element(sanitizedPreview).toHaveTextContent('Personal ID: [SSN]');

		// Hovering over the verification badge highlights the SSN span in the twin-layer overlay
		await badge.hover();
		const highlightSpan = page.getByTestId('highlight-layer').getByText('811218-9876');
		await expect.element(highlightSpan).toHaveAttribute('data-verification-highlighted', 'true');
	});

	it('switches to numbered labels and restores a pasted AI reply', async () => {
		render(RedactorEditor);

		await page.getByTestId('label-mode-numbered').click();
		await expect.element(page.getByTestId('empty-mapping')).toBeInTheDocument();

		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('Contact anna@x.se or erik@x.se');

		const preview = page.getByTestId('sanitized-preview');
		await expect.element(preview).toHaveTextContent('Contact [EMAIL_1] or [EMAIL_2]');

		await page.getByLabelText('AI response with placeholders').fill('Reply to [EMAIL_2] first.');
		await expect
			.element(page.getByTestId('restored-output'))
			.toHaveTextContent('Reply to erik@x.se first.');

		await page.getByTestId('clear-mapping-btn').click();
		await expect.element(preview).toHaveTextContent('Contact [EMAIL_1] or [EMAIL_2]');
		await expect.element(page.getByTestId('restored-output')).not.toBeInTheDocument();
	});

	it('redacts a mouse selection with a suggested, pre-selected label that typing replaces', async () => {
		render(RedactorEditor);

		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('Customer Erik Svensson reported it. Erik Svensson again.');
		await expect.element(page.getByRole('button', { name: 'Copy Redacted' })).toBeEnabled();

		// Simulate selecting "Erik Svensson" with the mouse
		const el = textarea.element() as HTMLTextAreaElement;
		const start = el.value.indexOf('Erik Svensson');
		el.focus();
		el.setSelectionRange(start, start + 'Erik Svensson'.length);
		el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

		const bar = page.getByTestId('manual-redaction-bar');
		await expect.element(bar).toBeInTheDocument();
		const label = page.getByTestId('manual-label-input');
		await expect.element(label).toHaveValue('NAME');
		await expect.element(label).toHaveFocus();

		// The suggestion is selected, so typing replaces it
		const input = label.element() as HTMLInputElement;
		expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
		await label.fill('reporter');
		await expect.element(page.getByTestId('manual-label-preview')).toHaveTextContent('[REPORTER]');
		await page.getByTestId('manual-redact-btn').click();

		await expect.element(bar).not.toBeInTheDocument();
		await expect
			.element(page.getByTestId('sanitized-preview'))
			.toHaveTextContent('Customer [REPORTER] reported it. [REPORTER] again.');
		await expect.element(page.getByTestId('manual-redaction-list')).toHaveTextContent('[REPORTER]');

		// Removing it brings the original text back
		await page.getByRole('button', { name: 'Stop redacting Erik Svensson' }).click();
		await expect.element(page.getByTestId('manual-redaction-list')).not.toBeInTheDocument();
	});

	it('cancels the selection bar with Escape', async () => {
		render(RedactorEditor);
		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('Order 4711 shipped');

		const el = textarea.element() as HTMLTextAreaElement;
		el.focus();
		el.setSelectionRange(6, 10);
		el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

		await expect.element(page.getByTestId('manual-label-input')).toHaveValue('NUMBER');
		await userEvent.keyboard('{Escape}');
		await expect.element(page.getByTestId('manual-redaction-bar')).not.toBeInTheDocument();
	});

	it('can also save a selected phrase with its label to the dictionary', async () => {
		render(RedactorEditor);
		const textarea = page.getByPlaceholder('Paste your text here...');
		await textarea.fill('Escalated by Hammarby Hockey today');
		await expect.element(page.getByRole('button', { name: 'Copy Redacted' })).toBeEnabled();

		const el = textarea.element() as HTMLTextAreaElement;
		const start = el.value.indexOf('Hammarby Hockey');
		el.focus();
		el.setSelectionRange(start, start + 'Hammarby Hockey'.length);
		el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

		await page.getByTestId('manual-label-input').fill('team');
		await page.getByTestId('manual-save-to-dictionary').click();
		await page.getByTestId('manual-redact-btn').click();

		await expect
			.element(page.getByTestId('manual-save-message'))
			.toHaveTextContent('Saved "Hammarby Hockey" → [TEAM] in the dictionary.');
		const row = page.getByTestId('custom-rule-row');
		await expect.element(row).toHaveTextContent('Hammarby Hockey');
		await expect.element(page.getByTestId('custom-rule-label')).toHaveTextContent('[TEAM]');
		await expect
			.element(page.getByTestId('sanitized-preview'))
			.toHaveTextContent('Escalated by [TEAM] today');

		await page.getByTestId('remove-custom-rule-btn').click();
		await expect.element(page.getByTestId('empty-custom-rules')).toBeInTheDocument();
	});
});
