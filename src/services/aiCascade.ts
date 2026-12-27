import { getGenerativeModel, Schema, ThinkingLevel } from 'firebase/ai';
import type {
  ActiveFocusContext,
  ActiveFocusRelation,
  BoundingBox2D,
  GroundingSource,
  HistorianResearchResult,
  InFlightItemSummary,
  ScoutResult,
  HistoryItem,
  UploadedPhotoBucket,
} from '../types/history';
import { getActiveModelNames, getLiveAiService, getLiveFirebaseServices } from './firebase';
import {
  MAX_GROUNDING_SOURCES,
  clampScoreBreakdown,
  normalizeAuthenticityStatus,
} from './historyMerge';
import { logClientWarn } from './clientLogger';

const SLOW_AI_CALL_MS = 8000;
const SCOUT_PRIMARY_TIMEOUT_MS = 12_000;
const SCOUT_FALLBACK_TIMEOUT_MS = 10_000;
const BUCKET_PRIMARY_TIMEOUT_MS = 35_000;
const BUCKET_FALLBACK_TIMEOUT_MS = 25_000;
const HISTORIAN_TIMEOUT_MS = 120_000;

function createCodedAiError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

async function withAiTimeout<T>(
  timeoutMs: number,
  stageName: string,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    return await run(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      logClientWarn('ai_call_timeout', `${stageName} timed out after ${timeoutMs}ms`);
      throw createCodedAiError(
        'ai/timeout',
        'That took a little too long. Please hold steady and try again.'
      );
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function dataUrlToInlinePart(dataUrl: string) {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Could not read camera picture format.');
  }
  return {
    type: 'inlineData' as const,
    inlineData: {
      mimeType: match[1],
      data: match[2],
    },
  };
}

export function parseBoundingBox2D(raw: unknown): BoundingBox2D | null {
  if (!Array.isArray(raw) || raw.length !== 4) {
    return null;
  }
  const nums = raw.map((v) =>
    v === null || v === '' || typeof v === 'boolean' ? Number.NaN : Number(v)
  );
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const clamped = nums.map((n) => Math.max(0, Math.min(1000, Math.round(n))));
  if (clamped[2] > clamped[0] + 10 && clamped[3] > clamped[1] + 10) {
    return [clamped[0], clamped[1], clamped[2], clamped[3]];
  }
  return null;
}

function extractJsonObject(rawText: string, stageName: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        logClientWarn('malformed_ai_json', `${stageName} needed brace extraction fallback`, {
          preview: trimmed.slice(0, 120),
        });
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      } catch {
        // fall through
      }
    }
    logClientWarn('malformed_ai_json', `${stageName} returned unparseable JSON`, {
      preview: trimmed.slice(0, 120),
    });
    return null;
  }
}

function warnIfSlow(stageName: string, model: string, startedAtMs: number): void {
  const durationMs = Date.now() - startedAtMs;
  if (durationMs > SLOW_AI_CALL_MS) {
    logClientWarn('slow_ai_call', `${stageName} took ${durationMs}ms`, {
      model,
      durationMs,
    });
  }
}

async function requireAiContext() {
  const services = getLiveFirebaseServices();
  const ai = await getLiveAiService();
  if (!services || !ai) {
    throw new Error('Live Firebase AI Logic is not configured yet.');
  }
  if (import.meta.env.PROD && !services.appCheckInitialized) {
    logClientWarn('ai_blocked_missing_app_check', 'AI call blocked because App Check is not initialized in production');
    throw createCodedAiError(
      'ai/app-check-missing',
      'This app could not confirm its safety check right now. Please reload the page.'
    );
  }
  return { ai, models: getActiveModelNames() };
}

function parseStageJson(
  rawText: string,
  stageName: string,
  errorMessage?: string
): Record<string, unknown> {
  const parsed = extractJsonObject(rawText, stageName);
  if (!parsed) {
    if (errorMessage) {
      throw new Error(errorMessage);
    }
    return {};
  }
  return parsed;
}

const CLOSER_DIRECTIONS = [
  'none',
  'closer',
  'super_close',
  'avoid_glare',
  'underside',
  'back',
  'inside_lid_or_door',
  'under_rim_or_lip',
  'dial_or_face',
  'handle_or_stem',
  'base_or_foot',
  'lower_right',
  'lower_left',
  'upper_left',
  'upper_right',
  'center_plaque_or_crest',
  'joinery_or_hardware',
  'weave_or_stitching',
  'blade_or_neck_stamp',
  'hold_steadier',
] as const;

type CloserDirectionCode = (typeof CLOSER_DIRECTIONS)[number];

const CLOSER_DIRECTION_HINTS: Record<Exclude<CloserDirectionCode, 'none'>, string> = {
  closer: 'Lean a little closer for a clearer detail shot, or keep looking around.',
  super_close: 'Move very close to capture the fine surface details, or keep looking around.',
  avoid_glare: 'Tilt slightly to avoid glare on the glass or shiny surface, or keep looking around.',
  underside: 'Check the bottom or underside for a maker stamp if easy to lift, or keep looking around.',
  back: 'Check the back for a label, stamp, or maker mark if reachable, or keep looking around.',
  inside_lid_or_door: 'Check inside the lid or door for a maker label or mark, or keep looking around.',
  under_rim_or_lip: 'Look under the rim or lip for tiny stamped marks, or keep looking around.',
  dial_or_face: 'Lean closer to the lettering on the dial or front face, or keep looking around.',
  handle_or_stem: 'Lean closer to the handle or stem to check for tiny hallmarks, or keep looking around.',
  base_or_foot: 'Look closely around the base edge for a stamped mark or signature, or keep looking around.',
  lower_right: 'Lean closer to the lower-right corner to check for a signature, or keep looking around.',
  lower_left: 'Lean closer to the lower-left corner to check for a signature, or keep looking around.',
  upper_left: 'Lean closer to the upper-left area to check the mark or detail, or keep looking around.',
  upper_right: 'Lean closer to the upper-right area to check the mark or detail, or keep looking around.',
  center_plaque_or_crest: 'Lean closer to the center plaque, crest, or inscription, or keep looking around.',
  joinery_or_hardware: 'Lean closer to a hinge, drawer joint, or metal fitting, or keep looking around.',
  weave_or_stitching: 'Move close to the weave, backing, or stitching pattern, or keep looking around.',
  blade_or_neck_stamp: 'Lean closer to the metal neck or blade base for a maker stamp, or keep looking around.',
  hold_steadier: 'Hold steady a moment longer for an extra-sharp close-up, or keep looking around.',
};

const ACTIVE_FOCUS_RELATIONS: readonly ActiveFocusRelation[] = [
  'none',
  'same_item_new_clue',
  'same_item_better_overview',
  'same_item_unchanged',
  'switched_to_new_item',
  'pulled_back_exploring',
] as const;

/**
 * LIVE SCOUT + CLOSE-UP MIND-READER (gemini-helium with ThinkingLevel.MINIMAL, compact 512px frame)
 * In one fast (~1.2–1.5s) pass:
 * 1. Spots 1–4 promising heirloom items with normalized [ymin, xmin, ymax, xmax] bounding boxes.
 * 2. Matches against already-saved or currently-researching house items (with visualSummary) to avoid duplicates
 *    and re-anchor rank tags right onto objects in the room.
 * 3. When `activeFocus` is provided, compares the last-captured item's 512px frame against the new frame so
 *    flipping an item upside-down (underside stamp, back label, opened lid, closer detail) automatically links
 *    to that item, while pointing at a new item or pulling back wide glides smoothly back to exploring.
 */
export async function scoutRoomWithGemini(
  frameDataUrl: string,
  existingItems: HistoryItem[],
  inFlightItems: InFlightItemSummary[] = [],
  activeFocus?: ActiveFocusContext | null
): Promise<ScoutResult> {
  const { ai, models } = await requireAiContext();
  const hasFocusRef = Boolean(activeFocus?.referenceFrameDataUrl);

  const scoutSchema = Schema.object({
    properties: {
      roomSummary: Schema.string(),
      activeFocusRelation: Schema.enumString({ enum: [...ACTIVE_FOCUS_RELATIONS] }),
      focusFeedback: Schema.string({ nullable: true }),
      items: Schema.array({
        items: Schema.object({
          properties: {
            label: Schema.string(),
            plainInstruction: Schema.string(),
            visualSummary: Schema.string(),
            matchedExistingItemId: Schema.string({ nullable: true }),
            closerDirection: Schema.enumString({ enum: [...CLOSER_DIRECTIONS] }),
            box2d: Schema.array({ items: Schema.number() }),
            detailBox2d: Schema.array({ items: Schema.number(), nullable: true }),
          },
        }),
      }),
    },
  });

  const catalog = [
    ...inFlightItems.map((t) => ({
      id: t.id,
      title: t.title,
      visualSummary: t.visualSummary.slice(0, 140),
    })),
    ...existingItems.slice(0, 200).map((t) => ({
      id: t.id,
      title: t.title,
      ...(t.visualSummary ? { visualSummary: t.visualSummary.slice(0, 140) } : {}),
    })),
  ];
  const validKnownIds = new Set(catalog.map((c) => c.id));

  const systemInstruction =
    'You are a patient, warm museum guide helping grandparents and kids explore a family home for hidden history and story-rich keepsakes, including antique or vintage furniture, clocks, and antique hand-knotted area rugs as well as smaller objects (even small knick-knacks tucked in a drawer). Ignore people, feet, legs, hands, shoes, pets, wall-to-wall carpet, bare floors, ceilings, modern electronics, light switches, and everyday clutter. Returning an empty items array ([]) is completely expected whenever no genuine heirloom or keepsake is clearly framed. Use only plain, literal everyday English suitable for someone who grew up before computers. Never mention resale prices or money.';

  const promptLines = [
    hasFocusRef
      ? `Two images are attached. Image 1 is the ACTIVE FOCUSED ITEM the user just captured moments ago ("${activeFocus!.label}" — ${activeFocus!.visualSummary}, id="${activeFocus!.id}"). Image 2 is the CURRENT LIVE CAMERA VIEW.`
      : 'Analyze the attached CURRENT LIVE CAMERA VIEW.',
    hasFocusRef
      ? [
          'First, classify how Image 2 relates to Image 1 in activeFocusRelation:',
          '- "same_item_new_clue": Image 2 is IN FOCUS (not motion-blurred or smeared) and clearly shows a NEW informative angle, flipped underside/base, back label, inside lid/door, legible maker stamp, hallmark, signature, or much closer detail of the EXACT SAME physical object from Image 1 (even if held in a hand or upside down so it looks totally different from the front).',
          '- "same_item_better_overview": Image 2 is IN FOCUS and shows the full front/overview of the EXACT SAME object from Image 1 noticeably sharper, closer, better framed, or with less glare than Image 1.',
          '- "same_item_unchanged": Image 2 still shows the Image 1 object with no new clear detail — INCLUDING whenever Image 2 has noticeable motion blur, defocus, hand-shake smear, or unreadable blurred markings (never accept a blurry shot as "same_item_new_clue" or "same_item_better_overview"; wait for a crisp view and use closerDirection "hold_steadier").',
          '- "switched_to_new_item": Image 2 is focused closely on a DIFFERENT heirloom object than Image 1.',
          '- "pulled_back_exploring": Image 2 pulled back to a wider shelf, drawer, or room view showing multiple items or a new area.',
          'When activeFocusRelation is "same_item_new_clue" or "same_item_better_overview", write focusFeedback as one short, cheerful plain-English sentence acknowledging what new detail you see (e.g., "Got a clear picture of the bottom stamp." or "Got the back label."); otherwise set focusFeedback to null.',
        ].join('\n')
      : 'Set activeFocusRelation to "none" and focusFeedback to null.',
    'In the CURRENT LIVE CAMERA VIEW, find 0 to 4 interesting heirloom objects, knick-knacks, artwork, stained glass, old silverware, keepsakes, ceramics, steins, framed prints, handmade quilts, vintage tools, clocks, antique hand-knotted area rugs, or antique and vintage furniture worth looking at.',
    'Do not dismiss carved or old wooden furniture, or small vintage curios tucked in a drawer, as mere background.',
    'Return an empty items list ([]) if the current view is severely motion-blurred/unrecognizable, or pointed only at someone\'s feet, shoes, bare hands without an heirloom, pets, ordinary wall-to-wall carpeting, plain flooring, ceiling, or modern everyday household clutter — never guess or force an item when no heirloom is clearly visible.',
    catalog.length > 0
      ? `Known items in this house: ${JSON.stringify(catalog)}. If a spotted item in the current view is the exact same physical object as a known item (including an underside or close-up of that known item), set matchedExistingItemId to its exact id; otherwise set matchedExistingItemId to null.`
      : 'Set matchedExistingItemId to null.',
    'For each item return: label (short specific name), box2d ([ymin, xmin, ymax, xmax] 0..1000 in the CURRENT LIVE CAMERA VIEW), plainInstruction (short calm step-closer or hold-steady direction if distant or slightly soft), and visualSummary (one brief factual sentence).',
    'Pick closerDirection from the enum: use "hold_steadier" if the item looks slightly motion-soft or shaky, "avoid_glare" if reflections hide details, "none" if this view already shows everything clearly, or pick the single best follow-up angle/spot (such as underside, back, dial_or_face, lower_right, handle_or_stem, joinery_or_hardware, etc.) that would help confirm maker or age. Set detailBox2d ([ymin, xmin, ymax, xmax] 0..1000) ONLY when closerDirection points to a detail area currently visible; otherwise null.',
  ];
  const prompt = promptLines.join('\n');

  const contentParts: Array<string | ReturnType<typeof dataUrlToInlinePart>> = hasFocusRef
    ? [
        prompt,
        'Image 1 (Active Focused Item Reference):',
        dataUrlToInlinePart(activeFocus!.referenceFrameDataUrl),
        'Image 2 (Current Live Camera View):',
        dataUrlToInlinePart(frameDataUrl),
      ]
    : [prompt, dataUrlToInlinePart(frameDataUrl)];

  const runWithModel = async (modelName: string, timeoutMs: number) => {
    const model = getGenerativeModel(ai, {
      model: modelName,
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: scoutSchema,
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.MINIMAL,
        },
      },
      systemInstruction,
    });
    const startedAt = Date.now();
    const res = await withAiTimeout(timeoutMs, 'live_scout_coach', (signal) =>
      model.generateContent(contentParts, { timeout: timeoutMs, signal })
    );
    warnIfSlow('live_scout_coach', modelName, startedAt);
    return { text: res.response.text(), modelUsed: modelName };
  };

  let responsePayload: { text: string; modelUsed: string };
  const primaryModel = models.stage2Coach || models.stage1Scout;
  try {
    responsePayload = await runWithModel(primaryModel, SCOUT_PRIMARY_TIMEOUT_MS);
  } catch (err) {
    if (models.stage1Scout && models.stage1Scout !== primaryModel) {
      logClientWarn(
        'scout_coach_model_fallback',
        `Primary live model ${primaryModel} failed; falling back to ${models.stage1Scout}`,
        { reason: err instanceof Error ? err.message : String(err) }
      );
      responsePayload = await runWithModel(models.stage1Scout, SCOUT_FALLBACK_TIMEOUT_MS);
    } else {
      throw err;
    }
  }

  const parsedScout = parseScoutResponse(responsePayload.text, validKnownIds);
  return {
    items: parsedScout.items,
    roomSummary: parsedScout.roomSummary,
    modelUsed: responsePayload.modelUsed,
    activeFocusRelation: parsedScout.activeFocusRelation,
    focusFeedback: parsedScout.focusFeedback,
  };
}

export function parseScoutResponse(
  rawText: string,
  validKnownIds: ReadonlySet<string>,
  nowMs: number = Date.now()
): {
  items: ScoutResult['items'];
  roomSummary: string;
  activeFocusRelation: ActiveFocusRelation;
  focusFeedback?: string;
} {
  const parsed = parseStageJson(
    rawText,
    'live_scout_coach',
    'Could not read the room scan response.'
  ) as {
    roomSummary?: string;
    activeFocusRelation?: string;
    focusFeedback?: string | null;
    items?: Array<{
      label?: string;
      plainInstruction?: string;
      visualSummary?: string;
      matchedExistingItemId?: string | null;
      closerDirection?: string;
      box2d?: unknown;
      detailBox2d?: unknown;
    }>;
  };

  const validDirections = new Set<string>(CLOSER_DIRECTIONS);
  const validRelations = new Set<string>(ACTIVE_FOCUS_RELATIONS);
  const rawRel =
    typeof parsed.activeFocusRelation === 'string' ? parsed.activeFocusRelation.trim() : 'none';
  const activeFocusRelation: ActiveFocusRelation = validRelations.has(rawRel)
    ? (rawRel as ActiveFocusRelation)
    : 'none';
  const focusFeedback =
    typeof parsed.focusFeedback === 'string' &&
    parsed.focusFeedback.trim().length > 0 &&
    parsed.focusFeedback.trim().toLowerCase() !== 'null'
      ? parsed.focusFeedback.trim()
      : undefined;

  const items: ScoutResult['items'] = [];

  for (const [idx, item] of (parsed.items ?? []).entries()) {
    if (!item || typeof item !== 'object') continue;
    const box2d = parseBoundingBox2D(item.box2d);
    if (!box2d) {
      logClientWarn('invalid_scout_box', 'Dropped scout candidate with invalid box2d');
      continue;
    }

    const rawMatch =
      typeof item.matchedExistingItemId === 'string'
        ? item.matchedExistingItemId.trim()
        : '';
    const matchedExistingItemId =
      rawMatch && rawMatch !== 'null' && validKnownIds.has(rawMatch) ? rawMatch : null;
    const label =
      typeof item.label === 'string' && item.label.trim().length > 0
        ? item.label.trim()
        : 'Interesting old item';
    const visualSummary =
      typeof item.visualSummary === 'string' && item.visualSummary.trim().length > 0
        ? item.visualSummary.trim()
        : label;
    const rawDir = typeof item.closerDirection === 'string' ? item.closerDirection.trim() : 'none';
    const dirCode: CloserDirectionCode = validDirections.has(rawDir)
      ? (rawDir as CloserDirectionCode)
      : 'none';
    const needsCloserLook = dirCode !== 'none';
    const closerHint = needsCloserLook ? CLOSER_DIRECTION_HINTS[dirCode] : undefined;

    items.push({
      id: `scout_${nowMs}_${idx}`,
      label,
      plainInstruction:
        typeof item.plainInstruction === 'string' && item.plainInstruction.trim().length > 0
          ? item.plainInstruction.trim()
          : 'Walk closer so we can see this item clearly.',
      interestReason: visualSummary,
      visualSummary,
      preliminarySummary: visualSummary,
      matchedExistingItemId,
      needsCloserLook,
      closerHint,
      box2d,
      detailBox2d: needsCloserLook ? parseBoundingBox2D(item.detailBox2d) : null,
    });

    if (items.length >= 4) break;
  }

  return {
    items,
    roomSummary:
      typeof parsed.roomSummary === 'string' && parsed.roomSummary.trim().length > 0
        ? parsed.roomSummary.trim()
        : 'Looking gently around the room.',
    activeFocusRelation,
    ...(focusFeedback ? { focusFeedback } : {}),
  };
}

function parseOptionalFiniteScore(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return undefined;
  }
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : undefined;
}

export function parseHistorianResponse(
  rawText: string,
  params: {
    workingTitle: string;
    preliminarySummary: string;
    groundingSources?: GroundingSource[];
    photoCount?: number;
  }
): HistorianResearchResult {
  const parsed = parseStageJson(
    rawText,
    'stage3_historian',
    'Could not read the historical research response.'
  );

  const historicalStory =
    typeof parsed.historicalStory === 'string' ? parsed.historicalStory.trim() : '';
  const eraGuess = typeof parsed.eraGuess === 'string' ? parsed.eraGuess.trim() : '';
  if (!historicalStory || !eraGuess) {
    throw new Error('Historical research response was incomplete.');
  }

  const scores = clampScoreBreakdown({
    ageAndAuthenticityScore: parseOptionalFiniteScore(parsed.ageAndAuthenticityScore),
    conversationSparkScore: parseOptionalFiniteScore(parsed.conversationSparkScore),
    historicalStoryScore: parseOptionalFiniteScore(parsed.historicalStoryScore),
  });

  const title =
    typeof parsed.title === 'string' && parsed.title.trim().length > 0
      ? parsed.title.trim()
      : params.workingTitle;
  const visualSummary =
    typeof parsed.visualSummary === 'string' && parsed.visualSummary.trim().length > 0
      ? parsed.visualSummary.trim()
      : params.preliminarySummary;

  const rawHeroIdx = parseOptionalFiniteScore(parsed.bestHeroPhotoIndex);
  let bestHeroPhotoIndex: number | undefined;
  if (rawHeroIdx !== undefined) {
    const roundedIdx = Math.round(rawHeroIdx);
    if (
      roundedIdx >= 0 &&
      (params.photoCount === undefined ||
        (params.photoCount > 0 && roundedIdx < params.photoCount))
    ) {
      bestHeroPhotoIndex = roundedIdx;
    }
  }

  let keepPhotoIndices: number[] | undefined;
  if (Array.isArray(parsed.keepPhotoIndices)) {
    const seen = new Set<number>();
    const kept: number[] = [];
    for (const rawIdx of parsed.keepPhotoIndices) {
      const parsedIdx = parseOptionalFiniteScore(rawIdx);
      if (parsedIdx === undefined) continue;
      const roundedIdx = Math.round(parsedIdx);
      if (
        roundedIdx >= 0 &&
        (params.photoCount === undefined ||
          (params.photoCount > 0 && roundedIdx < params.photoCount)) &&
        !seen.has(roundedIdx)
      ) {
        seen.add(roundedIdx);
        kept.push(roundedIdx);
      }
    }
    const ensuredHero =
      bestHeroPhotoIndex ??
      (params.photoCount !== undefined && params.photoCount > 0 ? 0 : undefined);
    if (ensuredHero !== undefined && !seen.has(ensuredHero)) {
      kept.unshift(ensuredHero);
    }
    if (kept.length > 0) {
      keepPhotoIndices = kept;
    }
  }

  return {
    title,
    eraGuess,
    visualSummary,
    authenticityStatus: normalizeAuthenticityStatus(parsed.authenticityStatus),
    ...scores,
    historicalStory,
    groundingSources: (params.groundingSources ?? []).slice(0, MAX_GROUNDING_SOURCES),
    ...(bestHeroPhotoIndex !== undefined ? { bestHeroPhotoIndex } : {}),
    ...(keepPhotoIndices !== undefined ? { keepPhotoIndices } : {}),
  };
}

/**
 * STAGE 3 — Historical Researcher, Hero Picker, Photo Curator & History Scorer (gemini-4-neon + Google Search Grounding)
 * Researches verifiable historical facts, materials, maker clues, and authenticity details using the cluster
 * of captured pictures, picks the clearest full-item portrait as `bestHeroPhotoIndex`, and curates `keepPhotoIndices`
 * (dropping motion-blurred smears and redundant inferior duplicate angles while preserving smooth low-texture surfaces)
 * in the exact same call.
 * Scoring priority: 1. Age & Authenticity (0–45), 2. Conversation Spark (0–35), 3. Historical Story (0–20).
 * Resale price has ZERO weight. Reproductions can still score high for a great story.
 */
export async function researchStoryWithGemini(params: {
  photoDataUrls: string[];
  workingTitle: string;
  preliminarySummary: string;
}): Promise<HistorianResearchResult> {
  const { ai, models } = await requireAiContext();
  const historianSchema = Schema.object({
    properties: {
      title: Schema.string(),
      eraGuess: Schema.string(),
      visualSummary: Schema.string(),
      authenticityStatus: Schema.string(),
      ageAndAuthenticityScore: Schema.number(),
      conversationSparkScore: Schema.number(),
      historicalStoryScore: Schema.number(),
      bestHeroPhotoIndex: Schema.number(),
      keepPhotoIndices: Schema.array({ items: Schema.number() }),
      historicalStory: Schema.string(),
    },
  });

  const model = getGenerativeModel(ai, {
    model: models.stage3Historian,
    tools: [{ googleSearch: {} }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: historianSchema,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW,
      },
    },
    systemInstruction: [
      'You are a factual museum and decorative-arts researcher.',
      'Stay strictly in your lane: you do NOT know this family\'s personal memories or how they acquired the item, so NEVER invent or speculate about family stories, never use sentimental filler ("lovely", "wonderful memories", "magic"), never write conversation starters or questions, and NEVER mention resale value, collector market price, or dollar amounts.',
      'You MUST respond with a single valid JSON object (no surrounding prose) matching these exact keys:',
      'title, eraGuess, visualSummary, authenticityStatus, ageAndAuthenticityScore, conversationSparkScore, historicalStoryScore, bestHeroPhotoIndex, keepPhotoIndices, historicalStory.',
      'authenticityStatus must be EXACTLY one of: "Likely Authentic Original", "Reproduction with a Great Story", or "Needs More Clues".',
      'Scoring priority (sum up to 100): ageAndAuthenticityScore (0-45), conversationSparkScore (0-35), historicalStoryScore (0-20). Note: reproductions with real historical roots can still earn high scores.',
      'Set bestHeroPhotoIndex to the 0-based index (0 to N-1) of the attached photo that makes the sharpest, best-framed main cover picture of the whole item right-side-up (always prefer a clear full view of the item over an upside-down underside, back label, tight macro stamp, or motion-blurred frame).',
      'Set keepPhotoIndices to the array of 0-based indices (0 to N-1) worth keeping in the saved item gallery: ALWAYS include bestHeroPhotoIndex, plus every sharp, legible distinct angle, underside, back, label, signature, or maker stamp (including smooth low-texture porcelain, silver, glass, or plain surfaces that are genuinely in focus), while EXCLUDING any photo with noticeable motion blur, heavy defocus, or a redundant inferior duplicate of the exact same front view.',
      'Using the photo(s) and Google Search, write historicalStory as 2 to 4 clear plain-English paragraphs separated by blank lines covering only concrete, verifiable historical facts about the object — what it is, probable maker/origin and era, materials and construction techniques, how items like this were historically used, and physical clues distinguishing a period original from a later reproduction — and then stop.',
    ].join(' '),
  });

  const parts: Array<string | ReturnType<typeof dataUrlToInlinePart>> = [
    `Item to research: ${params.workingTitle}. Earlier notes: ${params.preliminarySummary}. Use Google Search to check maker marks, historical periods, craft techniques, cultural origins, and genuine vs. reproduction clues. State verifiable historical facts only — no family speculation, no sentimental filler, and no questions. Return JSON only.`,
  ];
  if (params.photoDataUrls.length > 0) {
    parts.push(
      `Here are ${params.photoDataUrls.length} picture(s) captured of this item (indexed 0 to ${params.photoDataUrls.length - 1}):`
    );
    for (const [idx, url] of params.photoDataUrls.entries()) {
      parts.push(`Photo ${idx}:`);
      parts.push(dataUrlToInlinePart(url));
    }
  }

  const startedAt = Date.now();
  const result = await withAiTimeout(HISTORIAN_TIMEOUT_MS, 'stage3_historian', (signal) =>
    model.generateContent(parts, { timeout: HISTORIAN_TIMEOUT_MS, signal })
  );
  warnIfSlow('stage3_historian', models.stage3Historian, startedAt);

  const response = result.response;

  // Extract Google Search grounding sources when available.
  const groundingSources: GroundingSource[] = [];
  const candidate = response.candidates?.[0] as
    | { groundingMetadata?: { groundingChunks?: Array<{ web?: { title?: string; uri?: string } }> } }
    | undefined;
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  for (const chunk of chunks) {
    if (chunk.web?.uri) {
      groundingSources.push({
        title: chunk.web.title || chunk.web.uri,
        url: chunk.web.uri,
      });
    }
  }

  return parseHistorianResponse(response.text(), {
    workingTitle: params.workingTitle,
    preliminarySummary: params.preliminarySummary,
    groundingSources,
    photoCount: params.photoDataUrls.length,
  });
}

function toValidPhotoIndex(raw: unknown, photoCount: number): number | null {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return null;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 0 || num >= photoCount) {
    return null;
  }
  return num;
}

/**
 * Deterministically validates AI photo-bucketing output across `0..photoCount-1`:
 * - Deduplicates photo indices across buckets so one photo never enters two items.
 * - Ensures `heroPhotoIndex` belongs to `photoIndices` and is never flagged as a detail shot.
 * - Places any omitted photo index into its own single-photo fallback bucket so zero uploaded photos are lost.
 */
export function parsePhotoBucketsResponse(
  rawText: string,
  photoCount: number,
  validKnownIds: ReadonlySet<string>
): UploadedPhotoBucket[] {
  if (photoCount <= 0) {
    return [];
  }
  const parsed = parseStageJson(
    rawText,
    'photo_bucketer',
    'Could not read the photo grouping response.'
  ) as {
    groups?: Array<{
      workingTitle?: unknown;
      visualSummary?: unknown;
      matchedExistingItemId?: unknown;
      photoIndices?: unknown;
      detailPhotoIndices?: unknown;
      heroPhotoIndex?: unknown;
    }>;
  };

  const assigned = new Set<number>();
  const buckets: UploadedPhotoBucket[] = [];

  for (const rawGroup of parsed.groups ?? []) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const rawIndices = Array.isArray(rawGroup.photoIndices) ? rawGroup.photoIndices : [];
    const photoIndices: number[] = [];
    for (const rawIdx of rawIndices) {
      const idx = toValidPhotoIndex(rawIdx, photoCount);
      if (idx !== null && !assigned.has(idx)) {
        assigned.add(idx);
        photoIndices.push(idx);
      }
    }
    if (photoIndices.length === 0) continue;

    const indexSet = new Set(photoIndices);
    const rawDetails = Array.isArray(rawGroup.detailPhotoIndices) ? rawGroup.detailPhotoIndices : [];
    const detailSet = new Set<number>();
    for (const rawIdx of rawDetails) {
      const idx = toValidPhotoIndex(rawIdx, photoCount);
      if (idx !== null && indexSet.has(idx)) {
        detailSet.add(idx);
      }
    }

    const candidateHero = toValidPhotoIndex(rawGroup.heroPhotoIndex, photoCount);
    let heroPhotoIndex: number;
    if (
      candidateHero !== null &&
      indexSet.has(candidateHero) &&
      (!detailSet.has(candidateHero) || detailSet.size === photoIndices.length)
    ) {
      heroPhotoIndex = candidateHero;
    } else {
      heroPhotoIndex = photoIndices.find((idx) => !detailSet.has(idx)) ?? photoIndices[0];
    }
    detailSet.delete(heroPhotoIndex);

    const rawMatch =
      typeof rawGroup.matchedExistingItemId === 'string'
        ? rawGroup.matchedExistingItemId.trim()
        : '';
    const matchedExistingItemId =
      rawMatch && rawMatch !== 'null' && validKnownIds.has(rawMatch) ? rawMatch : null;

    const workingTitle =
      typeof rawGroup.workingTitle === 'string' && rawGroup.workingTitle.trim().length > 0
        ? rawGroup.workingTitle.trim().slice(0, 120)
        : 'Family Keepsake';
    const visualSummary =
      typeof rawGroup.visualSummary === 'string' && rawGroup.visualSummary.trim().length > 0
        ? rawGroup.visualSummary.trim().slice(0, 260)
        : workingTitle;

    buckets.push({
      workingTitle,
      visualSummary,
      matchedExistingItemId,
      photoIndices,
      detailPhotoIndices: photoIndices.filter((idx) => detailSet.has(idx)),
      heroPhotoIndex,
    });
  }

  for (let idx = 0; idx < photoCount; idx++) {
    if (!assigned.has(idx)) {
      buckets.push({
        workingTitle: 'Family Keepsake',
        visualSummary: 'Uploaded family photo',
        matchedExistingItemId: null,
        photoIndices: [idx],
        detailPhotoIndices: [],
        heroPhotoIndex: idx,
      });
    }
  }

  return buckets;
}

/**
 * Groups 1..20 uploaded photos into per-item clusters in one multimodal pass (`gemini-helium`),
 * matching angles/undersides/stamps of the same physical object together, selecting each item's
 * initial cover hero photo, and linking against already-saved house items to prevent duplicates.
 */
export async function bucketUploadedPhotosWithGemini(params: {
  previewDataUrls: string[];
  existingItems: HistoryItem[];
  inFlightItems?: InFlightItemSummary[];
}): Promise<UploadedPhotoBucket[]> {
  const count = params.previewDataUrls.length;
  if (count === 0) {
    return [];
  }

  const { ai, models } = await requireAiContext();

  const bucketSchema = Schema.object({
    properties: {
      groups: Schema.array({
        items: Schema.object({
          properties: {
            workingTitle: Schema.string(),
            visualSummary: Schema.string(),
            matchedExistingItemId: Schema.string({ nullable: true }),
            photoIndices: Schema.array({ items: Schema.number() }),
            detailPhotoIndices: Schema.array({ items: Schema.number() }),
            heroPhotoIndex: Schema.number(),
          },
        }),
      }),
    },
  });

  const catalog = [
    ...(params.inFlightItems ?? []).map((t) => ({
      id: t.id,
      title: t.title,
      visualSummary: t.visualSummary.slice(0, 140),
    })),
    ...params.existingItems.slice(0, 200).map((t) => ({
      id: t.id,
      title: t.title,
      ...(t.visualSummary ? { visualSummary: t.visualSummary.slice(0, 140) } : {}),
    })),
  ];
  const validKnownIds = new Set(catalog.map((c) => c.id));

  const systemInstruction =
    'You are a careful museum registrar organizing family heirloom photos uploaded from a phone. Group photos that show the exact same physical object (including front views, side/back views, opened lids or doors, undersides, maker stamps, labels, signatures, or close-up details of that same physical object) into a single item group. Keep different physical objects in separate groups. Use plain everyday English and never mention resale prices or money.';

  const promptLines = [
    `${count} uploaded photo(s) are attached below, indexed 0 to ${count - 1}.`,
    `Assign every photo index from 0 to ${count - 1} to the item group it belongs to (each index used once).`,
    'For each group return:',
    '- workingTitle: short plain-English name of the item.',
    '- visualSummary: one factual sentence describing the item.',
    '- photoIndices: all 0-based photo indices showing this exact physical item.',
    '- detailPhotoIndices: subset of photoIndices that are tight close-ups, undersides, backs, labels, or maker stamps rather than full views ([] if none).',
    '- heroPhotoIndex: the single index from photoIndices that makes the sharpest, least-glary, right-side-up full cover picture of the item (never pick a motion-blurred or out-of-focus shot when a sharper full view exists, and always prefer a clear full view over an upside-down base or tight stamp).',
    catalog.length > 0
      ? `Known items already in this house: ${JSON.stringify(catalog)}. If a group shows the exact same physical object as a known item, set matchedExistingItemId to its exact id; otherwise null.`
      : 'Set matchedExistingItemId to null.',
  ];

  const parts: Array<string | ReturnType<typeof dataUrlToInlinePart>> = [promptLines.join('\n')];
  for (const [idx, dataUrl] of params.previewDataUrls.entries()) {
    parts.push(`Photo ${idx}:`);
    parts.push(dataUrlToInlinePart(dataUrl));
  }

  const runWithModel = async (modelName: string, timeoutMs: number) => {
    const model = getGenerativeModel(ai, {
      model: modelName,
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: bucketSchema,
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.LOW,
        },
      },
      systemInstruction,
    });
    const startedAt = Date.now();
    const res = await withAiTimeout(timeoutMs, 'photo_bucketer', (signal) =>
      model.generateContent(parts, { timeout: timeoutMs, signal })
    );
    warnIfSlow('photo_bucketer', modelName, startedAt);
    return res.response.text();
  };

  const primaryModel = models.stage2Coach || models.stage1Scout;
  let responseText: string;
  try {
    responseText = await runWithModel(primaryModel, BUCKET_PRIMARY_TIMEOUT_MS);
  } catch (err) {
    if (models.stage1Scout && models.stage1Scout !== primaryModel) {
      logClientWarn(
        'photo_bucketer_model_fallback',
        `Primary bucketer model ${primaryModel} failed; falling back to ${models.stage1Scout}`,
        { reason: err instanceof Error ? err.message : String(err) }
      );
      responseText = await runWithModel(models.stage1Scout, BUCKET_FALLBACK_TIMEOUT_MS);
    } else {
      throw err;
    }
  }

  return parsePhotoBucketsResponse(responseText, count, validKnownIds);
}
