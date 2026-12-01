import {
  ProviderTranslateOptions,
  ProviderTranslationError,
  redactSecrets,
} from './types.ts';
import {
  SKIPPED_KEYS,
  NON_LLM_PROTECTED_KEYS as DEEPL_PROTECTED_KEYS,
  isProtectedFieldKey,
  isProtectedTechnicalTerm,
  isProtectedForNonLlm as isProtectedForDeepL,
  normalizeTargetLanguageCode,
} from '../../src/utils/translationFields.ts';

export {
  SKIPPED_KEYS,
  DEEPL_PROTECTED_KEYS,
  isProtectedFieldKey,
  isProtectedTechnicalTerm,
  isProtectedForDeepL,
};

const DEEPL_MAX_TEXTS_PER_REQUEST = 50;
const DEEPL_MAX_BODY_BYTES = 100 * 1024; // Safety margin below 128 KiB hard limit
const DEFAULT_DEEPL_TIMEOUT_MS = 20_000;

export function resolveDeepLBaseUrl(apiKey: string, apiUrlOverride?: string): string {
  const override = apiUrlOverride?.trim().replace(/\/+$/, '');
  if (override) {
    return override;
  }
  return apiKey.trim().endsWith(':fx')
    ? 'https://api-free.deepl.com'
    : 'https://api.deepl.com';
}

export function resolveDeepLTargetLang(params: {
  targetLanguageCode?: string;
  targetLanguage: string;
  ptVariant?: string;
  enVariant?: string;
}): string {
  const baseCode = normalizeTargetLanguageCode(params.targetLanguageCode, params.targetLanguage);
  const enVariant = params.enVariant?.trim().toUpperCase() === 'EN-US' ? 'EN-US' : 'EN-GB';
  const ptVariant = params.ptVariant?.trim().toUpperCase() === 'PT-BR' ? 'PT-BR' : 'PT-PT';

  const map: Record<string, string> = {
    en: enVariant,
    pt: ptVariant,
    es: 'ES',
    fr: 'FR',
    de: 'DE',
    it: 'IT',
    nl: 'NL',
    pl: 'PL',
    sv: 'SV',
    ja: 'JA',
    ko: 'KO',
    zh: 'ZH-HANS',
    ar: 'AR',
  };

  const mapped = map[baseCode];
  if (!mapped) {
    throw new ProviderTranslationError({
      provider: 'deepl',
      status: 400,
      code: 'UNSUPPORTED_LANGUAGE',
      reason: `unsupported language (${params.targetLanguageCode || params.targetLanguage})`,
      message: `Target language "${params.targetLanguage}" is not supported by DeepL.`,
      fallbackable: true,
    });
  }

  return mapped;
}

interface DeepLRequestPayload {
  text: string[];
  target_lang: string;
  preserve_formatting: boolean;
  formality: string;
  context: string;
}

export function createDeepLBatches(
  entries: Array<[string, string]>,
  targetLang: string,
  context: string
): Array<{ keys: string[]; payload: DeepLRequestPayload }> {
  const batches: Array<{ keys: string[]; payload: DeepLRequestPayload }> = [];
  let currentKeys: string[] = [];
  let currentTexts: string[] = [];

  const makePayload = (texts: string[]): DeepLRequestPayload => ({
    text: texts,
    target_lang: targetLang,
    preserve_formatting: true,
    formality: 'prefer_more',
    context,
  });

  for (const [key, value] of entries) {
    if (currentKeys.length > 0) {
      const candidateTexts = [...currentTexts, value];
      const candidateBytes = Buffer.byteLength(
        JSON.stringify(makePayload(candidateTexts)),
        'utf8'
      );
      if (
        currentKeys.length >= DEEPL_MAX_TEXTS_PER_REQUEST ||
        candidateBytes > DEEPL_MAX_BODY_BYTES
      ) {
        batches.push({
          keys: currentKeys,
          payload: makePayload(currentTexts),
        });
        currentKeys = [];
        currentTexts = [];
      }
    }

    currentKeys.push(key);
    currentTexts.push(value);
  }

  if (currentKeys.length > 0) {
    batches.push({
      keys: currentKeys,
      payload: makePayload(currentTexts),
    });
  }

  return batches;
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 15_000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const diff = timestamp - Date.now();
    return diff > 0 ? Math.min(diff, 15_000) : 0;
  }
  return null;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isUnsupportedLanguageBody(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  return (
    lower.includes('target_lang') ||
    lower.includes('language') ||
    lower.includes('not supported') ||
    lower.includes('unsupported')
  );
}

async function sendDeepLBatch(params: {
  endpointUrl: string;
  apiKey: string;
  keys: string[];
  payload: DeepLRequestPayload;
  retryBaseDelayMs: number;
  requestTimeoutMs: number;
}): Promise<Record<string, string>> {
  const maxRetries = 3;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.requestTimeoutMs);

    let response: Response;
    try {
      response = await fetch(params.endpointUrl, {
        method: 'POST',
        headers: {
          Authorization: `DeepL-Auth-Key ${params.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params.payload),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const detail = redactSecrets(
        err instanceof Error ? err.message : String(err),
        [params.apiKey]
      );
      throw new ProviderTranslationError({
        provider: 'deepl',
        status: 502,
        code: 'NETWORK_ERROR',
        reason: isAbort ? 'request timed out' : 'network error',
        message: isAbort
          ? 'DeepL translation request timed out.'
          : `DeepL network error: ${detail || 'connection failed'}`,
        fallbackable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    const rawBody = await response.text().catch(() => '');
    const cleanBody = redactSecrets(rawBody, [params.apiKey]);

    if (response.ok) {
      let parsed: any;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new ProviderTranslationError({
          provider: 'deepl',
          status: 502,
          code: 'INVALID_RESPONSE',
          reason: 'invalid JSON response',
          message: 'DeepL returned invalid JSON.',
          fallbackable: true,
        });
      }

      const translations = parsed?.translations;
      if (!Array.isArray(translations) || translations.length !== params.keys.length) {
        throw new ProviderTranslationError({
          provider: 'deepl',
          status: 502,
          code: 'RESPONSE_MISMATCH',
          reason: 'response count mismatch',
          message: 'DeepL returned an unexpected number of translated items.',
          fallbackable: true,
        });
      }

      const mapped: Record<string, string> = {};
      for (let i = 0; i < params.keys.length; i++) {
        const text = translations[i]?.text;
        mapped[params.keys[i]] = typeof text === 'string' ? text.trim() : '';
      }
      return mapped;
    }

    // Retryable statuses: 429 and 5xx
    if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
      const backoffMs =
        retryAfterMs !== null
          ? retryAfterMs
          : params.retryBaseDelayMs * Math.pow(2, attempt) +
            Math.floor(Math.random() * Math.max(1, Math.round(params.retryBaseDelayMs * 0.2)));
      await sleep(backoffMs);
      continue;
    }

    // Terminal / non-retryable or exhausted errors -> throw ProviderTranslationError
    if (response.status === 456) {
      throw new ProviderTranslationError({
        provider: 'deepl',
        status: 429,
        code: 'QUOTA_EXCEEDED',
        reason: 'quota exceeded (456)',
        message: 'DeepL character quota exceeded (456).',
        fallbackable: true,
      });
    }

    if (response.status === 401 || response.status === 403) {
      throw new ProviderTranslationError({
        provider: 'deepl',
        status: response.status,
        code: response.status === 401 ? 'API_KEY_INVALID' : 'PERMISSION_DENIED',
        reason:
          response.status === 401
            ? 'invalid API key (401)'
            : 'blocked or forbidden key (403)',
        message:
          response.status === 401
            ? 'Invalid DeepL API key. Check DEEPL_API_KEY in Vercel (Settings → Environment Variables) or AI Studio (Settings → Secrets).'
            : 'DeepL API key was blocked or lacks permission (403).',
        fallbackable: true,
      });
    }

    if (response.status === 400) {
      const unsupportedLang = isUnsupportedLanguageBody(cleanBody);
      throw new ProviderTranslationError({
        provider: 'deepl',
        status: 400,
        code: unsupportedLang ? 'UNSUPPORTED_LANGUAGE' : 'BAD_REQUEST',
        reason: unsupportedLang ? 'unsupported language (400)' : 'bad request (400)',
        message: unsupportedLang
          ? `DeepL does not support target language "${params.payload.target_lang}".`
          : `DeepL rejected the request (400): ${cleanBody.slice(0, 140) || 'Bad request'}`,
        fallbackable: true,
      });
    }

    if (response.status === 429) {
      throw new ProviderTranslationError({
        provider: 'deepl',
        status: 429,
        code: 'RATE_LIMITED',
        reason: 'rate limited (429)',
        message: 'DeepL rate limit reached (429). Please try again shortly.',
        fallbackable: true,
      });
    }

    throw new ProviderTranslationError({
      provider: 'deepl',
      status: 502,
      code: 'UPSTREAM_ERROR',
      reason: `server error (${response.status})`,
      message: `DeepL returned HTTP ${response.status}.`,
      fallbackable: true,
    });
  }

  throw new ProviderTranslationError({
    provider: 'deepl',
    status: 502,
    code: 'UPSTREAM_ERROR',
    reason: 'request failed',
    message: 'DeepL translation request failed.',
    fallbackable: true,
  });
}

export async function translateFields(
  fields: Record<string, string>,
  options: ProviderTranslateOptions
): Promise<Record<string, string>> {
  const targetLang = resolveDeepLTargetLang({
    targetLanguageCode: options.targetLanguageCode,
    targetLanguage: options.targetLanguage,
    ptVariant: options.ptVariant,
    enVariant: options.enVariant,
  });

  const unprotectedEntries = Object.entries(fields).filter(
    ([key, value]) => !isProtectedForDeepL(key, value)
  );

  if (unprotectedEntries.length === 0) {
    return {};
  }

  const baseUrl = resolveDeepLBaseUrl(options.apiKey, options.apiUrl);
  const endpointUrl = `${baseUrl}/v2/translate`;
  const context = `Text from a professional ${options.docType} document: job titles, skills, short phrases and paragraphs. Do not translate personal or company names.`;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 1000;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_DEEPL_TIMEOUT_MS;

  const runEntries = async (
    entries: Array<[string, string]>
  ): Promise<Record<string, string>> => {
    const batches = createDeepLBatches(entries, targetLang, context);
    const merged: Record<string, string> = {};

    for (const batch of batches) {
      const batchResult = await sendDeepLBatch({
        endpointUrl,
        apiKey: options.apiKey,
        keys: batch.keys,
        payload: batch.payload,
        retryBaseDelayMs,
        requestTimeoutMs,
      });
      Object.assign(merged, batchResult);
    }

    return merged;
  };

  const results = await runEntries(unprotectedEntries);

  // Second pass: retry any unprotected keys that came back empty
  const emptyEntries = unprotectedEntries.filter(([key]) => !results[key]);
  if (emptyEntries.length > 0) {
    try {
      const retryResults = await runEntries(emptyEntries);
      for (const [key, val] of Object.entries(retryResults)) {
        if (val) {
          results[key] = val;
        }
      }
    } catch {
      // Preserve first-pass translations if second-pass fill fails
    }
  }

  return results;
}

export async function getDeepLUsage(params: {
  apiKey: string;
  apiUrl?: string;
  requestTimeoutMs?: number;
}): Promise<
  | { ok: true; character_count: number; character_limit: number }
  | { ok: false; status?: number; error: string }
> {
  const baseUrl = resolveDeepLBaseUrl(params.apiKey, params.apiUrl);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    params.requestTimeoutMs ?? 10_000
  );

  try {
    const res = await fetch(`${baseUrl}/v2/usage`, {
      method: 'GET',
      headers: {
        Authorization: `DeepL-Auth-Key ${params.apiKey}`,
      },
      signal: controller.signal,
    });

    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: redactSecrets(text || `HTTP ${res.status}`, [params.apiKey]).slice(0, 160),
      };
    }

    const parsed = JSON.parse(text) as {
      character_count?: number;
      character_limit?: number;
    };
    return {
      ok: true,
      character_count: Number(parsed.character_count ?? 0),
      character_limit: Number(parsed.character_limit ?? 0),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: redactSecrets(
        err instanceof Error ? err.message : String(err),
        [params.apiKey]
      ).slice(0, 160),
    };
  } finally {
    clearTimeout(timer);
  }
}
