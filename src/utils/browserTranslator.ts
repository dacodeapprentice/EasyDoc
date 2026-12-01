import { DocumentType } from '../types/document';
import type { TemplateDefaultMap } from '../data/defaultData';
import {
  collectTranslatableFields,
  isProtectedForNonLlm,
  normalizeTargetLanguageCode,
  setValueAtPath,
} from './translationFields';

interface BrowserTranslatorInstance {
  translate(input: string): Promise<string>;
  destroy?: () => void;
}

interface BrowserTranslatorStatic {
  availability(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<BrowserTranslatorInstance>;
}

interface BrowserLanguageDetectorInstance {
  detect(input: string): Promise<Array<{ detectedLanguage?: string; confidence?: number }>>;
  destroy?: () => void;
}

interface BrowserLanguageDetectorStatic {
  availability?: () => Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>;
  create(): Promise<BrowserLanguageDetectorInstance>;
}

function getBrowserTranslatorStatic(): BrowserTranslatorStatic | null {
  const g = globalThis as unknown as { Translator?: BrowserTranslatorStatic };
  if (
    g?.Translator &&
    typeof g.Translator.availability === 'function' &&
    typeof g.Translator.create === 'function'
  ) {
    return g.Translator;
  }
  return null;
}

export function isBrowserTranslatorSupported(): boolean {
  return getBrowserTranslatorStatic() !== null;
}

function heuristicDetectLanguage(sample: string, targetCode: string): string {
  const text = sample.trim();
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';

  const lower = ` ${text.toLowerCase()} `;
  const scores: Record<string, number> = {
    en: 0,
    pt: 0,
    es: 0,
    fr: 0,
    de: 0,
    it: 0,
    nl: 0,
    pl: 0,
    sv: 0,
  };

  if (/[ãõç]/.test(lower)) scores.pt += 4;
  if (/[ñ¿¡]/.test(lower)) scores.es += 4;
  if (/[ßäöü]/.test(lower)) scores.de += 3;
  if (/[àâèêëîïôùûüÿœ]/.test(lower)) scores.fr += 2;
  if (/[ąćęłńóśźż]/.test(lower)) scores.pl += 4;
  if (/[åäö]/.test(lower)) scores.sv += 2;

  const stopwordMarkers: Array<[string, string[]]> = [
    ['en', [' the ', ' and ', ' with ', ' for ', ' of ', ' to ', ' in ', ' senior ', ' engineer ', ' manager ']],
    ['pt', [' de ', ' com ', ' para ', ' em ', ' que ', ' uma ', ' dos ', ' das ', ' experiência ', ' gestor ']],
    ['es', [' de ', ' con ', ' para ', ' en ', ' que ', ' los ', ' las ', ' experiencia ', ' ingeniero ']],
    ['fr', [' de ', ' avec ', ' pour ', ' dans ', ' les ', ' des ', ' une ', ' expérience ', ' ingénieur ']],
    ['de', [' und ', ' mit ', ' für ', ' der ', ' die ', ' das ', ' bei ', ' erfahrung ']],
    ['it', [' con ', ' per ', ' della ', ' degli ', ' esperienza ', ' gestione ']],
    ['nl', [' met ', ' voor ', ' van ', ' een ', ' het ', ' ervaring ']],
    ['pl', [' oraz ', ' dla ', ' doświadczenie ', ' zarządzanie ']],
    ['sv', [' och ', ' med ', ' för ', ' erfarenhet ']],
  ];

  for (const [lang, words] of stopwordMarkers) {
    for (const w of words) {
      if (lower.includes(w)) {
        scores[lang] += 2;
      }
    }
  }

  let bestLang = targetCode === 'en' ? 'pt' : 'en';
  let bestScore = -1;
  for (const [lang, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }

  return bestScore > 0 ? bestLang : targetCode === 'en' ? 'pt' : 'en';
}

async function detectSourceLanguage(sample: string, targetCode: string): Promise<string> {
  const g = globalThis as unknown as { LanguageDetector?: BrowserLanguageDetectorStatic };
  if (g?.LanguageDetector && typeof g.LanguageDetector.create === 'function') {
    try {
      const availability =
        typeof g.LanguageDetector.availability === 'function'
          ? await g.LanguageDetector.availability()
          : 'available';
      if (availability === 'available' || availability === 'downloadable') {
        const detector = await g.LanguageDetector.create();
        try {
          const candidates = await detector.detect(sample);
          const top = candidates.find(
            (c) =>
              c.detectedLanguage &&
              c.detectedLanguage !== 'und' &&
              (c.confidence ?? 0) >= 0.35
          );
          if (top?.detectedLanguage) {
            return top.detectedLanguage.split('-')[0].toLowerCase();
          }
        } finally {
          detector.destroy?.();
        }
      }
    } catch {
      // Fall back to heuristic detection
    }
  }

  return heuristicDetectLanguage(sample, targetCode);
}

export async function translateWithBrowserTranslator<T extends DocumentType>(params: {
  targetLanguage: string;
  targetLanguageCode?: string;
  content: TemplateDefaultMap[T];
}): Promise<{
  translatedContent: TemplateDefaultMap[T];
  translatedCount: number;
  targetLanguage: string;
  provider: 'browser';
}> {
  const TranslatorApi = getBrowserTranslatorStatic();
  if (!TranslatorApi) {
    throw new Error('Browser built-in Translator API is not supported.');
  }

  const targetCode = normalizeTargetLanguageCode(
    params.targetLanguageCode,
    params.targetLanguage
  );
  if (!targetCode) {
    throw new Error(`Unsupported target language "${params.targetLanguage}".`);
  }

  const fields: Record<string, string> = {};
  collectTranslatableFields(params.content, '', fields);
  const unprotectedEntries = Object.entries(fields).filter(
    ([key, value]) => !isProtectedForNonLlm(key, value)
  );

  if (unprotectedEntries.length === 0) {
    return {
      translatedContent: structuredClone(params.content),
      translatedCount: 0,
      targetLanguage: params.targetLanguage,
      provider: 'browser',
    };
  }

  const sampleText = unprotectedEntries
    .map(([, val]) => val)
    .sort((a, b) => b.length - a.length)
    .slice(0, 5)
    .join(' ');
  const sourceCode = await detectSourceLanguage(sampleText, targetCode);

  if (sourceCode === targetCode) {
    return {
      translatedContent: structuredClone(params.content),
      translatedCount: 0,
      targetLanguage: params.targetLanguage,
      provider: 'browser',
    };
  }

  const availability = await TranslatorApi.availability({
    sourceLanguage: sourceCode,
    targetLanguage: targetCode,
  });

  if (availability === 'unavailable') {
    throw new Error(
      `Browser built-in translation is unavailable for ${sourceCode} -> ${targetCode}.`
    );
  }

  const translator = await TranslatorApi.create({
    sourceLanguage: sourceCode,
    targetLanguage: targetCode,
  });

  try {
    const updatedContent = structuredClone(params.content);
    let translatedCount = 0;

    for (const [key, value] of unprotectedEntries) {
      const translated = (await translator.translate(value)).trim();
      if (translated.length > 0) {
        setValueAtPath(updatedContent, key, translated);
        translatedCount += 1;
      }
    }

    return {
      translatedContent: updatedContent,
      translatedCount,
      targetLanguage: params.targetLanguage,
      provider: 'browser',
    };
  } finally {
    translator.destroy?.();
  }
}
