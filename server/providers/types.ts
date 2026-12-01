export type TranslateProviderId = 'deepl' | 'gemini' | 'mymemory';

export interface ProviderTranslateOptions {
  apiKey: string;
  docType: string;
  targetLanguage: string;
  targetLanguageCode?: string;
  apiUrl?: string;
  ptVariant?: string;
  enVariant?: string;
  contactEmail?: string;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
}

export function redactSecrets(
  input: string,
  knownSecrets: Array<string | undefined> = []
): string {
  let out = input || '';

  for (const secret of knownSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }

  // Google AIza... and AQ.... keys
  out = out.replace(/AIza[0-9A-Za-z_-]{8,}/g, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/AQ\.[0-9A-Za-z._-]{8,}/g, '[REDACTED_GOOGLE_KEY]');

  // DeepL keys (UUID format, optional :fx suffix)
  out = out.replace(
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?::fx)?/gi,
    '[REDACTED_DEEPL_KEY]'
  );

  // Auth headers & query params
  out = out.replace(/DeepL-Auth-Key\s+\S+/gi, 'DeepL-Auth-Key [REDACTED]');
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');

  return out;
}

export class ProviderTranslationError extends Error {
  readonly provider: TranslateProviderId;
  readonly status: number;
  readonly code: string;
  readonly reason: string;
  readonly fallbackable: boolean;

  constructor(params: {
    provider: TranslateProviderId;
    status: number;
    code: string;
    message: string;
    reason: string;
    fallbackable?: boolean;
  }) {
    super(redactSecrets(params.message));
    this.name = 'ProviderTranslationError';
    this.provider = params.provider;
    this.status = params.status;
    this.code = params.code;
    this.reason = redactSecrets(params.reason);
    this.fallbackable = params.fallbackable ?? true;
  }
}
