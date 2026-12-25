import type {
  AuthenticityStatus,
  HistorianResearchResult,
  TreasurePhoto,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import {
  MAX_ADDITIONAL_PHOTOS,
  MAX_ADDITIONAL_SHARPNESS_DROP,
  MIN_ADDITIONAL_PHOTO_SHARPNESS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  isKeepableAdditionalPhoto,
  mergeTreasurePhotos,
  normalizeAuthenticityStatus,
  poolAndSortPhotos,
  sanitizeGroundingSources,
  type GroundingSourceRule,
  type ScoreBreakdown,
} from '../../functions/src/treasureRules';

export type { GroundingSourceRule, ScoreBreakdown };
export {
  MAX_ADDITIONAL_PHOTOS,
  MAX_ADDITIONAL_SHARPNESS_DROP,
  MIN_ADDITIONAL_PHOTO_SHARPNESS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  isKeepableAdditionalPhoto,
  mergeTreasurePhotos,
  normalizeAuthenticityStatus,
  poolAndSortPhotos,
  sanitizeGroundingSources,
};

export function getAuthenticityBadgeClass(status: AuthenticityStatus): string {
  if (status === 'Likely Authentic Original') return 'authenticity-badge badge-original';
  if (status === 'Reproduction with a Great Story') {
    return 'authenticity-badge badge-reproduction';
  }
  return 'authenticity-badge badge-clues';
}

export function rankHouseTreasures(treasures: TreasureRecord[]): TreasureRecord[] {
  const sorted = [...treasures].sort((a, b) => {
    if (b.coolnessScore !== a.coolnessScore) {
      return b.coolnessScore - a.coolnessScore;
    }
    return b.discoveredAtIso.localeCompare(a.discoveredAtIso);
  });

  return sorted.map((item, idx) => ({
    ...item,
    houseRank: idx + 1,
  }));
}

export function removeTreasureFromList(
  existingList: TreasureRecord[],
  treasureId: string
): TreasureRecord[] {
  return rankHouseTreasures(existingList.filter((t) => t.id !== treasureId));
}

export interface MergeOutcome {
  treasures: TreasureRecord[];
  savedTreasure: TreasureRecord;
  merged: boolean;
  promotedSharpPhoto: boolean;
}

/**
 * Deterministic treasure save & merge rule mirrored on the server in `functions/src/index.ts`.
 * All photos captured for an item are pooled together uniformly:
 *  - The sharpest (least blurry) photo becomes heroPhotoUrl.
 *  - Remaining sharp photos are kept in additionalPhotos (up to 8); blurry runner-ups are dropped.
 *  - Preserves original finder + timestamp and appends contributor credit when merging.
 *  - Re-ranks the entire family treasure list by Coolness Score.
 */
export function mergeOrInsertTreasure(params: {
  existingList: TreasureRecord[];
  matchedExistingTreasureId: string | null;
  research: HistorianResearchResult;
  photos: Array<{ url: string; sharpness: number; isDetail?: boolean }>;
  finder: UserProfile;
  nowIso?: string;
  newId?: string;
}): MergeOutcome {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const scores = clampScoreBreakdown(params.research);
  const status = normalizeAuthenticityStatus(params.research.authenticityStatus);

  const incomingPhotos: TreasurePhoto[] = params.photos.map((p) => ({
    url: p.url,
    sharpness: p.sharpness,
    takenByName: params.finder.displayName,
    ...(p.isDetail ? { isDetail: true } : {}),
  }));

  const existingIndex = params.matchedExistingTreasureId
    ? params.existingList.findIndex((t) => t.id === params.matchedExistingTreasureId)
    : -1;

  if (existingIndex >= 0) {
    const existing = params.existingList[existingIndex];
    const pooled = poolAndSortPhotos([
      ...(existing.heroPhotoUrl
        ? [
            {
              url: existing.heroPhotoUrl,
              sharpness: existing.heroPhotoSharpness,
              takenByName: existing.discoveredByName,
            },
          ]
        : []),
      ...existing.additionalPhotos,
      ...incomingPhotos,
    ]);

    const { kept } = filterSharpPhotoSet(pooled);
    const bestPhoto = kept[0];
    const promotedSharpPhoto = Boolean(
      bestPhoto && bestPhoto.url !== existing.heroPhotoUrl
    );

    const alreadyListed = existing.contributors.some((c) => c.uid === params.finder.uid);
    const updatedContributors = alreadyListed
      ? existing.contributors
      : [
          ...existing.contributors,
          {
            uid: params.finder.uid,
            name: params.finder.displayName,
            contributedAt: nowIso,
            note: promotedSharpPhoto
              ? 'Added a clearer, less blurry picture'
              : 'Added another picture of this item',
          },
        ];

    const upgradeResearch =
      scores.coolnessScore >= existing.coolnessScore || params.photos.length > 1;

    const mergedRecord: TreasureRecord = {
      ...existing,
      heroPhotoUrl: bestPhoto?.url ?? existing.heroPhotoUrl,
      heroPhotoSharpness: bestPhoto?.sharpness ?? existing.heroPhotoSharpness,
      additionalPhotos: kept.slice(1),
      contributors: updatedContributors,
      ...(upgradeResearch
        ? {
            authenticityStatus: status,
            coolnessScore: scores.coolnessScore,
            historicalStory: params.research.historicalStory,
            groundingSources: params.research.groundingSources,
          }
        : {}),
      mergedNotice: promotedSharpPhoto
        ? `This matched a treasure ${existing.discoveredByName} already found! Your sharper photo is now the main picture on the family list.`
        : `This matched a treasure ${existing.discoveredByName} already found! We kept the clearer photo and added your name as a helper.`,
    };

    const nextList = [...params.existingList];
    nextList[existingIndex] = mergedRecord;
    const ranked = rankHouseTreasures(nextList);
    const rankedSaved = ranked.find((t) => t.id === mergedRecord.id)!;
    return {
      treasures: ranked,
      savedTreasure: rankedSaved,
      merged: true,
      promotedSharpPhoto,
    };
  }

  const pooled = poolAndSortPhotos(incomingPhotos);
  const { kept } = filterSharpPhotoSet(pooled);
  const bestPhoto = kept[0];

  const created: TreasureRecord = {
    id: params.newId ?? `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: params.research.title,
    eraGuess: params.research.eraGuess,
    visualSummary: params.research.visualSummary,
    authenticityStatus: status,
    coolnessScore: scores.coolnessScore,
    heroPhotoUrl: bestPhoto?.url ?? '',
    heroPhotoSharpness: bestPhoto?.sharpness ?? 0,
    additionalPhotos: kept.slice(1),
    historicalStory: params.research.historicalStory,
    discoveredByUid: params.finder.uid,
    discoveredByName: params.finder.displayName,
    discoveredAtIso: nowIso,
    contributors: [
      {
        uid: params.finder.uid,
        name: params.finder.displayName,
        contributedAt: nowIso,
        note: 'First discovered this treasure',
      },
    ],
    groundingSources: params.research.groundingSources,
  };

  const ranked = rankHouseTreasures([created, ...params.existingList]);
  const rankedSaved = ranked.find((t) => t.id === created.id)!;
  return {
    treasures: ranked,
    savedTreasure: rankedSaved,
    merged: false,
    promotedSharpPhoto: true,
  };
}

export function formatPlainDate(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'Recently';
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}
