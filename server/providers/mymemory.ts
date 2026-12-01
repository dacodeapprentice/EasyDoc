import {
  ProviderTranslateOptions,
  ProviderTranslationError,
  redactSecrets,
} from './types.ts';
import {
  isProtectedForNonLlm,
  normalizeTargetLanguageCode,
} from '../../src/utils/translationFields.ts';

const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const MYMEMORY_MAX_CHUNK_BYTES = 450; // Safe margin under MyMemory's 500-byte query limit
const DEFAULT_TIMEOUT_MS = 15_000;

export function resolveMyMemoryTargetLang(params: {
  targetLanguageCode?: string;
  targetLanguage: string;
  ptVariant?: string;
  enVariant?: string;
}): string {
  const baseCode = normalizeTargetLanguageCode(params.targetLanguageCode, params.targetLanguage);
  const enVariant = params.enVariant?.trim().toUpperCase() === 'EN-US' ? 'en-US' : 'en-GB';
  const ptVariant = params.ptVariant?.trim().toUpperCase() === 'PT-BR' ? 'pt-BR' : 'pt-PT';

  const map: Record<string, string> = {
    en: enVariant,
    pt: ptVariant,
    es: 'es',
    fr: 'fr',
    de: 'de',
    it: 'it',
    nl: 'nl',
    pl: 'pl',
    sv: 'sv',
    ja: 'ja',
    ko: 'ko',
    zh: 'zh-CN',
    ar: 'ar',
  };

  const mapped = map[baseCode];
  if (!mapped) {
    throw new ProviderTranslationError({
      provider: 'mymemory',
      status: 400,
      code: 'UNSUPPORTED_LANGUAGE',
      reason: `unsupported language (${params.targetLanguageCode || params.targetLanguage})`,
      message: `Target language "${params.targetLanguage}" is not supported by MyMemory.`,
      fallbackable: true,
    });
  }

  return mapped;
}

export function splitTextIntoByteChunks(
  text: string,
  maxBytes = MYMEMORY_MAX_CHUNK_BYTES
): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (Buffer.byteLength(remaining, 'utf8') > maxBytes) {
    // Find largest character index whose UTF-8 byte length <= maxBytes
    let end = Math.min(remaining.length, maxBytes);
    while (end > 1 && Buffer.byteLength(remaining.slice(0, end), 'utf8') > maxBytes) {
      end--;
    }

    const window = remaining.slice(0, end);
    // Prefer splitting cleanly at paragraph, sentence, or whitespace boundary
    const minBreak = Math.floor(end * 0.45);
    let splitIdx = Math.max(
      window.lastIndexOf('\n'),
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('; '),
      window.lastIndexOf(', ')
    );
    if (splitIdx >= minBreak) {
      // Include trailing delimiter character on sentence punctuation
      if (window[splitIdx] !== '\n') {
        splitIdx += 1;
      }
    } else {
      const spaceIdx = window.lastIndexOf(' ');
      splitIdx = spaceIdx >= minBreak ? spaceIdx : end;
    }

    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) {
      chunks.push(piece);
    }
    remaining = remaining.slice(splitIdx).trimStart();
  }

  if (remaining.trim()) {
    chunks.push(remaining.trim());
  }

  return chunks.length > 0 ? chunks : [text];
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function queryMyMemorySegment(params: {
  text: string;
  sourceLang: string;
  targetLang: string;
  contactEmail?: string;
  retryBaseDelayMs: number;
  requestTimeoutMs: number;
}): Promise<{ translatedText: string; detectedLanguage?: string }> {
  const maxRetries = 2;
  const langPair = `${params.sourceLang}|${params.targetLang}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const url = new URL(MYMEMORY_ENDPOINT);
    url.searchParams.set('q', params.text);
    url.searchParams.set('langpair', langPair);
    if (params.contactEmail?.trim()) {
      url.searchParams.set('de', params.contactEmail.trim());
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.requestTimeoutMs);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (attempt < maxRetries) {
        await sleep(params.retryBaseDelayMs * Math.pow(2, attempt));
        continue;
      }
      throw new ProviderTranslationError({
        provider: 'mymemory',
        status: 502,
        code: 'NETWORK_ERROR',
        reason: isAbort ? 'request timed out' : 'network error',
        message: isAbort
          ? 'Keyless translation request timed out.'
          : `Keyless translation network error: ${redactSecrets(
              err instanceof Error ? err.message : String(err)
            )}`,
        fallbackable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    const rawBody = await res.text().catch(() => '');
    let parsed: any = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }

    const apiStatus = Number(parsed?.responseStatus ?? res.status);
    const translatedText =
      typeof parsed?.responseData?.translatedText === 'string'
        ? parsed.responseData.translatedText
        : '';
    const responseDetails =
      typeof parsed?.responseDetails === 'string' ? parsed.responseDetails : '';
    const hasWarningText =
      translatedText.trim().toUpperCase().includes('MYMEMORY WARNING') ||
      responseDetails.trim().toUpperCase().includes('MYMEMORY WARNING');
    const isQuotaFinished = Boolean(parsed?.quotaFinished) || hasWarningText;
    const isQuotaStatus = apiStatus === 429 || res.status === 429;

    if (isQuotaFinished || isQuotaStatus) {
      if (attempt < maxRetries && isQuotaStatus && !isQuotaFinished) {
        await sleep(params.retryBaseDelayMs * Math.pow(2, attempt));
        continue;
      }
      throw new ProviderTranslationError({
        provider: 'mymemory',
        status: 429,
        code: 'QUOTA_EXCEEDED',
        reason: 'free daily limit reached (429)',
        message:
          'Free keyless translation daily limit reached. Try again later, or use Chrome/Edge desktop or add a DeepL/Gemini key.',
        fallbackable: true,
      });
    }

    if ((res.status >= 500 || apiStatus >= 500) && attempt < maxRetries) {
      await sleep(params.retryBaseDelayMs * Math.pow(2, attempt));
      continue;
    }

    if (!res.ok || apiStatus >= 400) {
      const details =
        typeof parsed?.responseDetails === 'string' && parsed.responseDetails
          ? parsed.responseDetails
          : `HTTP ${res.status || apiStatus}`;
      throw new ProviderTranslationError({
        provider: 'mymemory',
        status: res.status >= 400 && res.status < 500 ? res.status : 502,
        code: 'UPSTREAM_ERROR',
        reason: `MyMemory error (${apiStatus})`,
        message: `MyMemory translation failed: ${redactSecrets(details).slice(0, 140)}`,
        fallbackable: true,
      });
    }

    const cleanedText = translatedText.trim();
    if (!parsed || typeof parsed !== 'object' || !cleanedText) {
      if (attempt < maxRetries) {
        await sleep(params.retryBaseDelayMs * Math.pow(2, attempt));
        continue;
      }
      throw new ProviderTranslationError({
        provider: 'mymemory',
        status: 502,
        code: 'UPSTREAM_ERROR',
        reason: 'empty or invalid response',
        message: 'MyMemory returned an empty or invalid response.',
        fallbackable: true,
      });
    }

    return {
      translatedText: cleanedText,
      detectedLanguage:
        typeof parsed?.responseData?.detectedLanguage === 'string'
          ? parsed.responseData.detectedLanguage.trim()
          : undefined,
    };
  }

  throw new ProviderTranslationError({
    provider: 'mymemory',
    status: 502,
    code: 'UPSTREAM_ERROR',
    reason: 'request failed',
    message: 'Keyless translation request failed.',
    fallbackable: true,
  });
}

async function translateSingleField(params: {
  text: string;
  sourceLang: string;
  targetLang: string;
  contactEmail?: string;
  retryBaseDelayMs: number;
  requestTimeoutMs: number;
  memo: Map<string, string>;
}): Promise<{ translatedText: string; detectedLanguage?: string }> {
  const cacheKey = `${params.sourceLang}|${params.targetLang}|${params.text}`;
  const cached = params.memo.get(cacheKey);
  if (cached !== undefined) {
    return { translatedText: cached };
  }

  const chunks = splitTextIntoByteChunks(params.text, MYMEMORY_MAX_CHUNK_BYTES);
  const outParts: string[] = [];
  let firstDetected: string | undefined;

  for (const chunk of chunks) {
    const res = await queryMyMemorySegment({
      text: chunk,
      sourceLang: params.sourceLang,
      targetLang: params.targetLang,
      contactEmail: params.contactEmail,
      retryBaseDelayMs: params.retryBaseDelayMs,
      requestTimeoutMs: params.requestTimeoutMs,
    });
    if (!firstDetected && res.detectedLanguage) {
      firstDetected = res.detectedLanguage;
    }
    outParts.push(res.translatedText);
  }

  const joined = outParts.join(' ').replace(/\s+\n/g, '\n').trim();
  if (joined) {
    params.memo.set(cacheKey, joined);
  }
  return { translatedText: joined, detectedLanguage: firstDetected };
}

export async function translateFields(
  fields: Record<string, string>,
  options: ProviderTranslateOptions
): Promise<Record<string, string>> {
  const targetLang = resolveMyMemoryTargetLang({
    targetLanguageCode: options.targetLanguageCode,
    targetLanguage: options.targetLanguage,
    ptVariant: options.ptVariant,
    enVariant: options.enVariant,
  });

  const unprotectedEntries = Object.entries(fields).filter(
    ([key, value]) => !isProtectedForNonLlm(key, value)
  );

  if (unprotectedEntries.length === 0) {
    return {};
  }

  const retryBaseDelayMs = options.retryBaseDelayMs ?? 350;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const memo = new Map<string, string>();
  const results: Record<string, string> = {};

  // Translate the longest field first to reliably detect the document's primary language
  // so short fragments like "BSc Design" translate consistently using that source language.
  const sortedByLength = [...unprotectedEntries].sort(
    (a, b) => b[1].length - a[1].length
  );
  const [anchorKey, anchorText] = sortedByLength[0];
  const anchorRes = await translateSingleField({
    text: anchorText,
    sourceLang: 'Autodetect',
    targetLang,
    contactEmail: options.contactEmail,
    retryBaseDelayMs,
    requestTimeoutMs,
    memo,
  });
  results[anchorKey] = anchorRes.translatedText;

  const targetBase = targetLang.split('-')[0].toLowerCase();
  const detectedBase = anchorRes.detectedLanguage?.split('-')[0]?.toLowerCase();
  const sourceLang =
    detectedBase && /^[a-z]{2,3}$/.test(detectedBase) && detectedBase !== targetBase
      ? detectedBase
      : 'Autodetect';

  const remaining = unprotectedEntries.filter(([k]) => k !== anchorKey);
  const concurrency = 3;
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < remaining.length) {
      const idx = nextIdx++;
      const [key, value] = remaining[idx];
      const translated = await translateSingleField({
        text: value,
        sourceLang,
        targetLang,
        contactEmail: options.contactEmail,
        retryBaseDelayMs,
        requestTimeoutMs,
        memo,
      });
      results[key] = translated.translatedText;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, remaining.length) }, () => worker())
  );

  // Second pass for any field that came back empty
  const emptyEntries = unprotectedEntries.filter(([key]) => !results[key]);
  for (const [key, value] of emptyEntries) {
    try {
      const retry = await translateSingleField({
        text: value,
        sourceLang: 'Autodetect',
        targetLang,
        contactEmail: options.contactEmail,
        retryBaseDelayMs,
        requestTimeoutMs,
        memo,
      });
      if (retry.translatedText) {
        results[key] = retry.translatedText;
      }
    } catch {
      // Preserve first-pass results if second-pass fill fails
    }
  }

  return results;
}
