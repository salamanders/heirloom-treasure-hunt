export type AuthenticityStatus =
  | 'Likely Authentic Original'
  | 'Reproduction with a Great Story'
  | 'Needs More Clues';

export interface ScoreBreakdown {
  ageAndAuthenticityScore: number; // 0..45 (highest priority)
  conversationSparkScore: number;  // 0..35 (second priority)
  historicalStoryScore: number;    // 0..20 (third priority)
  historyScore: number;           // 1..100 total, ZERO resale value influence
}

const MIN_OVERVIEW_HERO_SHARPNESS = 25;
const MIN_DETAIL_PHOTO_SHARPNESS = 25;
const MIN_ADDITIONAL_PHOTO_SHARPNESS = 45;
const MAX_ADDITIONAL_SHARPNESS_DROP = 12;
export const MAX_ADDITIONAL_PHOTOS = 5;
export const MAX_GROUNDING_SOURCES = 10;
export const MAX_UPLOAD_PHOTOS = 20;

export interface PhotoFilterOptions {
  keepAllUploaded?: boolean;
  aiCurated?: boolean;
  replaceExistingHero?: boolean;
}

function toFiniteScore(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') {
    return undefined;
  }
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : undefined;
}

export function clampScoreBreakdown(
  raw: {
    ageAndAuthenticityScore?: number | null;
    conversationSparkScore?: number | null;
    historicalStoryScore?: number | null;
  },
  fallbackHistoryScore?: number | null
): ScoreBreakdown {
  const rawAge = toFiniteScore(raw.ageAndAuthenticityScore);
  const rawSpark = toFiniteScore(raw.conversationSparkScore);
  const rawHistory = toFiniteScore(raw.historicalStoryScore);
  const rawFallback = toFiniteScore(fallbackHistoryScore);

  const hasAnySubScore =
    rawAge !== undefined || rawSpark !== undefined || rawHistory !== undefined;

  if (!hasAnySubScore) {
    if (rawFallback !== undefined && rawFallback > 0) {
      return {
        ageAndAuthenticityScore: 0,
        conversationSparkScore: 0,
        historicalStoryScore: 0,
        historyScore: Math.max(1, Math.min(100, Math.round(rawFallback))),
      };
    }
    return {
      ageAndAuthenticityScore: 0,
      conversationSparkScore: 0,
      historicalStoryScore: 0,
      historyScore: 0,
    };
  }

  const ageAndAuthenticityScore = Math.max(
    0,
    Math.min(45, Math.round(rawAge ?? 0))
  );
  const conversationSparkScore = Math.max(
    0,
    Math.min(35, Math.round(rawSpark ?? 0))
  );
  const historicalStoryScore = Math.max(
    0,
    Math.min(20, Math.round(rawHistory ?? 0))
  );
  const sum = ageAndAuthenticityScore + conversationSparkScore + historicalStoryScore;
  const rawTotal = sum === 0 && rawFallback !== undefined ? Math.round(rawFallback) : sum;
  const historyScore =
    rawTotal <= 0 ? 0 : Math.max(1, Math.min(100, rawTotal));
  return {
    ageAndAuthenticityScore,
    conversationSparkScore,
    historicalStoryScore,
    historyScore,
  };
}

export function normalizeAuthenticityStatus(value: unknown): AuthenticityStatus {
  if (value === 'Likely Authentic Original') return value;
  if (value === 'Reproduction with a Great Story') return value;
  return 'Needs More Clues';
}

function isKeepableAdditionalPhoto(
  photoSharpness: number,
  heroSharpness: number,
  isDetail?: boolean
): boolean {
  if (isDetail) {
    return photoSharpness >= MIN_DETAIL_PHOTO_SHARPNESS;
  }
  if (photoSharpness < MIN_ADDITIONAL_PHOTO_SHARPNESS) {
    return false;
  }
  return photoSharpness >= heroSharpness - MAX_ADDITIONAL_SHARPNESS_DROP;
}

export function poolAndSortPhotos<T extends { url: string; sharpness: number }>(
  candidates: T[]
): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const photo of candidates) {
    if (!photo.url || seen.has(photo.url)) continue;
    seen.add(photo.url);
    unique.push(photo);
  }
  return unique.sort((a, b) => b.sharpness - a.sharpness);
}

/**
 * Sorts photos sharpest-first, prefers an AI-selected full-item hero (`preferredHero`) or
 * the sharpest overview photo (non-detail, >= 25) as hero, and keeps up to 5 additional photos
 * when they pass the sharpness bar (close-up detail mark shots and explicit user photo uploads
 * skip the relative hero-sharpness drop so smooth ceramics/stamps aren't discarded).
 */
export function filterSharpPhotoSet<
  T extends { sharpness: number; isDetail?: boolean; preferredHero?: boolean }
>(photos: T[], options?: PhotoFilterOptions): { kept: T[]; dropped: T[] } {
  if (photos.length === 0) {
    return { kept: [], dropped: [] };
  }
  const keepAll = options?.keepAllUploaded === true;
  const aiCurated = options?.aiCurated === true;
  const minHeroSharpness = keepAll ? 0 : MIN_OVERVIEW_HERO_SHARPNESS;
  const sorted = [...photos].sort((a, b) => b.sharpness - a.sharpness);
  const preferredIndex = sorted.findIndex(
    (p) => p.preferredHero === true && !p.isDetail && p.sharpness >= minHeroSharpness
  );
  const overviewIndex =
    preferredIndex >= 0
      ? preferredIndex
      : sorted.findIndex((p) => !p.isDetail && p.sharpness >= minHeroSharpness);
  const heroIndex = overviewIndex >= 0 ? overviewIndex : 0;
  const hero = sorted[heroIndex];
  const kept: T[] = [hero];
  const dropped: T[] = [];

  for (let i = 0; i < sorted.length; i++) {
    if (i === heroIndex) continue;
    const candidate = sorted[i];
    const passesQuality =
      keepAll ||
      (aiCurated
        ? candidate.sharpness >= MIN_DETAIL_PHOTO_SHARPNESS
        : isKeepableAdditionalPhoto(candidate.sharpness, hero.sharpness, candidate.isDetail));
    if (kept.length - 1 < MAX_ADDITIONAL_PHOTOS && passesQuality) {
      kept.push(candidate);
    } else {
      dropped.push(candidate);
    }
  }
  return { kept, dropped };
}

/**
 * Merges newly uploaded photos into an existing item WITHOUT ever dropping or
 * deleting another relative's saved family photos. When `replaceExistingHero` is true
 * (single-user draft overview upgrade), drops the superseded non-detail draft hero
 * instead of demoting a duplicate front view into `additionalPhotos`.
 */
export function mergeItemPhotos<
  T extends { url: string; sharpness: number; isDetail?: boolean; preferredHero?: boolean }
>(
  existingHero: T | null,
  existingAdditional: T[],
  incomingPhotos: T[],
  options?: PhotoFilterOptions
): {
  hero: T | null;
  additional: T[];
  droppedIncoming: T[];
  promotedSharpPhoto: boolean;
} {
  const keepAll = options?.keepAllUploaded === true;
  const aiCurated = options?.aiCurated === true;
  const replaceExistingHero = options?.replaceExistingHero === true;
  const minHeroSharpness = keepAll ? 0 : MIN_OVERVIEW_HERO_SHARPNESS;
  const existingUrls = new Set<string>();
  const preservedAdditional: T[] = [];

  if (existingHero?.url) {
    existingUrls.add(existingHero.url);
  }
  for (const photo of existingAdditional) {
    if (!photo.url || existingUrls.has(photo.url)) continue;
    existingUrls.add(photo.url);
    preservedAdditional.push(photo);
  }

  const newUnique = poolAndSortPhotos(
    incomingPhotos.filter((p) => Boolean(p.url && !existingUrls.has(p.url)))
  );

  // If an existing photo (already uploaded on an earlier revision) wasn't promoted yet
  // and incoming photos carry a preferredHero matching an existing additional photo, promote it.
  const preferredExistingIdx =
    existingHero &&
    incomingPhotos.some((inc) => inc.preferredHero === true && inc.url === existingHero.url)
      ? -1
      : preservedAdditional.findIndex((existingPhoto) =>
          incomingPhotos.some(
            (inc) =>
              inc.preferredHero === true &&
              !inc.isDetail &&
              inc.url === existingPhoto.url &&
              existingPhoto.sharpness >= minHeroSharpness
          )
        );

  if (!existingHero?.url) {
    const { kept, dropped } = filterSharpPhotoSet(newUnique, options);
    const hero = kept[0] ?? null;
    const additional = [...preservedAdditional, ...kept.slice(1)];
    return {
      hero,
      additional,
      droppedIncoming: dropped,
      promotedSharpPhoto: Boolean(hero),
    };
  }

  let hero: T = existingHero;
  let promotedSharpPhoto = false;
  let promotedUrl: string | null = null;
  const droppedIncoming: T[] = [];

  const demoteOrDropReplacedHero = (replaced: T) => {
    if (replaceExistingHero && !replaced.isDetail) {
      droppedIncoming.push(replaced);
      return;
    }
    const minDemotedOverviewSharpness = aiCurated
      ? MIN_OVERVIEW_HERO_SHARPNESS
      : MIN_ADDITIONAL_PHOTO_SHARPNESS;
    const canKeepAsAdditional =
      keepAll ||
      (replaced.isDetail
        ? replaced.sharpness >= MIN_DETAIL_PHOTO_SHARPNESS
        : replaced.sharpness >= minDemotedOverviewSharpness);
    if (!canKeepAsAdditional) {
      droppedIncoming.push(replaced);
      return;
    }
    preservedAdditional.unshift(replaced);
    if (preservedAdditional.length > MAX_ADDITIONAL_PHOTOS) {
      const overflow = preservedAdditional.pop();
      if (overflow) {
        droppedIncoming.push(overflow);
      }
    }
  };

  const preferredExistingHero =
    existingHero &&
    !existingHero.isDetail &&
    existingHero.sharpness >= minHeroSharpness &&
    incomingPhotos.some(
      (inc) => inc.preferredHero === true && !inc.isDetail && inc.url === existingHero.url
    );

  const preferredNewOverview =
    newUnique.find(
      (p) => p.preferredHero === true && !p.isDetail && p.sharpness >= minHeroSharpness
    ) ?? null;
  const bestNewOverview = preferredNewOverview ?? newUnique.find((p) => !p.isDetail) ?? null;

  if (preferredNewOverview) {
    hero = preferredNewOverview;
    promotedSharpPhoto = true;
    promotedUrl = preferredNewOverview.url;
    demoteOrDropReplacedHero(existingHero);
  } else if (preferredExistingHero) {
    hero = existingHero;
  } else if (preferredExistingIdx >= 0) {
    const [promotedFromAdditional] = preservedAdditional.splice(preferredExistingIdx, 1);
    hero = { ...promotedFromAdditional, isDetail: false, preferredHero: true };
    promotedSharpPhoto = true;
    demoteOrDropReplacedHero(existingHero);
  } else if (
    bestNewOverview &&
    (bestNewOverview.sharpness > existingHero.sharpness ||
      (existingHero.isDetail === true &&
        bestNewOverview.sharpness >= minHeroSharpness))
  ) {
    hero = bestNewOverview;
    promotedSharpPhoto = true;
    promotedUrl = bestNewOverview.url;
    demoteOrDropReplacedHero(existingHero);
  }

  const additional: T[] = [...preservedAdditional];

  for (const candidate of newUnique) {
    if (promotedUrl && candidate.url === promotedUrl) continue;
    const passesQuality =
      keepAll ||
      (aiCurated
        ? candidate.sharpness >= MIN_DETAIL_PHOTO_SHARPNESS
        : isKeepableAdditionalPhoto(candidate.sharpness, hero.sharpness, candidate.isDetail));
    if (additional.length < MAX_ADDITIONAL_PHOTOS && passesQuality) {
      additional.push(candidate);
    } else {
      droppedIncoming.push(candidate);
    }
  }

  return { hero, additional, droppedIncoming, promotedSharpPhoto };
}

export interface GroundingSourceRule {
  title: string;
  url: string;
}

export function sanitizeGroundingSources(
  raw: unknown,
  maxItems: number = 10
): GroundingSourceRule[] {
  if (!Array.isArray(raw) || maxItems <= 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: GroundingSourceRule[] = [];

  for (const item of raw) {
    if (result.length >= maxItems) break;
    if (!item || typeof item !== 'object') continue;
    const rawUrl = typeof (item as { url?: unknown }).url === 'string'
      ? (item as { url: string }).url.trim()
      : '';
    if (!rawUrl || rawUrl.length > 500) continue;

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    const canonical = parsed.toString();
    if (canonical.length > 500 || seen.has(canonical)) continue;
    seen.add(canonical);

    const rawTitle = typeof (item as { title?: unknown }).title === 'string'
      ? (item as { title: string }).title.trim()
      : '';
    const title = (rawTitle || parsed.hostname).slice(0, 200);
    result.push({ title, url: canonical });
  }

  return result;
}

