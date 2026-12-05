# Content Cleaner Util (PII Redactor)

A client-side Svelte 5 application that detects and redacts Personally Identifiable Information (PII) using a hybrid Regex and Web Worker-based NER (Named Entity Recognition) pipeline.

## Features

- **Hybrid Detection Engine**:
  - **Deterministic Regex & Heuristics**: Detects emails, IPv4/IPv6 addresses, API keys / secrets (GitHub, AWS, Stripe, Slack, JWT, UUID), credit card numbers (with Luhn validation), and high-entropy secret tokens.
  - **Machine Learning NER**: In-browser Named Entity Recognition via `@huggingface/transformers` running in a dedicated Web Worker sandbox (WebGPU with WASM fallback).
- **Optional Phone & Address Model**: Tick "Phone & address model" to also run [Piiranha](https://huggingface.co/onnx-community/piiranha-v1-detect-personal-information-ONNX) (one-time ~317 MB download, cached by the browser, runs on WASM). Used only for phone numbers and street addresses, where it performed well; names, organisations and emails stay with the regex engine and BERT. Note: the original Piiranha model is licensed CC BY-NC-ND 4.0 (non-commercial), and it was not trained on Swedish, so Swedish street names are partly missed.
- **Two-Layer Synchronized Editor**: Syntax-highlighted overlay decoupled from the transparent input textarea.
- **Ambiguous Entity Support**: Interactive click-to-toggle redaction for ambiguous proper nouns and medium-confidence detections.
- **Manual Redaction**: Select any text in the editor (drag or double-click) and choose a label. A suggested label (NAME, EMAIL, PHONE, NUMBER, ...) is pre-selected, so typing replaces it and Enter confirms. Every occurrence of the phrase is redacted for the session (kept in memory only), overriding automatic detections, and works with numbered placeholders and Restore (`[CUSTOMER_1]`). Tick "Also save to dictionary" to keep the phrase and its label in the Custom Redaction Dictionary (stored in this browser's IndexedDB) for future sessions. Dictionary rules can also be given a label directly.
- **Verification on Copy**: Pre-copy sanity checks for residual unmasked sensitive data (such as SSNs).

## Development

```sh
npm install
npm run dev
```

## Testing & Quality Checks

```sh
npm run check      # Svelte TypeScript check
npm run lint       # ESLint & Prettier
npm test           # Vitest unit and browser component tests
```

## Building for Production

```sh
npm run build
npm run preview
```

## Deployment

The app is built as a static site using `@sveltejs/adapter-static` and automatically deployed to GitHub Pages via GitHub Actions upon pushes to `main`.
