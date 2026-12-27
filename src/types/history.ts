import type { AuthenticityStatus } from '../../functions/src/historyRules';

export type { AuthenticityStatus };

export type BoundingBox2D = [ymin: number, xmin: number, ymax: number, xmax: number];

export interface ScoutCandidate {
  id: string;
  label: string;
  plainInstruction: string;
  interestReason: string;
  box2d: BoundingBox2D; // Normalized 0..1000 coordinates from Gemini
  cropDataUrl?: string;
  cropSharpness?: number;
  matchedExistingItemId?: string | null;
  visualSummary?: string;
  preliminarySummary?: string;
  needsCloserLook?: boolean;
  closerHint?: string;
  detailBox2d?: BoundingBox2D | null;
}

export interface InFlightItemSummary {
  id: string;
  title: string;
  visualSummary: string;
}

export type ActiveFocusRelation =
  | 'none'
  | 'same_item_new_clue'
  | 'same_item_better_overview'
  | 'same_item_unchanged'
  | 'switched_to_new_item'
  | 'pulled_back_exploring';

export interface ActiveFocusContext {
  id: string;
  label: string;
  visualSummary: string;
  referenceFrameDataUrl: string;
  lastHint?: string;
  photoCount: number;
}

export interface ScoutResult {
  items: ScoutCandidate[];
  roomSummary: string;
  modelUsed: string;
  activeFocusRelation?: ActiveFocusRelation;
  focusFeedback?: string;
}

export interface GroundingSource {
  title: string;
  url: string;
}

export interface HistorianResearchResult {
  title: string;
  eraGuess: string;
  visualSummary: string;
  authenticityStatus: AuthenticityStatus;
  ageAndAuthenticityScore: number; // 0..45
  conversationSparkScore: number; // 0..35
  historicalStoryScore: number; // 0..20
  historyScore: number; // 1..100 (zero resale value influence)
  historicalStory: string;
  groundingSources: GroundingSource[];
  bestHeroPhotoIndex?: number;
  keepPhotoIndices?: number[];
}

interface ItemContributor {
  uid: string;
  name: string;
  contributedAt: string;
  note: string;
}

interface ItemPhoto {
  url: string;
  sharpness: number;
  takenByName: string;
  isDetail?: boolean;
  preferredHero?: boolean;
}

export interface CapturedPreviewPhoto {
  id: string;
  dataUrl: string;
  label: string;
  isDetail?: boolean;
}

export interface FloatingWorldTag {
  id: string;
  label: string;
  sublabel?: string;
  box2d: BoundingBox2D;
  status: 'unexplored' | 'focusing' | 'researching' | 'completed';
  historyScore?: number;
  houseRank?: number;
  candidate?: ScoutCandidate;
}

export interface HistoryItem {
  id: string;
  title: string;
  eraGuess: string;
  visualSummary: string;
  authenticityStatus: AuthenticityStatus;
  historyScore: number;
  heroPhotoUrl: string;
  heroPhotoSharpness: number;
  additionalPhotos: ItemPhoto[];
  historicalStory: string;
  discoveredByUid: string;
  discoveredByName: string;
  discoveredAtIso: string;
  contributors: ItemContributor[];
  groundingSources: GroundingSource[];
  houseRank?: number;
}

export interface CompletedFindSummary {
  id: string;
  title: string;
  historyScore: number;
  merged: boolean;
}

export interface UserProfile {
  uid: string;
  displayName: string;
  email: string;
}

export interface HouseMembership {
  houseId: string;
  nickname: string;
  role: 'creator' | 'member';
  sixDigitCode?: string;
  joinedAtIso: string;
}

export interface Coordinates {
  lat: number;
  lng: number;
  accuracyMeters?: number;
}

export interface UploadedPhotoBucket {
  workingTitle: string;
  visualSummary: string;
  matchedExistingItemId: string | null;
  photoIndices: number[];
  detailPhotoIndices: number[];
  heroPhotoIndex: number;
}

export type AppScreen =
  | 'welcome'
  | 'house-gate'
  | 'scan'
  | 'leaderboard';

export type ScanStage =
  | 'idle-resting'
  | 'scouting'
  | 'guide-closer'
  | 'tagged-live'
  | 'outside-house-blocked';
