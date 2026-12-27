import type {
  AuthenticityStatus,
  HistoryItem,
} from '../types/history';
import {
  MAX_ADDITIONAL_PHOTOS,
  MAX_GROUNDING_SOURCES,
  MAX_UPLOAD_PHOTOS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeItemPhotos,
  normalizeAuthenticityStatus,
  sanitizeGroundingSources,
} from '../../functions/src/historyRules';

export {
  MAX_ADDITIONAL_PHOTOS,
  MAX_GROUNDING_SOURCES,
  MAX_UPLOAD_PHOTOS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeItemPhotos,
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

export function rankHouseItems(items: HistoryItem[]): HistoryItem[] {
  const sorted = [...items].sort((a, b) => {
    if (b.historyScore !== a.historyScore) {
      return b.historyScore - a.historyScore;
    }
    return b.discoveredAtIso.localeCompare(a.discoveredAtIso);
  });

  return sorted.map((item, idx) => ({
    ...item,
    houseRank: idx + 1,
  }));
}

export function removeItemFromList(
  existingList: HistoryItem[],
  itemId: string
): HistoryItem[] {
  return rankHouseItems(existingList.filter((t) => t.id !== itemId));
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
