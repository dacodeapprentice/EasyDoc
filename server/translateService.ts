import {
  translateFields as translateWithDeepL,
  getDeepLUsage,
  resolveDeepLBaseUrl,
} from './providers/deepl.ts';
import { translateFields as translateWithGemini } from './providers/gemini.ts';
import { translateFields as translateWithMyMemory } from './providers/mymemory.ts';
import {
  ProviderTranslationError,
  TranslateProviderId,
  redactSecrets,
} from './providers/types.ts';
import {
  SKIPPED_KEYS,
  isNonTranslatableValue,
  collectTranslatableFields,
  setValueAtPath,
} from '../src/utils/translationFields.ts';

export {
  SKIPPED_KEYS,
  isNonTranslatableValue,
  collectTranslatableFields,
  setValueAtPath,
};

const ALLOWED_DOC_TYPES = new Set<string>([
  'cv',
  'letter',
  'census',
  'receipt',
  'certificate',
]);

export interface TranslateServiceEnv {
  DEEPL_API_KEY?: string;
  GEMINI_API_KEY?: string;
  TRANSLATE_PROVIDER_ORDER?: string;
  DEEPL_API_URL?: string;
  DEEPL_PT_VARIANT?: string;
  DEEPL_EN_VARIANT?: string;
  MYMEMORY_EMAIL?: string;
  TRANSLATE_DIAG?: string;
}

function normalizeSecretKey(value: string | undefined, placeholder: string): string | undefined {
  const cleaned = value?.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned === placeholder) {
    return undefined;
  }
  return cleaned;
}

export function parseProviderOrder(rawOrder?: string): TranslateProviderId[] {
  const defaultOrder: TranslateProviderId[] = ['deepl', 'gemini', 'mymemory'];
  if (!rawOrder || !rawOrder.trim()) {
    return defaultOrder;
  }
  const seen = new Set<TranslateProviderId>();
  const parsed: TranslateProviderId[] = [];
  for (const token of rawOrder.split(',')) {
    const clean = token.trim().toLowerCase();
    if ((clean === 'deepl' || clean === 'gemini' || clean === 'mymemory') && !seen.has(clean)) {
      seen.add(clean);
      parsed.push(clean);
    }
  }
  return parsed.length > 0 ? parsed : defaultOrder;
}

export type TranslateServiceResult =
  | {
      ok: true;
      status: 200;
      data: {
        translatedContent: Record<string, unknown>;
        translatedCount: number;
        targetLanguage: string;
        provider: TranslateProviderId;
      };
    }
  | {
      ok: false;
      status: number;
      error: string;
      code: string;
      details?: string;
    };

function providerDisplayName(id: TranslateProviderId): string {
  if (id === 'deepl') return 'DeepL';
  if (id === 'gemini') return 'Gemini';
  return 'MyMemory (Keyless)';
}

export async function translateDocumentRequest(params: {
  apiKey?: string;
  deeplApiKey?: string;
  env?: TranslateServiceEnv;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  body: unknown;
}): Promise<TranslateServiceResult> {
  const envSource: TranslateServiceEnv = params.env ?? process.env;
  const deeplKey = normalizeSecretKey(
    params.deeplApiKey ?? envSource.DEEPL_API_KEY,
    'MY_DEEPL_API_KEY'
  );
  const geminiKey = normalizeSecretKey(
    params.apiKey ?? envSource.GEMINI_API_KEY,
    'MY_GEMINI_API_KEY'
  );
  const knownSecrets = [deeplKey, geminiKey];

  try {
    const payload =
      params.body && typeof params.body === 'object' && !Array.isArray(params.body)
        ? (params.body as Record<string, unknown>)
        : {};

    const { docType, targetLanguage, targetLanguageCode, content } = payload;

    if (
      typeof docType !== 'string' ||
      !ALLOWED_DOC_TYPES.has(docType) ||
      typeof targetLanguage !== 'string' ||
      !targetLanguage.trim() ||
      targetLanguage.trim().length > 80 ||
      (targetLanguageCode !== undefined &&
        (typeof targetLanguageCode !== 'string' || targetLanguageCode.trim().length > 20)) ||
      !content ||
      typeof content !== 'object' ||
      Array.isArray(content)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid translation request payload.',
        code: 'INVALID_REQUEST',
      };
    }

    const translatableFields: Record<string, string> = {};
    collectTranslatableFields(content, '', translatableFields);
    const keys = Object.keys(translatableFields);

    if (keys.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'No filled text fields to translate. Fill in template fields or load a saved PDF first.',
        code: 'EMPTY_CONTENT',
      };
    }

    const providerOrder = parseProviderOrder(envSource.TRANSLATE_PROVIDER_ORDER);
    const activeProviders = providerOrder.filter((id) => {
      if (id === 'deepl') return Boolean(deeplKey);
      if (id === 'gemini') return Boolean(geminiKey);
      return true; // 'mymemory' requires no API key
    });

    if (activeProviders.length === 0) {
      return {
        ok: false,
        status: 500,
        error:
          'No translation provider API key is configured on the server. Add DEEPL_API_KEY or GEMINI_API_KEY in Vercel (Settings → Environment Variables, then redeploy) or AI Studio (Settings → Secrets).',
        code: 'MISSING_API_KEY',
      };
    }

    const cleanTargetLanguage = targetLanguage.trim();
    const cleanTargetCode =
      typeof targetLanguageCode === 'string' && targetLanguageCode.trim()
        ? targetLanguageCode.trim()
        : undefined;

    const attempts: Array<{
      provider: TranslateProviderId;
      label: string;
      error: ProviderTranslationError;
    }> = [];

    const contactEmail = envSource.MYMEMORY_EMAIL?.trim().replace(/^['"]|['"]$/g, '') || undefined;

    for (let i = 0; i < activeProviders.length; i++) {
      const providerId = activeProviders[i];
      try {
        let mergedTranslations: Record<string, string>;
        if (providerId === 'deepl') {
          mergedTranslations = await translateWithDeepL(translatableFields, {
            apiKey: deeplKey!,
            docType,
            targetLanguage: cleanTargetLanguage,
            targetLanguageCode: cleanTargetCode,
            apiUrl: envSource.DEEPL_API_URL,
            ptVariant: envSource.DEEPL_PT_VARIANT,
            enVariant: envSource.DEEPL_EN_VARIANT,
            retryBaseDelayMs: params.retryBaseDelayMs,
            requestTimeoutMs: params.requestTimeoutMs,
          });
        } else if (providerId === 'gemini') {
          mergedTranslations = await translateWithGemini(translatableFields, {
            apiKey: geminiKey!,
            docType,
            targetLanguage: cleanTargetLanguage,
            targetLanguageCode: cleanTargetCode,
            retryBaseDelayMs: params.retryBaseDelayMs,
            requestTimeoutMs: params.requestTimeoutMs,
          });
        } else {
          mergedTranslations = await translateWithMyMemory(translatableFields, {
            apiKey: '',
            docType,
            targetLanguage: cleanTargetLanguage,
            targetLanguageCode: cleanTargetCode,
            ptVariant: envSource.DEEPL_PT_VARIANT,
            enVariant: envSource.DEEPL_EN_VARIANT,
            contactEmail,
            retryBaseDelayMs: params.retryBaseDelayMs,
            requestTimeoutMs: params.requestTimeoutMs,
          });
        }

        const updatedContent = structuredClone(content) as Record<string, unknown>;
        let translatedCount = 0;

        for (const key of keys) {
          const translatedValue = mergedTranslations[key];
          if (typeof translatedValue === 'string' && translatedValue.trim().length > 0) {
            setValueAtPath(updatedContent, key, translatedValue.trim());
            translatedCount += 1;
          }
        }

        if (translatedCount === 0) {
          throw new ProviderTranslationError({
            provider: providerId,
            status: 400,
            code: 'NO_TRANSLATIONS',
            reason: 'no text could be translated',
            message:
              'No text could be translated. The content may only contain names, dates or technical terms.',
            fallbackable: true,
          });
        }

        return {
          ok: true,
          status: 200,
          data: {
            translatedContent: updatedContent,
            translatedCount,
            targetLanguage: cleanTargetLanguage,
            provider: providerId,
          },
        };
      } catch (err) {
        const providerErr =
          err instanceof ProviderTranslationError
            ? err
            : new ProviderTranslationError({
                provider: providerId,
                status: 500,
                code: 'TRANSLATION_FAILED',
                reason: redactSecrets(
                  err instanceof Error ? err.message : String(err),
                  knownSecrets
                ).slice(0, 120),
                message: redactSecrets(
                  err instanceof Error ? err.message : 'Failed to translate document content.',
                  knownSecrets
                ),
                fallbackable: true,
              });

        attempts.push({
          provider: providerId,
          label: providerDisplayName(providerId),
          error: providerErr,
        });

        if (i < activeProviders.length - 1) {
          console.warn(`[translate] provider=${providerId} code=${providerErr.code}`);
        }
      }
    }

    const lastAttempt = attempts[attempts.length - 1];
    const combinedDetails = redactSecrets(
      attempts.map((a) => `${a.label}: ${a.error.reason}`).join('; '),
      knownSecrets
    );
    const lastMessage = redactSecrets(lastAttempt.error.message, knownSecrets);
    const finalError =
      attempts.length > 1 ? `${lastMessage} (${combinedDetails})` : lastMessage;

    return {
      ok: false,
      status: lastAttempt.error.status,
      error: finalError,
      code: lastAttempt.error.code,
      details: combinedDetails,
    };
  } catch (err) {
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : 'Failed to translate document content.',
      knownSecrets
    );
    console.error('Translation service error:', safeMsg);
    return {
      ok: false,
      status: 500,
      error: safeMsg,
      code: 'TRANSLATION_FAILED',
    };
  }
}

export async function getTranslateDiagnostics(env: TranslateServiceEnv = process.env) {
  const deeplKey = normalizeSecretKey(env.DEEPL_API_KEY, 'MY_DEEPL_API_KEY');
  const geminiKey = normalizeSecretKey(env.GEMINI_API_KEY, 'MY_GEMINI_API_KEY');
  const providerOrder = parseProviderOrder(env.TRANSLATE_PROVIDER_ORDER);

  const deeplConfigured = Boolean(deeplKey);
  const geminiConfigured = Boolean(geminiKey);

  const deeplUsage = deeplKey
    ? await getDeepLUsage({
        apiKey: deeplKey,
        apiUrl: env.DEEPL_API_URL,
      })
    : null;

  return {
    ok: true,
    providerOrder,
    providersConfigured: {
      deepl: deeplConfigured,
      gemini: geminiConfigured,
      mymemory: true,
    },
    deepl: {
      configured: deeplConfigured,
      baseUrl: deeplKey ? resolveDeepLBaseUrl(deeplKey, env.DEEPL_API_URL) : null,
      variants: {
        en: env.DEEPL_EN_VARIANT?.trim().toUpperCase() === 'EN-US' ? 'EN-US' : 'EN-GB',
        pt: env.DEEPL_PT_VARIANT?.trim().toUpperCase() === 'PT-BR' ? 'PT-BR' : 'PT-PT',
      },
      usage: deeplUsage,
    },
    gemini: {
      configured: geminiConfigured,
      model: 'gemini-4-hydrogen',
      apiVersion: 'v1beta',
    },
    mymemory: {
      configured: true,
      keyless: true,
      emailConfigured: Boolean(env.MYMEMORY_EMAIL?.trim()),
    },
  };
}
