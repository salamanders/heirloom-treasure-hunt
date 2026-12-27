import type { AuthenticityStatus } from '../../functions/src/treasureRules';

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
  matchedExistingTreasureId?: string | null;
  visualSummary?: string;
  preliminarySummary?: string;
  needsCloserLook?: boolean;
  closerHint?: string;
  detailBox2d?: BoundingBox2D | null;
}

export interface InFlightTreasureSummary {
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
  coolnessScore: number; // 1..100 (zero resale value influence)
  historicalStory: string;
  groundingSources: GroundingSource[];
  bestHeroPhotoIndex?: number;
}

interface TreasureContributor {
  uid: string;
  name: string;
  contributedAt: string;
  note: string;
}

interface TreasurePhoto {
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
  coolnessScore?: number;
  houseRank?: number;
  candidate?: ScoutCandidate;
}

export interface TreasureRecord {
  id: string;
  title: string;
  eraGuess: string;
  visualSummary: string;
  authenticityStatus: AuthenticityStatus;
  coolnessScore: number;
  heroPhotoUrl: string;
  heroPhotoSharpness: number;
  additionalPhotos: TreasurePhoto[];
  historicalStory: string;
  discoveredByUid: string;
  discoveredByName: string;
  discoveredAtIso: string;
  contributors: TreasureContributor[];
  groundingSources: GroundingSource[];
  houseRank?: number;
}

export interface CompletedFindSummary {
  id: string;
  title: string;
  coolnessScore: number;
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

type PhotoLocationStatus = 'matched' | 'outside_house' | 'missing_gps';

export interface PhotoLocationCheckInput {
  id: string;
  lat: number | null;
  lng: number | null;
}

interface PhotoLocationCheckResult {
  id: string;
  status: PhotoLocationStatus;
  matchesHouse: boolean;
  distanceMeters?: number;
}

export interface VerifyPhotoLocationsResponse {
  maxRadiusMeters: number;
  allMatched: boolean;
  results: PhotoLocationCheckResult[];
}

export interface UploadedPhotoBucket {
  workingTitle: string;
  visualSummary: string;
  matchedExistingTreasureId: string | null;
  photoIndices: number[];
  detailPhotoIndices: number[];
  heroPhotoIndex: number;
}

export type AppScreen =
  | 'welcome'
  | 'house-gate'
  | 'hunt'
  | 'leaderboard';

export type HuntStage =
  | 'idle-resting'
  | 'scouting'
  | 'guide-closer'
  | 'tagged-live'
  | 'outside-house-blocked';
