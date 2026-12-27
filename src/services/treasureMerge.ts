import type {
  AuthenticityStatus,
  TreasureRecord,
} from '../types/treasure';
import {
  MAX_ADDITIONAL_PHOTOS,
  MAX_GROUNDING_SOURCES,
  MAX_UPLOAD_PHOTOS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeTreasurePhotos,
  normalizeAuthenticityStatus,
  sanitizeGroundingSources,
} from '../../functions/src/treasureRules';

export {
  MAX_ADDITIONAL_PHOTOS,
  MAX_GROUNDING_SOURCES,
  MAX_UPLOAD_PHOTOS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeTreasurePhotos,
  normalizeAuthenticityStatus,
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

export function formatPlainDate(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'Recently';
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}
