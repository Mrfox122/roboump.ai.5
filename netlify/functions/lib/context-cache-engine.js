import { GoogleAICacheManager } from "@google/generative-ai/server";
import { loadActiveCorpus } from "./rulebook-parser.js";

const CACHE_TTL_SECONDS = 1800; // 30-minute sliding TTL (zero 24/7 idle storage cost)
const CACHE_REFRESH_THRESHOLD_MS = 15 * 60 * 1000;
const CAG_COOLDOWN_MS = 10 * 60 * 1000; // 10-minute cooldown if Free Tier rejects cache creation

// Warm container memory state
const activeCaches = new Map();
let cagCooldownUntil = 0;

export class CAGUnavailableError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "CAGUnavailableError";
    this.cause = cause;
  }
}

const CAG_CANDIDATE_MODELS = [
  "models/gemini-3.5-flash-lite",
  "models/gemini-3.5-flash",
  "models/gemini-2.5-flash"
];

/**
 * Finds or creates an On-Demand Sliding-TTL Gemini Explicit Context Cache
 * containing 100% of the active Rulebook + 2027/28 CCA Manual + Glossary.
 */
async function getOrCreateRulesetCache({ apiKey, ruleSet, systemPersona }) {
  if (Date.now() < cagCooldownUntil) {
    throw new CAGUnavailableError("Context cache temporarily on Free-Tier cooldown.");
  }

  const cacheManager = new GoogleAICacheManager(apiKey);
  const displayName = `roboump-2027-v2-${ruleSet}`;
  const now = Date.now();

  // 1. Check warm in-memory handle first
  const mem = activeCaches.get(ruleSet);
  if (mem && mem.expireTimeMs - now > 60_000) {
    if (mem.expireTimeMs - now < CACHE_REFRESH_THRESHOLD_MS) {
      cacheManager
        .update(mem.cachedContent.name, {
          cachedContent: { ttlSeconds: CACHE_TTL_SECONDS }
        })
        .then((updated) => {
          activeCaches.set(ruleSet, {
            cachedContent: updated,
            expireTimeMs: new Date(updated.expireTime).getTime()
          });
        })
        .catch(() => {});
    }
    return mem.cachedContent;
  }

  try {
    // 2. Check Google's active caches list in case another serverless container warmed it
    const listRes = await cacheManager.list();
    const existingList = listRes?.cachedContents || [];
    const found = existingList.find((c) => {
      if (c.displayName !== displayName) return false;
      const exp = c.expireTime ? new Date(c.expireTime).getTime() : 0;
      return exp - now > 60_000;
    });

    if (found) {
      const expireTimeMs = new Date(found.expireTime).getTime();
      activeCaches.set(ruleSet, { cachedContent: found, expireTimeMs });
      if (expireTimeMs - now < CACHE_REFRESH_THRESHOLD_MS) {
        cacheManager
          .update(found.name, { cachedContent: { ttlSeconds: CACHE_TTL_SECONDS } })
          .catch(() => {});
      }
      return found;
    }

    // 3. Create fresh 30-minute Context Cache with 100% of [ruleSet, 'CCA', 'Glossary']
    const corpus = await loadActiveCorpus(ruleSet);
    let created = null;
    let lastCreateErr = null;
    for (const candidateModel of CAG_CANDIDATE_MODELS) {
      try {
        created = await cacheManager.create({
          model: candidateModel,
          displayName,
          systemInstruction: systemPersona,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `OFFICIAL COMPLETE REFERENCE CORPUS (${ruleSet} Official Rulebook + 2027/28 CCA Umpires Manual + Baseball Glossary):\n\n${corpus.fullFormattedCorpus}`
                }
              ]
            },
            {
              role: "model",
              parts: [
                {
                  text: `Understood. I have loaded the complete ${ruleSet} Rulebook, 2027/28 CCA Umpires Manual, and Baseball Glossary into memory and will adjudicate every question strictly from these official documents with verbatim citations.`
                }
              ]
            }
          ],
          ttlSeconds: CACHE_TTL_SECONDS
        });
        break;
      } catch (modelErr) {
        lastCreateErr = modelErr;
        if (modelErr?.status === 404 || String(modelErr?.message || "").includes("404")) {
          continue;
        }
        throw modelErr;
      }
    }
    if (!created) throw lastCreateErr;

    activeCaches.set(ruleSet, {
      cachedContent: created,
      expireTimeMs: new Date(created.expireTime).getTime()
    });
    console.log(`[CAG] Created context cache ${created.name} (${displayName}) with 30m TTL.`);
    return created;
  } catch (err) {
    // If Free Tier blocks or rate-limits Context Caching, trigger cooldown and fall back to Hybrid RAG 2.0
    const status = err?.status || 0;
    const msg = String(err?.message || "");
    if (status === 429 || status === 403 || status === 400 || /quota|limit|permission|too large|cachedContent/i.test(msg)) {
      cagCooldownUntil = Date.now() + CAG_COOLDOWN_MS;
    }
    throw new CAGUnavailableError(`Context Cache unavailable: ${msg}`, err);
  }
}

/**
 * Generates an answer using Option B (Gemini Explicit Context Cache) anchored
 * with Option A's top Hybrid RAG RRF matches (RAG + CAG synthesis).
 */
export async function generateWithCAG({
  apiKey,
  genAI,
  ruleSet,
  systemPersona,
  cagPrompt
}) {
  const cachedContent = await getOrCreateRulesetCache({
    apiKey,
    ruleSet,
    systemPersona
  });
  const cachedModel = genAI.getGenerativeModelFromCachedContent(cachedContent);
  const result = await cachedModel.generateContent(cagPrompt);
  return result.response.text();
}

/**
 * Deterministic Citation Verifier: checks whether the quoted Official Rulebook Text
 * shares strong verbatim overlap with at least one official chunk in the active corpus.
 */
export async function verifyCitationDeterministically(draftAnswer, ruleSet) {
  if (!draftAnswer || !draftAnswer.includes("**Official Rulebook Text:**")) {
    return { verified: false, reason: "Missing **Official Rulebook Text:** section" };
  }

  const quotedSection = draftAnswer.split("**Official Rulebook Text:**")[1].trim();
  if (quotedSection.length < 25) {
    return { verified: false, reason: "Quoted rulebook text too short" };
  }

  const corpus = await loadActiveCorpus(ruleSet);
  const normalize = (s) =>
    s
      .toLowerCase()
      .replace(/[*_`>#"\u2018\u2019\u201c\u201d—–-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const normQuote = normalize(quotedSection);

  // Check sliding 8-word verbatim windows from the quoted block against official chunks
  const words = normQuote.split(" ").filter((w) => w.length > 1);
  if (words.length < 8) {
    return { verified: true, reason: "Short rule quote accepted" };
  }

  const probeWindows = [];
  const step = Math.max(4, Math.floor(words.length / 4));
  for (let i = 0; i + 8 <= words.length && probeWindows.length < 5; i += step) {
    probeWindows.push(words.slice(i, i + 8).join(" "));
  }

  for (const chunk of corpus.chunks) {
    const normChunk = normalize(chunk.content);
    for (const win of probeWindows) {
      if (normChunk.includes(win)) {
        return {
          verified: true,
          matchedRuleId: chunk.rule_id,
          reason: `Deterministically verified against ${chunk.ruleset} (${chunk.rule_id})`
        };
      }
    }
  }

  return { verified: false, reason: "No verbatim 8-word window matched official corpus" };
}
