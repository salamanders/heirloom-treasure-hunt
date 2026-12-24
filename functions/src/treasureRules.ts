export type AuthenticityStatus =
  | 'Likely Authentic Original'
  | 'Reproduction with a Great Story'
  | 'Needs More Clues';

export interface ScoreBreakdown {
  ageAndAuthenticityScore: number; // 0..45 (highest priority)
  conversationSparkScore: number;  // 0..35 (second priority)
  historicalStoryScore: number;    // 0..20 (third priority)
  coolnessScore: number;           // 1..100 total, ZERO resale value influence
}

export const MIN_ADDITIONAL_PHOTO_SHARPNESS = 55;
export const MAX_ADDITIONAL_SHARPNESS_DROP = 12;
export const MAX_ADDITIONAL_PHOTOS = 8;

export function clampScoreBreakdown(
  raw: {
    ageAndAuthenticityScore: number;
    conversationSparkScore: number;
    historicalStoryScore: number;
  },
  fallbackCoolnessScore?: number
): ScoreBreakdown {
  const ageAndAuthenticityScore = Math.max(
    0,
    Math.min(45, Math.round(Number(raw.ageAndAuthenticityScore) || 0))
  );
  const conversationSparkScore = Math.max(
    0,
    Math.min(35, Math.round(Number(raw.conversationSparkScore) || 0))
  );
  const historicalStoryScore = Math.max(
    0,
    Math.min(20, Math.round(Number(raw.historicalStoryScore) || 0))
  );
  const sum = ageAndAuthenticityScore + conversationSparkScore + historicalStoryScore;
  const rawTotal =
    sum === 0 && fallbackCoolnessScore !== undefined
      ? Math.round(Number(fallbackCoolnessScore) || 0)
      : sum;
  const coolnessScore = Math.max(1, Math.min(100, rawTotal));
  return {
    ageAndAuthenticityScore,
    conversationSparkScore,
    historicalStoryScore,
    coolnessScore,
  };
}

export function normalizeAuthenticityStatus(value: unknown): AuthenticityStatus {
  if (value === 'Likely Authentic Original') return value;
  if (value === 'Reproduction with a Great Story') return value;
  return 'Needs More Clues';
}

export function isKeepableAdditionalPhoto(
  photoSharpness: number,
  heroSharpness: number
): boolean {
  return (
    photoSharpness >= MIN_ADDITIONAL_PHOTO_SHARPNESS &&
    photoSharpness >= heroSharpness - MAX_ADDITIONAL_SHARPNESS_DROP
  );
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
 * Sorts photos sharpest-first, always keeps the single crispest photo (hero),
 * and keeps up to 8 additional photos only when they pass the sharpness bar.
 */
export function filterSharpPhotoSet<T extends { sharpness: number }>(
  photos: T[]
): { kept: T[]; dropped: T[] } {
  if (photos.length === 0) {
    return { kept: [], dropped: [] };
  }
  const sorted = [...photos].sort((a, b) => b.sharpness - a.sharpness);
  const hero = sorted[0];
  const kept: T[] = [hero];
  const dropped: T[] = [];

  for (let i = 1; i < sorted.length; i++) {
    const candidate = sorted[i];
    if (
      kept.length - 1 < MAX_ADDITIONAL_PHOTOS &&
      isKeepableAdditionalPhoto(candidate.sharpness, hero.sharpness)
    ) {
      kept.push(candidate);
    } else {
      dropped.push(candidate);
    }
  }
  return { kept, dropped };
}
