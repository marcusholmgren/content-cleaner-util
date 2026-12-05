import {
	AutoModelForTokenClassification,
	AutoTokenizer,
	pipeline,
	env
} from '@huggingface/transformers';
import {
	RegexEngine,
	CustomRuleEngine,
	ConflictResolver,
	buildVerificationReports,
	createZeroMaskedBuffer,
	splitIntoChunks,
	shouldSkipChunk,
	alignAndNormalizeNerTokens,
	encodeEntitiesToBuffer,
	type RawNerToken
} from '../Engine';
import { PII_MAX_TOKENS, PII_MODEL_ID, alignPiiTokens, type PiiToken } from '../PiiAligner';
import type {
	HostMessage,
	RedactionEntity,
	RuntimeDevice,
	ScanConfig,
	ScanResultPayload,
	WorkerMessage
} from '../types';

// Force browser execution constraints
env.allowLocalModels = false;
env.useBrowserCache = true;

type ClassifierFn = (
	text: string,
	options?: { ignore_labels?: string[] }
) => Promise<RawNerToken[]>;

let classifierPromise: Promise<ClassifierFn> | null = null;
let activeDevice: RuntimeDevice = 'regex-only';
const customRuleEngine = new CustomRuleEngine();

const DEFAULT_MODEL_ID = 'Xenova/bert-base-NER';

/**
 * Probe whether WebGPU is genuinely usable (adapter + device can be acquired).
 * Note: Checking `'gpu' in navigator` alone is insufficient in Chrome on Linux/Windows
 * without WebGPU enabled, where `navigator.gpu` exists but `requestAdapter()` returns `null`.
 * Calling `pipeline(..., { device: 'webgpu' })` when `requestAdapter()` returns `null`
 * permanently rejects Transformers.js's internal `webInitChain` promise, breaking WASM fallback.
 */
async function isWebGpuFunctional(): Promise<boolean> {
	try {
		if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
			return false;
		}
		const gpu = navigator.gpu as {
			requestAdapter?: () => Promise<{
				requestDevice?: () => Promise<{ destroy?: () => void } | null>;
			} | null>;
		};
		if (typeof gpu.requestAdapter !== 'function') {
			return false;
		}
		const adapter = await gpu.requestAdapter();
		if (!adapter || typeof adapter.requestDevice !== 'function') {
			return false;
		}
		const device = await adapter.requestDevice();
		if (!device) {
			return false;
		}
		device.destroy?.();
		return true;
	} catch {
		return false;
	}
}

async function initClassifier(): Promise<ClassifierFn> {
	const useWebGpu = await isWebGpuFunctional();
	const device: 'webgpu' | 'wasm' = useWebGpu ? 'webgpu' : 'wasm';

	try {
		const instance = await pipeline('token-classification', DEFAULT_MODEL_ID, {
			device,
			dtype: 'q8'
		});
		activeDevice = device;
		self.postMessage({
			type: 'MODEL_READY',
			device
		} satisfies HostMessage);
		return instance as unknown as ClassifierFn;
	} catch (err) {
		classifierPromise = null;
		throw err;
	}
}

/**
 * Optional second model (Piiranha) for phone numbers and street addresses. Loaded on demand and
 * independent of the BERT classifier, so a failure here never affects the other detectors.
 * Always runs on WASM: DeBERTa-v2 on WebGPU has not been verified.
 */
interface PiiModel {
	/** Returns per-token labels for `text`, plus the token count. */
	classify(text: string): Promise<{ tokens: PiiToken[]; tokenCount: number }>;
}

let piiModelPromise: Promise<PiiModel> | null = null;

async function initPiiModel(): Promise<PiiModel> {
	try {
		const tokenizer = await AutoTokenizer.from_pretrained(PII_MODEL_ID);
		const model = await AutoModelForTokenClassification.from_pretrained(PII_MODEL_ID, {
			device: 'wasm',
			dtype: 'q8'
		});
		const id2label = (model.config as { id2label?: Record<number, string> }).id2label ?? {};

		return {
			async classify(text) {
				const inputs = tokenizer(text, { padding: false, truncation: false });
				const ids = Array.from(inputs.input_ids.data as ArrayLike<bigint | number>, Number);
				const logits = (await model(inputs)).logits;
				const classes = logits.dims[2] as number;
				const data = logits.data as Float32Array;

				const tokens: PiiToken[] = [];
				for (let j = 0; j < ids.length; j++) {
					let best = 0;
					let bestValue = -Infinity;
					for (let c = 0; c < classes; c++) {
						const v = data[j * classes + c];
						if (v > bestValue) {
							bestValue = v;
							best = c;
						}
					}
					let sum = 0;
					for (let c = 0; c < classes; c++) sum += Math.exp(data[j * classes + c] - bestValue);
					tokens.push({
						label: id2label[best] ?? 'O',
						score: 1 / sum,
						text: tokenizer.decode([ids[j]], { skip_special_tokens: true })
					});
				}
				return { tokens, tokenCount: ids.length };
			}
		};
	} catch (err) {
		piiModelPromise = null;
		throw err;
	}
}

function getPiiModel(): Promise<PiiModel> {
	if (!piiModelPromise) piiModelPromise = initPiiModel();
	return piiModelPromise;
}

/** Splits at the whitespace closest to the middle; returns null when there is nothing to split. */
function splitInHalf(text: string): number | null {
	const mid = Math.floor(text.length / 2);
	for (let d = 0; d < mid; d++) {
		for (const i of [mid - d, mid + d]) {
			if (i > 0 && i < text.length && /\s/.test(text[i])) return i;
		}
	}
	return null;
}

/** Runs Piiranha on a chunk, halving it until every piece fits the model's 256-token context. */
async function classifyPiiChunk(
	model: PiiModel,
	chunkText: string,
	chunkOffset: number,
	fullText: string,
	config: ScanConfig
): Promise<RedactionEntity[]> {
	const { tokens, tokenCount } = await model.classify(chunkText);
	if (tokenCount > PII_MAX_TOKENS) {
		const at = splitInHalf(chunkText);
		if (at !== null) {
			return [
				...(await classifyPiiChunk(model, chunkText.slice(0, at), chunkOffset, fullText, config)),
				...(await classifyPiiChunk(model, chunkText.slice(at), chunkOffset + at, fullText, config))
			];
		}
	}
	return alignPiiTokens(tokens, chunkText, chunkOffset, fullText, config);
}

async function getClassifier(): Promise<ClassifierFn> {
	if (!classifierPromise) {
		classifierPromise = initClassifier();
	}
	return classifierPromise;
}

self.onmessage = async (e: MessageEvent<WorkerMessage>) => {
	const data = e.data;
	if (!data) return;

	if (data.type === 'SYNC_CUSTOM_RULES') {
		customRuleEngine.compile(Array.isArray(data.rules) ? data.rules : []);
		return;
	}

	if (data.type !== 'SCAN_PAYLOAD') return;

	const { jobId, text, config } = data;
	const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

	try {
		if (!text || text.trim().length === 0) {
			const emptyBuffer = new Int32Array(0);
			self.postMessage(
				{
					type: 'SCAN_SUCCESS',
					jobId,
					entities: [],
					verificationReports: [],
					buffer: emptyBuffer,
					runtimeDevice: activeDevice,
					durationMs: 0
				} satisfies ScanResultPayload,
				{ transfer: [emptyBuffer.buffer] }
			);
			return;
		}

		// Stage 1a: Synchronous Deterministic Regex & High-Entropy Pass
		const regexStartTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
		const regexEntities = RegexEngine.scan(text, config);
		const regexDuration =
			(typeof performance !== 'undefined' ? performance.now() : Date.now()) - regexStartTime;

		// Stage 1b: User Custom Rules (Aho-Corasick + Pre-compiled SafeRegex)
		const customEntities = customRuleEngine.scan(text, config);

		const nerEntities: RedactionEntity[] = [];

		const enabledTypes = config?.enabledTypes ?? [];
		const nerRequested =
			enabledTypes.length === 0 ||
			enabledTypes.some((t) => ['PER', 'ORG', 'LOC', 'AMBIGUOUS_PER', 'AMBIGUOUS_ORG'].includes(t));

		// Stage 2: Probabilistic NER Pass with Zero-Masking (skips both Regex and Custom Rule spans)
		if (nerRequested) {
			const zeroMaskedText = createZeroMaskedBuffer(text, [...regexEntities, ...customEntities]);
			const chunks = splitIntoChunks(zeroMaskedText, 384, 64);
			const eligibleChunks = chunks.filter((chunk) => !shouldSkipChunk(chunk.text));

			if (eligibleChunks.length > 0) {
				try {
					const classifier = await getClassifier();
					for (const chunk of eligibleChunks) {
						const rawTokens = await classifier(chunk.text, {
							ignore_labels: ['O']
						});
						const aligned = alignAndNormalizeNerTokens(
							Array.isArray(rawTokens) ? rawTokens : [],
							chunk.text,
							chunk.startOffset,
							text,
							config
						);
						nerEntities.push(...aligned);
					}
				} catch (err) {
					activeDevice = 'regex-only';
					console.error('NER Inference failed, returning regex results only', err);
				}
			}
		}

		// Stage 2b (opt-in): Piiranha for phone numbers and street addresses
		const piiRequested =
			config?.extendedModel === true &&
			(enabledTypes.length === 0 || enabledTypes.some((t) => t === 'PHONE' || t === 'ADDRESS'));

		if (piiRequested) {
			try {
				const piiModel = await getPiiModel();
				const zeroMaskedText = createZeroMaskedBuffer(text, [...regexEntities, ...customEntities]);
				for (const chunk of splitIntoChunks(zeroMaskedText, 100, 16)) {
					if (shouldSkipChunk(chunk.text)) continue;
					nerEntities.push(
						...(await classifyPiiChunk(piiModel, chunk.text, chunk.startOffset, text, config))
					);
				}
			} catch (err) {
				console.error('Piiranha inference failed, continuing without it', err);
			}
		}

		// Stage 3: Conflict Resolution and Boundary Clamping (REGEX > CUSTOM > NER)
		const resolvedEntities = ConflictResolver.resolve([
			...regexEntities,
			...customEntities,
			...nerEntities
		]);
		const verificationReports = buildVerificationReports(
			text,
			resolvedEntities,
			regexDuration,
			config
		);
		const buffer = encodeEntitiesToBuffer(resolvedEntities);
		const durationMs = Math.max(
			0,
			Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startTime)
		);

		self.postMessage(
			{
				type: 'SCAN_SUCCESS',
				jobId,
				entities: resolvedEntities,
				verificationReports,
				buffer,
				runtimeDevice: activeDevice,
				durationMs
			} satisfies ScanResultPayload,
			{ transfer: [buffer.buffer] }
		);
	} catch (err) {
		self.postMessage({
			type: 'SCAN_ERROR',
			jobId,
			error: err instanceof Error ? err.message : String(err)
		} satisfies HostMessage);
	}
};
