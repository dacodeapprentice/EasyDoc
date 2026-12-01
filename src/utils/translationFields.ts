export const SKIPPED_KEYS = new Set<string>([
  'id',
  'photoUrl',
  'logoUrl',
  'sealUrl',
  'email',
  'senderEmail',
  'businessEmail',
  'customerEmail',
  'website',
  'phone',
  'senderPhone',
  'date',
  'surveyDate',
  'issueDate',
  'dateOfAward',
  'censusCode',
  'receiptNumber',
  'certificateId',
  'transactionRef',
  'businessTaxId',
]);

export const NON_LLM_PROTECTED_KEYS = new Set<string>([
  ...SKIPPED_KEYS,
  // Personal names
  'fullName',
  'senderName',
  'recipientName',
  'customerName',
  'headOfHousehold',
  'enumeratorName',
  'supervisorSignatureRef',
  'primarySignatoryName',
  'secondarySignatoryName',
  'cashierOrAgent',
  // Company / organization / institution names
  'businessName',
  'senderCompany',
  'recipientCompany',
  'customerCompany',
  'company',
  'institution',
  'issuingOrganization',
  // Street / mailing / residential addresses
  'senderAddress',
  'recipientAddress',
  'businessAddress',
  'residentialAddress',
  'customerAddress',
]);

const KNOWN_PRODUCT_TERMS = new Set<string>([
  'figma',
  'react',
  'react native',
  'angular',
  'vue',
  'svelte',
  'solid',
  'astro',
  'remix',
  'nuxt',
  'vite',
  'webpack',
  'esbuild',
  'babel',
  'docker',
  'kubernetes',
  'terraform',
  'ansible',
  'jenkins',
  'python',
  'ruby',
  'rust',
  'swift',
  'kotlin',
  'scala',
  'elixir',
  'haskell',
  'clojure',
  'dart',
  'flutter',
  'django',
  'flask',
  'rails',
  'laravel',
  'symfony',
  'spring',
  'express',
  'tailwind',
  'tailwind css',
  'bootstrap',
  'sass',
  'less',
  'redux',
  'zustand',
  'prisma',
  'drizzle',
  'postgres',
  'mysql',
  'sqlite',
  'redis',
  'kafka',
  'elasticsearch',
  'firebase',
  'supabase',
  'vercel',
  'netlify',
  'heroku',
  'stripe',
  'jira',
  'notion',
  'slack',
  'trello',
  'asana',
  'linear',
  'confluence',
  'sketch',
  'photoshop',
  'adobe photoshop',
  'illustrator',
  'adobe illustrator',
  'indesign',
  'premiere',
  'blender',
  'unity',
  'unreal',
  'tableau',
  'looker',
  'snowflake',
  'databricks',
  'hadoop',
  'spark',
  'excel',
  'microsoft excel',
  'powerpoint',
  'outlook',
  'salesforce',
  'hubspot',
  'zendesk',
  'shopify',
  'magento',
  'linux',
  'ubuntu',
  'debian',
  'windows',
  'android',
  'safari',
  'chrome',
  'firefox',
  'git',
  'vs code',
  'google analytics',
]);

const FORBIDDEN_PATH_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

export function isNonTranslatableValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  // Pure email
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return true;
  // Pure URL
  if (/^https?:\/\/\S+$/i.test(trimmed)) return true;
  // Pure ISO date or ISO period without words (e.g. "2024-05-01" or "2020-01-01 – 2024-05-01")
  if (/^\d{4}-\d{2}-\d{2}(\s*[–\-—to]+\s*\d{4}-\d{2}-\d{2})?$/.test(trimmed)) return true;
  // Pure numbers / currency / phone numbers without letters
  if (/^[\d\s+\-().,/:%$€£]+$/.test(trimmed)) return true;
  return false;
}

export function collectTranslatableFields(
  node: unknown,
  currentPath: string,
  out: Record<string, string>
): void {
  if (typeof node === 'string') {
    if (currentPath && !isNonTranslatableValue(node)) {
      out[currentPath] = node;
    }
    return;
  }

  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      collectTranslatableFields(item, `${currentPath}.${index}`, out);
    });
    return;
  }

  if (node && typeof node === 'object') {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (SKIPPED_KEYS.has(key) || FORBIDDEN_PATH_KEYS.has(key)) continue;
      if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean') {
        continue;
      }
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      collectTranslatableFields(val, nextPath, out);
    }
  }
}

export function setValueAtPath(target: unknown, dotPath: string, value: string): void {
  const parts = dotPath.split('.');
  if (parts.some((part) => FORBIDDEN_PATH_KEYS.has(part))) return;

  let cursor: any = target;

  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (cursor == null || typeof cursor !== 'object') return;
    if (!Object.prototype.hasOwnProperty.call(cursor, key)) return;
    cursor = cursor[key];
  }

  const lastKey = parts[parts.length - 1];
  if (
    cursor != null &&
    typeof cursor === 'object' &&
    Object.prototype.hasOwnProperty.call(cursor, lastKey) &&
    typeof cursor[lastKey] === 'string'
  ) {
    cursor[lastKey] = value;
  }
}

export function isProtectedFieldKey(dotPath: string): boolean {
  const parts = dotPath.split('.');
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (/^\d+$/.test(part)) continue;
    return NON_LLM_PROTECTED_KEYS.has(part);
  }
  return false;
}

export function isProtectedTechnicalTerm(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) return false;

  if (/[!?]|,\s+\w+\s+\w+/.test(trimmed)) return false;

  const words = trimmed.split(/\s+/);
  if (words.length > 4) return false;

  const normalized = trimmed.toLowerCase().replace(/\s+/g, ' ');
  if (KNOWN_PRODUCT_TERMS.has(normalized)) {
    return true;
  }

  // Embedded dots in product/package names like "Node.js", "Next.js", ".NET", "ASP.NET"
  if (/(?:^|\s)\.[A-Za-z0-9]+|[A-Za-z0-9]\.[A-Za-z0-9]/.test(trimmed)) {
    return true;
  }

  // Internal capital letters (camelCase / PascalCase like "TypeScript", "GraphQL", "iOS", "macOS", "GitHub")
  if (/[a-z][A-Z]/.test(trimmed)) {
    return true;
  }

  // Technical punctuation tokens like "C++", "C#", "F#", "CI/CD", "UI/UX"
  if (/[A-Za-z][+#]{1,2}(?:\s|$)/.test(trimmed) || /^(?:CI\/CD|UI\/UX)$/i.test(trimmed)) {
    return true;
  }

  // Short term with digits tied to a name/version (e.g. "Vue 3", "GPT-4", "HTML5", "CSS3", "AWS S3")
  if (
    /[A-Za-z]\d|\d[A-Za-z]|\b[A-Za-z][A-Za-z0-9.+#/-]*\s+v?\d+(?:\.\d+)*\b/.test(trimmed) &&
    words.length <= 3
  ) {
    return true;
  }

  // Pure uppercase acronyms (2–10 chars per token, e.g. "AWS", "SQL", "HTML", "CSS", "REST API")
  if (
    words.length <= 2 &&
    words.every((w) => /^[A-Z0-9/&+-]{2,10}$/.test(w) && /[A-Z]{2}/.test(w))
  ) {
    return true;
  }

  return false;
}

export function isProtectedForNonLlm(dotPath: string, value: string): boolean {
  return isProtectedFieldKey(dotPath) || isProtectedTechnicalTerm(value);
}

export function normalizeTargetLanguageCode(code?: string, name?: string): string {
  const rawCode = code?.trim().toLowerCase();
  if (rawCode) {
    if (rawCode === 'zh-cn' || rawCode === 'zh-hans' || rawCode.startsWith('zh-')) return 'zh';
    if (rawCode.startsWith('pt')) return 'pt';
    if (rawCode.startsWith('en')) return 'en';
    return rawCode.split('-')[0];
  }

  const rawName = name?.trim().toLowerCase() ?? '';
  const nameMap: Record<string, string> = {
    english: 'en',
    portuguese: 'pt',
    português: 'pt',
    spanish: 'es',
    español: 'es',
    french: 'fr',
    français: 'fr',
    german: 'de',
    deutsch: 'de',
    italian: 'it',
    italiano: 'it',
    dutch: 'nl',
    nederlands: 'nl',
    polish: 'pl',
    polski: 'pl',
    swedish: 'sv',
    svenska: 'sv',
    japanese: 'ja',
    korean: 'ko',
    'simplified chinese': 'zh',
    chinese: 'zh',
    arabic: 'ar',
  };
  return nameMap[rawName] || '';
}
