import { getGenerativeModel, Schema, ThinkingLevel } from 'firebase/ai';
import type {
  BoundingBox2D,
  CloserLookGuidance,
  GroundingSource,
  HistorianResearchResult,
  ScoutResult,
  TreasureRecord,
} from '../types/treasure';
import { getActiveModelNames, getLiveFirebaseServices } from './firebase';
import { clampScoreBreakdown, normalizeAuthenticityStatus } from './treasureMerge';
import { logClientWarn } from './clientLogger';

const SLOW_AI_CALL_MS = 8000;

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

function safeBox(raw: unknown): BoundingBox2D {
  if (Array.isArray(raw) && raw.length === 4) {
    const nums = raw.map((v) => Math.max(0, Math.min(1000, Math.round(Number(v) || 0))));
    if (nums[2] > nums[0] + 10 && nums[3] > nums[1] + 10) {
      return [nums[0], nums[1], nums[2], nums[3]];
    }
  }
  return [220, 220, 780, 780];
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

function requireAiContext() {
  const services = getLiveFirebaseServices();
  if (!services) {
    throw new Error('Live Firebase AI Logic is not configured yet.');
  }
  return { ai: services.ai, models: getActiveModelNames() };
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

/**
 * STAGE 1 — Room Scout (gemini-3.5-flash-lite, low-res frame)
 * Identifies 1–4 promising heirloom items with normalized [ymin, xmin, ymax, xmax] bounding boxes
 * and gentle, unambiguous plain-English directions (zero slang, zero dollar prices).
 */
export async function scoutRoomWithGemini(
  frameDataUrl: string,
  existingTreasures: TreasureRecord[]
): Promise<ScoutResult> {
  const { ai, models } = requireAiContext();
  const scoutSchema = Schema.object({
    properties: {
      roomSummary: Schema.string(),
      items: Schema.array({
        items: Schema.object({
          properties: {
            label: Schema.string(),
            plainInstruction: Schema.string(),
            interestReason: Schema.string(),
            box2d: Schema.array({ items: Schema.number() }),
          },
        }),
      }),
    },
  });

  const model = getGenerativeModel(ai, {
    model: models.stage1Scout,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: scoutSchema,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
    },
    systemInstruction:
      'You are a patient, warm museum guide helping grandparents and kids explore a family home for old heirloom treasures and story-rich keepsakes, including antique or vintage furniture, clocks, and rugs as well as smaller objects. Ignore modern electronics, light switches, and clutter. Use only plain, literal everyday English suitable for someone who grew up before computers. Never mention resale prices or money.',
  });

  const knownTitles = existingTreasures.map((t) => t.title).slice(0, 20).join('; ');
  const prompt = [
    'Look at this room photograph and find 1 to 4 interesting heirloom objects, artwork, stained glass, old silverware, keepsakes, ceramics, steins, framed prints, textiles, vintage tools, clocks, woven rugs, or antique and vintage furniture (old chairs, tables, chests, cabinets, or desks) worth looking closer at.',
    'Do not dismiss carved or old wooden furniture as mere room background.',
    knownTitles ? `Already found in this house (still note them if they fill the camera): ${knownTitles}.` : '',
    'For each item, return box2d as [ymin, xmin, ymax, xmax] normalized from 0 to 1000.',
    'Keep plainInstruction short, calm, and literal (for example: "That framed picture looks interesting. Walk a little closer to it.").',
  ]
    .filter(Boolean)
    .join('\n');

  const startedAt = Date.now();
  const result = await model.generateContent([prompt, dataUrlToInlinePart(frameDataUrl)]);
  warnIfSlow('stage1_scout', models.stage1Scout, startedAt);

  const parsed = parseStageJson(
    result.response.text(),
    'stage1_scout',
    'Could not read the room scan response.'
  ) as {
    roomSummary?: string;
    items?: Array<{
      label?: string;
      plainInstruction?: string;
      interestReason?: string;
      box2d?: number[];
    }>;
  };

  const items = (parsed.items ?? []).slice(0, 4).map((item, idx) => ({
    id: `scout_${Date.now()}_${idx}`,
    label: String(item.label ?? 'Interesting old item'),
    plainInstruction: String(
      item.plainInstruction ?? 'Walk closer so we can see this item clearly.'
    ),
    interestReason: String(item.interestReason ?? 'Looks like it could have a fun family story.'),
    box2d: safeBox(item.box2d),
  }));

  return {
    items,
    roomSummary: String(parsed.roomSummary ?? 'Looking gently around the room.'),
    modelUsed: models.stage1Scout,
  };
}

/**
 * STAGE 2 — Closer-Look Guidance & Deduplicator (gemini-helium, sharp frame)
 * Inspects the chosen item, checks if it matches a treasure already found in this house,
 * and returns custom plain-English guidance + target box if moving closer would help.
 */
export async function inspectCloserWithGemini(
  photoDataUrl: string,
  targetLabel: string,
  existingTreasures: TreasureRecord[]
): Promise<CloserLookGuidance> {
  const { ai, models } = requireAiContext();
  const guidanceSchema = Schema.object({
    properties: {
      matchedExistingTreasureId: Schema.string({ nullable: true }),
      workingTitle: Schema.string(),
      visualSummary: Schema.string(),
      preliminarySummary: Schema.string(),
      needsCloserLook: Schema.boolean(),
      guidanceText: Schema.string(),
      targetBox2d: Schema.array({ items: Schema.number(), nullable: true }),
    },
  });

  const model = getGenerativeModel(ai, {
    model: models.stage2Coach,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: guidanceSchema,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
    },
    systemInstruction:
      'You are a careful, patient heirloom guide helping a family check details like signatures, potter stamps, silverware hallmarks, labels, or dates. Never mention resale prices or market value. Use crystal-clear, literal everyday English.',
  });

  const catalog = existingTreasures.map((t) => ({
    id: t.id,
    title: t.title,
    visualSummary: t.visualSummary,
  }));

  const prompt = [
    `The family is looking closely at: ${targetLabel}.`,
    `Compare against already found treasures in this house: ${JSON.stringify(catalog)}. If this is clearly the exact same physical object, set matchedExistingTreasureId to that treasure's id; otherwise null.`,
    'Tell the user if guiding them to point closer at one specific detail (like a lower-right signature, a stamp underneath, a hallmark on a handle, or a label) would help confirm who made it or when.',
    'If moving closer helps, return needsCloserLook=true, a plain-English guidanceText telling them gently where to point, and targetBox2d as [ymin, xmin, ymax, xmax] normalized 0..1000.',
  ].join('\n');

  const startedAt = Date.now();
  const result = await model.generateContent([prompt, dataUrlToInlinePart(photoDataUrl)]);
  warnIfSlow('stage2_coach', models.stage2Coach, startedAt);

  const parsed = parseStageJson(
    result.response.text(),
    'stage2_coach',
    'Could not read the closer-look guidance response.'
  );

  return {
    matchedExistingTreasureId:
      typeof parsed.matchedExistingTreasureId === 'string' &&
      parsed.matchedExistingTreasureId.trim().length > 0 &&
      parsed.matchedExistingTreasureId !== 'null'
        ? parsed.matchedExistingTreasureId.trim()
        : null,
    workingTitle: String(parsed.workingTitle ?? targetLabel),
    visualSummary: String(parsed.visualSummary ?? targetLabel),
    preliminarySummary: String(
      parsed.preliminarySummary ?? 'This piece has interesting handmade details.'
    ),
    needsCloserLook: Boolean(parsed.needsCloserLook),
    guidanceText: String(
      parsed.guidanceText ??
        'Move a little closer to look for a signature, date, or stamped mark.'
    ),
    targetBox2d: parsed.needsCloserLook ? safeBox(parsed.targetBox2d) : null,
  };
}

/**
 * STAGE 3 — Historical Researcher & Coolness Scorer (gemini-4-neon + Google Search Grounding)
 * Researches verifiable historical facts, materials, maker clues, and authenticity details using sharp captured pictures.
 * Does NOT generate forced conversation questions or speculate about a family's personal memories.
 * Scoring priority: 1. Age & Authenticity (0–45), 2. Conversation Spark (0–35), 3. Historical Story (0–20).
 * Resale price has ZERO weight. Reproductions can still score high for a great story.
 */
export async function researchStoryWithGemini(params: {
  photoDataUrls: string[];
  workingTitle: string;
  preliminarySummary: string;
}): Promise<HistorianResearchResult> {
  const { ai, models } = requireAiContext();
  const historianSchema = Schema.object({
    properties: {
      title: Schema.string(),
      eraGuess: Schema.string(),
      visualSummary: Schema.string(),
      authenticityStatus: Schema.string(),
      ageAndAuthenticityScore: Schema.number(),
      conversationSparkScore: Schema.number(),
      historicalStoryScore: Schema.number(),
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
      'title, eraGuess, visualSummary, authenticityStatus, ageAndAuthenticityScore, conversationSparkScore, historicalStoryScore, historicalStory.',
      'authenticityStatus must be EXACTLY one of: "Likely Authentic Original", "Reproduction with a Great Story", or "Needs More Clues".',
      'Scoring priority (sum up to 100): ageAndAuthenticityScore (0-45), conversationSparkScore (0-35), historicalStoryScore (0-20). Note: reproductions with real historical roots can still earn high scores.',
      'Using the photo(s) and Google Search, write historicalStory as 2 to 4 clear plain-English paragraphs separated by blank lines covering only concrete, verifiable historical facts about the object — what it is, probable maker/origin and era, materials and construction techniques, how items like this were historically used, and physical clues distinguishing a period original from a later reproduction — and then stop.',
    ].join(' '),
  });

  const parts: Array<string | ReturnType<typeof dataUrlToInlinePart>> = [
    `Item to research: ${params.workingTitle}. Earlier notes: ${params.preliminarySummary}. Use Google Search to check maker marks, historical periods, craft techniques, cultural origins, and genuine vs. reproduction clues. State verifiable historical facts only — no family speculation, no sentimental filler, and no questions. Return JSON only.`,
  ];
  if (params.photoDataUrls.length > 0) {
    parts.push('Here are the clear pictures captured of this item:');
    for (const url of params.photoDataUrls) {
      parts.push(dataUrlToInlinePart(url));
    }
  }

  const startedAt = Date.now();
  const result = await model.generateContent(parts);
  warnIfSlow('stage3_historian', models.stage3Historian, startedAt);

  const response = result.response;
  const parsed = parseStageJson(response.text(), 'stage3_historian');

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

  const scores = clampScoreBreakdown({
    ageAndAuthenticityScore: Number(parsed.ageAndAuthenticityScore) || 26,
    conversationSparkScore: Number(parsed.conversationSparkScore) || 24,
    historicalStoryScore: Number(parsed.historicalStoryScore) || 14,
  });

  return {
    title: String(parsed.title ?? params.workingTitle),
    eraGuess: String(parsed.eraGuess ?? 'History period still being confirmed'),
    visualSummary: String(parsed.visualSummary ?? params.preliminarySummary),
    authenticityStatus: normalizeAuthenticityStatus(String(parsed.authenticityStatus ?? 'Needs More Clues')),
    ...scores,
    historicalStory: String(
      parsed.historicalStory ??
        "Exact maker and date details could not be confirmed from this view alone. Check for a maker's stamp, label, or joinery mark to narrow down when and where it was made."
    ),
    groundingSources: groundingSources.slice(0, 4),
  };
}
