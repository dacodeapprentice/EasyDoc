import { GoogleGenAI } from '@google/genai';
import {
  ProviderTranslateOptions,
  ProviderTranslationError,
  redactSecrets,
} from './types.ts';

export function buildTranslationSystemInstruction(targetLanguage: string): string {
  const cleanLang = targetLanguage.trim();
  return [
    `You are a professional multilingual CV and business document translator.`,
    `Translate all string values in the input JSON dictionary into ${cleanLang}.`,
    `Strict rules:`,
    `1. Return ONLY a valid JSON object containing the exact same keys as the input JSON.`,
    `2. Translate job titles, professional summaries, work experience roles, responsibilities/highlights, skills, spoken language names/proficiency labels, academic degrees, locations/country names, and correspondence text naturally using idiomatic ${cleanLang} terminology suitable for job applications and official documents.`,
    `3. Keep people's personal names (such as fullName, senderName, recipientName, customerName, signatory names) and company/university proper names recognizable in their original spelling unless translating a generic descriptor word.`,
    `4. Preserve any ISO dates (YYYY-MM-DD), numbers, symbols, punctuation, or formatting tokens inside strings, translating only surrounding words (for example "2021-03-01 – Present" -> keep "2021-03-01 –" and translate "Present").`,
    `5. Do not add extra keys, explanations, or markdown formatting.`,
  ].join('\n');
}

export function chunkTranslatableFields(
  fields: Record<string, string>,
  maxKeysPerChunk = 25,
  maxCharsPerChunk = 6000
): Array<Record<string, string>> {
  const entries = Object.entries(fields);
  if (entries.length === 0) return [];

  const chunks: Array<Record<string, string>> = [];
  let currentChunk: Record<string, string> = {};
  let currentKeyCount = 0;
  let currentCharCount = 0;

  for (const [key, value] of entries) {
    const entryChars = key.length + value.length + 12;
    if (
      currentKeyCount > 0 &&
      (currentKeyCount >= maxKeysPerChunk || currentCharCount + entryChars > maxCharsPerChunk)
    ) {
      chunks.push(currentChunk);
      currentChunk = {};
      currentKeyCount = 0;
      currentCharCount = 0;
    }
    currentChunk[key] = value;
    currentKeyCount += 1;
    currentCharCount += entryChars;
  }

  if (currentKeyCount > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

export function extractGeminiErrorDetails(
  err: unknown,
  knownSecrets: Array<string | undefined> = []
): { status: number; message: string; code: string; reason: string } {
  const rawMessage = redactSecrets(
    err instanceof Error ? err.message : String(err),
    knownSecrets
  );
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes('401') ||
    lower.includes('unauthenticated') ||
    lower.includes('access_token_type_unsupported') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid')
  ) {
    return {
      status: 401,
      code: 'API_KEY_INVALID',
      reason: 'invalid API key (401)',
      message:
        'Invalid or missing Gemini API key. Check GEMINI_API_KEY in Vercel (Settings → Environment Variables) or AI Studio (Settings → Secrets).',
    };
  }

  if (lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      reason: 'permission denied (403)',
      message:
        'Gemini API permission denied (403). Verify that your GEMINI_API_KEY has Generative Language API access enabled.',
    };
  }

  if (lower.includes('429') || lower.includes('quota') || lower.includes('rate limit')) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      reason: 'rate limited (429)',
      message: 'Translation rate limit reached. Please wait a moment and try again.',
    };
  }

  if (lower.includes('404') || lower.includes('not_found')) {
    return {
      status: 502,
      code: 'MODEL_NOT_FOUND',
      reason: 'model unavailable (404)',
      message: 'Translation model is temporarily unavailable. Please try again shortly.',
    };
  }

  return {
    status: 500,
    code: 'TRANSLATION_FAILED',
    reason: rawMessage ? rawMessage.slice(0, 120) : 'translation failed',
    message: rawMessage || 'Failed to translate document content.',
  };
}

function parseTranslationJson(rawText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const cleaned = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    parsed = JSON.parse(cleaned);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Translation model returned an unexpected JSON structure.');
  }

  return parsed as Record<string, unknown>;
}

export async function translateFields(
  fields: Record<string, string>,
  options: ProviderTranslateOptions
): Promise<Record<string, string>> {
  const keys = Object.keys(fields);
  if (keys.length === 0) {
    return {};
  }

  const retryBaseDelayMs = options.retryBaseDelayMs ?? 400;

  try {
    const ai = new GoogleGenAI({
      apiKey: options.apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const cleanTargetLanguage = options.targetLanguage.trim();
    const systemInstruction = buildTranslationSystemInstruction(cleanTargetLanguage);

    const callWithRetry = async (chunkJson: string) => {
      const maxAttempts = 3;
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: chunkJson,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
            },
          });
        } catch (err) {
          lastError = err;
          const details = extractGeminiErrorDetails(err, [options.apiKey]);
          const isTransient = details.status === 429 || details.status >= 500;
          if (!isTransient || details.code === 'MODEL_NOT_FOUND' || attempt === maxAttempts) {
            throw err;
          }
          await new Promise((resolve) =>
            setTimeout(resolve, retryBaseDelayMs * Math.pow(2, attempt - 1))
          );
        }
      }
      throw lastError;
    };

    const runPass = async (passFields: Record<string, string>): Promise<Record<string, string>> => {
      const chunks = chunkTranslatableFields(passFields);
      const passResults: Record<string, string> = {};

      for (const chunk of chunks) {
        const response = await callWithRetry(JSON.stringify(chunk));
        const rawText = response.text;
        if (!rawText) {
          throw new ProviderTranslationError({
            provider: 'gemini',
            status: 502,
            code: 'EMPTY_MODEL_RESPONSE',
            reason: 'empty model response',
            message: 'Empty response received from translation model.',
            fallbackable: true,
          });
        }

        const parsedChunk = parseTranslationJson(rawText);
        for (const key of Object.keys(chunk)) {
          const val = parsedChunk[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            passResults[key] = val.trim();
          }
        }
      }

      return passResults;
    };

    const results = await runPass(fields);

    // Second pass: retry any keys that came back missing or empty
    const missingFields: Record<string, string> = {};
    for (const key of keys) {
      if (!results[key]) {
        missingFields[key] = fields[key];
      }
    }

    if (Object.keys(missingFields).length > 0) {
      try {
        const retryResults = await runPass(missingFields);
        Object.assign(results, retryResults);
      } catch {
        // Keep whatever succeeded in the first pass if second-pass fill fails cleanly
      }
    }

    return results;
  } catch (err) {
    if (err instanceof ProviderTranslationError) {
      throw err;
    }
    const details = extractGeminiErrorDetails(err, [options.apiKey]);
    throw new ProviderTranslationError({
      provider: 'gemini',
      status: details.status,
      code: details.code,
      reason: details.reason,
      message: details.message,
      fallbackable: true,
    });
  }
}
