const { GoogleGenerativeAI } = require('@google/generative-ai');
const { GEMINI_API_KEY } = require('../../config/env.config');

const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash', 'gemini-flash-latest'];
const GEMINI_TIMEOUT_MS = 8000;

const TOP_CATEGORIES = ['UPPER_WEAR'];
const ONE_PIECE_CATEGORIES = ['ONE_PIECE', 'FULL_BODY'];
const BOTTOM_CATEGORIES = ['LOWER_WEAR'];
const OUTERWEAR_CATEGORIES = ['OUTERWEAR'];

const classifyGarmentSlot = (item) => {
  const cat = String(item?.category || '').trim().toUpperCase();
  if (TOP_CATEGORIES.includes(cat)) return 'UPPER_WEAR';
  if (ONE_PIECE_CATEGORIES.includes(cat)) return 'ONE_PIECE';
  if (BOTTOM_CATEGORIES.includes(cat)) return 'LOWER_WEAR';
  if (OUTERWEAR_CATEGORIES.includes(cat)) return 'OUTERWEAR';
  return 'OTHER';
};

const getPrimaryImageUrl = (item) => {
  if (!Array.isArray(item?.images) || item.images.length === 0) return '';
  const primary = item.images.find((img) => img.isPrimary) || item.images[0];
  return primary?.url || '';
};

const buildCombinationKey = ({ topWearId, bottomWearId, outerwearId }) =>
  [topWearId || '', bottomWearId || '', outerwearId || ''].map(String).join(':');

/**
 * Score and cap wardrobe items to keep Gemini prompt fast and token-efficient
 */
const selectTopGarmentsForPrompt = (items, { eventType, season }) => {
  const scored = items
    .map((item) => {
      const slot = classifyGarmentSlot(item);
      if (slot === 'OTHER' || !getPrimaryImageUrl(item)) return null;

      let score = 0;
      const occasions = Array.isArray(item.occasion) ? item.occasion.map((o) => String(o).toUpperCase()) : [];
      const seasons = Array.isArray(item.season) ? item.season.map((s) => String(s).toUpperCase()) : [];

      if (eventType && occasions.some((o) => o.includes(eventType) || eventType.includes(o))) {
        score += 30;
      }
      if (season && (seasons.includes(season) || seasons.includes('ALL_SEASON'))) {
        score += 20;
      }
      if (item.isFavorite) score += 10;
      // Gently boost under-worn items so wardrobe rotation stays fresh
      const wearCount = Number(item.wearCount) || 0;
      score += Math.max(0, 10 - Math.min(wearCount, 10));

      return { item, slot, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const buckets = {
    UPPER_WEAR: [],
    LOWER_WEAR: [],
    ONE_PIECE: [],
    OUTERWEAR: [],
  };
  const caps = { UPPER_WEAR: 16, LOWER_WEAR: 14, ONE_PIECE: 8, OUTERWEAR: 7 };

  for (const entry of scored) {
    if (buckets[entry.slot].length < caps[entry.slot]) {
      buckets[entry.slot].push(entry.item);
    }
  }

  return [
    ...buckets.UPPER_WEAR,
    ...buckets.LOWER_WEAR,
    ...buckets.ONE_PIECE,
    ...buckets.OUTERWEAR,
  ];
};

const serializeGarment = (item) => ({
  id: item._id.toString(),
  name: item.name,
  slot: classifyGarmentSlot(item),
  subCategory: item.subCategory || '',
  color: item.color || item.attributes?.get?.('primaryColor') || '',
  pattern: item.pattern || '',
  fabric: item.fabric || '',
  fit: item.fit || '',
  neckline: item.neckline || '',
  sleeveLength: item.sleeveLength || '',
  occasion: item.occasion || [],
  season: item.season || [],
  style: item.style || [],
  isFavorite: Boolean(item.isFavorite),
  wearCount: Number(item.wearCount) || 0,
});

const serializeJewellery = (jItem) => ({
  id: jItem._id.toString(),
  name: jItem.name || 'Jewellery',
  category: jItem.jewelleryCategory?.name || 'Accessory',
  type: jItem.type || '',
  color: jItem.color || '',
  gemstone: jItem.gemstone || '',
});

/**
 * Deterministic fallback when Gemini is unavailable or returns invalid IDs
 */
const buildFallbackCombinations = (items, jewelleryItems, excludeKeys = new Set(), count = 3) => {
  const tops = items.filter((it) => classifyGarmentSlot(it) === 'UPPER_WEAR');
  const bottoms = items.filter((it) => classifyGarmentSlot(it) === 'LOWER_WEAR');
  const onePieces = items.filter((it) => classifyGarmentSlot(it) === 'ONE_PIECE');
  const outerwears = items.filter((it) => classifyGarmentSlot(it) === 'OUTERWEAR');

  const combinations = [];
  const usedKeys = new Set(excludeKeys);

  for (const top of tops) {
    for (const bottom of bottoms) {
      if (combinations.length >= count) break;
      const outerwear = outerwears[combinations.length % (outerwears.length || 1)] || null;
      const candidate = {
        title: `${top.color || ''} ${top.subCategory || top.name} & ${bottom.subCategory || bottom.name}`.trim(),
        topWearId: top._id,
        bottomWearId: bottom._id,
        outerwearId: outerwear ? outerwear._id : null,
        jewelleryIds: jewelleryItems.slice(0, 1).map((j) => j._id),
        matchScore: 84,
        styleNotes: `Balanced pairing of ${top.name} with ${bottom.name} from your wardrobe.`,
      };
      const key = buildCombinationKey(candidate);
      if (!usedKeys.has(key)) {
        usedKeys.add(key);
        combinations.push(candidate);
      }
    }
    if (combinations.length >= count) break;
  }

  for (const piece of onePieces) {
    if (combinations.length >= count) break;
    const candidate = {
      title: piece.name,
      topWearId: piece._id,
      bottomWearId: null,
      outerwearId: null,
      jewelleryIds: jewelleryItems.slice(0, 1).map((j) => j._id),
      matchScore: 86,
      styleNotes: `Effortless one-piece look centered around ${piece.name}.`,
    };
    const key = buildCombinationKey(candidate);
    if (!usedKeys.has(key)) {
      usedKeys.add(key);
      combinations.push(candidate);
    }
  }

  return combinations;
};

/**
 * Validate and normalize Gemini-returned combinations against real owned items
 */
const validateGeminiCombinations = (rawList, itemsById, jewelleryById, excludeKeys) => {
  if (!Array.isArray(rawList)) return [];

  const valid = [];
  const seenKeys = new Set(excludeKeys);

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;

    const topItem = entry.topWearId ? itemsById.get(String(entry.topWearId).trim()) : null;
    const bottomItem = entry.bottomWearId ? itemsById.get(String(entry.bottomWearId).trim()) : null;
    const outerwearItem = entry.outerwearId ? itemsById.get(String(entry.outerwearId).trim()) : null;

    if (!topItem) continue;
    const topSlot = classifyGarmentSlot(topItem);

    let resolvedBottom = null;
    if (topSlot === 'UPPER_WEAR') {
      if (!bottomItem || classifyGarmentSlot(bottomItem) !== 'LOWER_WEAR') continue;
      resolvedBottom = bottomItem._id;
    } else if (topSlot !== 'ONE_PIECE') {
      continue;
    }

    const resolvedOuterwear =
      outerwearItem && classifyGarmentSlot(outerwearItem) === 'OUTERWEAR' ? outerwearItem._id : null;

    const resolvedJewellery = Array.isArray(entry.jewelleryIds)
      ? [...new Set(entry.jewelleryIds.map((id) => String(id).trim()))]
          .filter((id) => jewelleryById.has(id))
          .slice(0, 2)
          .map((id) => jewelleryById.get(id)._id)
      : [];

    const normalized = {
      title: String(entry.title || 'Curated Look').trim().slice(0, 80),
      topWearId: topItem._id,
      bottomWearId: resolvedBottom,
      outerwearId: resolvedOuterwear,
      jewelleryIds: resolvedJewellery,
      matchScore: Math.min(100, Math.max(50, Number(entry.matchScore) || 88)),
      styleNotes: String(entry.styleNotes || '').trim().slice(0, 400),
    };

    const key = buildCombinationKey(normalized);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      valid.push(normalized);
    }
  }

  return valid;
};

/**
 * Generate 3-4 curated outfit combinations using Gemini + wardrobe/jewellery metadata
 */
const generateSuggestedCombinations = async ({
  items,
  jewelleryItems = [],
  eventType = '',
  season = '',
  timeOfDay = '',
  customPrompt = '',
  userGender = 'UNSPECIFIED',
  excludeCombinationKeys = [],
  limit = 4,
}) => {
  const promptGarments = selectTopGarmentsForPrompt(items, { eventType, season });
  const promptJewellery = jewelleryItems.slice(0, 15);
  const excludeSet = new Set(excludeCombinationKeys);

  const itemsById = new Map(items.map((it) => [it._id.toString(), it]));
  const jewelleryById = new Map(jewelleryItems.map((j) => [j._id.toString(), j]));

  if (!GEMINI_API_KEY || promptGarments.length === 0) {
    return buildFallbackCombinations(items, jewelleryItems, excludeSet, limit);
  }

  const contextLines = [
    eventType ? `- Event / Occasion: ${eventType}` : null,
    season ? `- Season: ${season}` : null,
    timeOfDay ? `- Time of Day: ${timeOfDay}` : null,
    customPrompt ? `- User Request: "${customPrompt}"` : null,
    `- User Gender Profile: ${userGender || 'UNSPECIFIED'}`,
  ]
    .filter(Boolean)
    .join('\n');

  const prompt = `You are an expert personal fashion stylist for the Arangtik Digital Wardrobe app.
Curate up to ${limit} distinct, stylish outfit combinations strictly from the user's inventory below.

USER CONTEXT:
${contextLines}

WARDROBE GARMENTS (JSON):
${JSON.stringify(promptGarments.map(serializeGarment))}

AVAILABLE JEWELLERY (JSON):
${JSON.stringify(promptJewellery.map(serializeJewellery))}

${excludeCombinationKeys.length > 0 ? `DO NOT REPEAT these already-shown combinations (top:bottom:outerwear): ${excludeCombinationKeys.join(', ')}` : ''}

STRICT RULES:
1. Only use exact "id" values from WARDROBE GARMENTS and AVAILABLE JEWELLERY. Never invent items.
2. For two-piece outfits: "topWearId" MUST have slot "UPPER_WEAR" and "bottomWearId" MUST have slot "LOWER_WEAR".
3. For one-piece outfits: "topWearId" MUST have slot "ONE_PIECE" and "bottomWearId" MUST be null.
4. "outerwearId" is optional and MUST have slot "OUTERWEAR" (or null).
5. "jewelleryIds" is optional (0 to 2 items max, never two items of the same jewellery category like two necklaces).
6. Prioritize color harmony, occasion appropriateness, season comfort, and user's custom request.

Return ONLY a raw JSON array (no markdown, no backticks):
[
  {
    "title": "Short chic outfit title",
    "topWearId": "id",
    "bottomWearId": "id_or_null",
    "outerwearId": "id_or_null",
    "jewelleryIds": ["id"],
    "matchScore": 94,
    "styleNotes": "1-2 sentences explaining why this outfit fits the context."
  }
]`;

  const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);

  for (const modelName of GEMINI_MODELS) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName });
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timeout on ${modelName}`)), GEMINI_TIMEOUT_MS)
      );
      const result = await Promise.race([model.generateContent(prompt), timeoutPromise]);
      const text = result.response.text().trim();
      const cleanJson = text.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);

      const validated = validateGeminiCombinations(parsed, itemsById, jewelleryById, excludeSet);
      if (validated.length > 0) {
        return validated.slice(0, limit);
      }
    } catch (err) {
      console.warn(`[AiSuggestion] Gemini ${modelName} failed: ${err.message}`);
    }
  }

  return buildFallbackCombinations(items, jewelleryItems, excludeSet, limit);
};

module.exports = {
  classifyGarmentSlot,
  getPrimaryImageUrl,
  buildCombinationKey,
  generateSuggestedCombinations,
};
