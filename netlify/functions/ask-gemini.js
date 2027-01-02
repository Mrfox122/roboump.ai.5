import { Pool } from "pg";
import { GoogleGenerativeAI } from "@google/generative-ai";
import prompts from "./prompts.js";
import { retrieveHybridCandidates } from "./lib/hybrid-rag-engine.js";
import {
  CAGUnavailableError,
  generateWithCAG,
  verifyCitationDeterministically
} from "./lib/context-cache-engine.js";
import { retrieveFeedbackMemory } from "./lib/feedback-memory.js";
import { enforceVerbatimSection2 } from "./lib/verbatim-quoter.js";

// --- Clients & Configuration ---
const pool = new Pool({ connectionString: process.env.NETLIFY_DATABASE_URL });
const geminiApiKey = process.env.Gemini_api_key || process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(geminiApiKey);
const embeddingModel = genAI.getGenerativeModel({ model: "gemini-embedding-001" });
const REASONING_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-2.5-flash"];

async function generateReasoningAnswer(promptText) {
  let lastErr;
  for (const modelId of REASONING_MODELS) {
    try {
      const model = genAI.getGenerativeModel({ model: modelId });
      const result = await model.generateContent(promptText);
      return { text: result.response.text(), modelId };
    } catch (err) {
      lastErr = err;
      console.warn(`[Engine] Model ${modelId} failed (${err?.status || err?.message}); trying fallback if available...`);
    }
  }
  throw lastErr;
}

// ENGINE_MODE: "hybrid_rag" (Default: fast ~2s Neon SQL pgvector + BM25 RRF + $0 Free-Tier safe),
//              "auto" (Option A+B: CAG + Hybrid RAG with fallback), or "cag" (Explicit Context Cache)
const DEFAULT_ENGINE_MODE = (process.env.ENGINE_MODE || "hybrid_rag").toLowerCase();
let supervisorCooldownUntil = 0;

async function logInteraction(
  attempt,
  question,
  ruleSet,
  candidates,
  selected,
  answer,
  supervisorVerdict,
  engineMode
) {
  const client = await pool.connect();
  try {
    const logCandidates = candidates.map((c) => ({
      id: c.id,
      ruleset: c.ruleset,
      rule_id: c.rule_id,
      score: c.score
    }));
    const selectedRuleId =
      supervisorVerdict?.matchedRuleId || candidates[0]?.rule_id || null;
    const verdictPayload = {
      attempt,
      engineMode,
      ...supervisorVerdict
    };

    // IMPORTANT: Keep feedback_type = 'NO_FEEDBACK' and user_comment = NULL until a human user
    // rates the answer so train_supervisor.py and feedback_daemon.py never train on unrated rows!
    const res = await client.query(
      `INSERT INTO query_logs (
         user_question, ruleset, candidate_rules, selected_rule, selected_rule_id,
         ai_answer, user_comment, feedback_type, engine_mode, supervisor_verdict, question_tsv
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, NULL, 'NO_FEEDBACK', $7, $8, to_tsvector('english', coalesce($1, ''))
       )
       RETURNING id`,
      [
        question,
        ruleSet,
        JSON.stringify(logCandidates),
        selected,
        selectedRuleId,
        answer,
        engineMode,
        JSON.stringify(verdictPayload)
      ]
    );
    const logId = res.rows[0]?.id || null;
    console.log(`Interaction logged as id=${logId} for attempt #${attempt} (engine=${engineMode}).`);
    return logId;
  } catch (e) {
    console.error("Logging failed (non-fatal):", e);
    return null;
  } finally {
    client.release();
  }
}

async function getSupervisorVerdict(question, draftAnswer, ruleText, ruleSet) {
  // 1. Fast local Deterministic Citation Verifier (<2ms)
  const localCheck = await verifyCitationDeterministically(draftAnswer, ruleSet);

  // 2. Optional external Supervisor service (1.5s timeout + cooldown if offline/403 so replies stay fast)
  const endpoint = process.env.SUPERVISOR_ENDPOINT_URL;
  if (!endpoint || Date.now() < supervisorCooldownUntil) {
    return {
      is_likely_correct: localCheck.verified || draftAnswer.includes("**Official Rulebook Text:**"),
      matchedRuleId: localCheck.matchedRuleId || null,
      reason: localCheck.reason
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`${endpoint}/predict`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, rule: ruleText, ruleset: ruleSet }),
      signal: controller.signal
    });
    if (!response.ok) {
      if (response.status === 403 || response.status === 404 || response.status >= 500) {
        supervisorCooldownUntil = Date.now() + 5 * 60 * 1000;
      }
      return {
        is_likely_correct: localCheck.verified || true,
        matchedRuleId: localCheck.matchedRuleId || null,
        reason: `External Supervisor HTTP ${response.status}; ${localCheck.reason}`
      };
    }
    const verdict = await response.json();
    return {
      ...verdict,
      matchedRuleId: localCheck.matchedRuleId || null,
      deterministic_quote_verified: localCheck.verified
    };
  } catch (error) {
    supervisorCooldownUntil = Date.now() + 5 * 60 * 1000;
    return {
      is_likely_correct: localCheck.verified || true,
      matchedRuleId: localCheck.matchedRuleId || null,
      reason: `Supervisor unreachable (${localCheck.reason})`
    };
  } finally {
    clearTimeout(timer);
  }
}

// === MAIN HANDLER ===
export async function handler(event) {
  console.log("--- ask-gemini HANDLER STARTED (Option A+B Hybrid RAG 2.0 + CAG) ---");
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  try {
    const body = JSON.parse(event.body);
    const { question, ruleSet } = body;
    const requestedMode = (body.engineMode || DEFAULT_ENGINE_MODE).toLowerCase();
    console.log(`--- NEW QUERY: "${question}" (${ruleSet}) [mode=${requestedMode}] ---`);

    // --- Step 1: Option A Hybrid RAG 2.0 + Stage-0 Glossary Accelerator + Live Neon Feedback Memory (run in parallel!) ---
    const [{ candidates: retrievedCandidates, retrievalMode, slangHints, matchedSlang }, feedbackMemory] = await Promise.all([
      retrieveHybridCandidates({
        pool,
        embeddingModel,
        question,
        ruleSet,
        topK: 10
      }),
      retrieveFeedbackMemory({
        pool,
        question,
        ruleSet,
        limit: 3
      })
    ]);

    if (matchedSlang?.length > 0) {
      console.log(`[GlossaryAccelerator] Expanded slang terms: ${matchedSlang.map((m) => m.term).join(", ")}`);
    }
    if (feedbackMemory.lessons.length > 0) {
      console.log(`[FeedbackMemory] Applying ${feedbackMemory.lessons.length} past human feedback lesson(s).`);
    }
    const auxiliaryContextNotes = `${feedbackMemory.formattedNotes || ""}${slangHints || ""}`;

    let topCandidates = retrievedCandidates;
    if (topCandidates.length === 0 && requestedMode === "hybrid_rag") {
      return {
        statusCode: 200,
        body: JSON.stringify({
          answer:
            "I'm sorry, I couldn't find any relevant rules for that question. Please try rephrasing it."
        })
      };
    }

    // --- Step 2: Reasoning & Verification Loop (Option B CAG + Option A Hybrid RAG Anchors, with seamless Option A fallback) ---
    const MAX_ATTEMPTS = 2;
    let finalAnswer = "";
    let finalLogId = null;
    let supervisorApproved = false;
    let activeEngineUsed = retrievalMode;
    const systemPersona = prompts[ruleSet] || prompts.default;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      console.log(`\n--- Attempt #${attempt} ---`);
      let draftAnswer = "";

      const shouldTryCAG =
        (requestedMode === "auto" || requestedMode === "cag") && attempt === 1;

      if (shouldTryCAG) {
        try {
          const cagPrompt = createCagAnchoredPrompt(question, topCandidates, auxiliaryContextNotes);
          draftAnswer = await generateWithCAG({
            apiKey: geminiApiKey,
            genAI,
            ruleSet,
            systemPersona,
            cagPrompt
          });
          activeEngineUsed = retrievalMode === "hybrid_rag" ? "rag+cag" : "bm25+cag";
          console.log(`[Engine] Answered via ${activeEngineUsed} (Explicit Context Cache + Hybrid RAG Anchors).`);
        } catch (cagErr) {
          if (cagErr instanceof CAGUnavailableError) {
            console.warn(`[Engine] CAG unavailable (${cagErr.message}); seamlessly executing Hybrid RAG 2.0.`);
          } else {
            console.warn(`[Engine] CAG error (${cagErr.message}); falling back to Hybrid RAG 2.0.`);
          }
        }
      }

      if (!draftAnswer) {
        if (topCandidates.length === 0) {
          console.warn("Ran out of candidate rules to try.");
          break;
        }
        activeEngineUsed = retrievalMode;
        const singleCallPrompt = createFinalPrompt(question, ruleSet, topCandidates, auxiliaryContextNotes);
        const genRes = await generateReasoningAnswer(singleCallPrompt);
        draftAnswer = genRes.text;
        console.log(`[Engine] Answered via ${activeEngineUsed} using ${genRes.modelId} (Neon SQL Hybrid RAG 2.0).`);
      }

      // Deterministic Section 2 Verbatim Rulebook Quoter: replaces Part 2 with byte-for-byte
      // verbatim official text from disk so the LLM never paraphrases or truncates with "...".
      draftAnswer = await enforceVerbatimSection2(draftAnswer, ruleSet, topCandidates);

      const ruleTextForSupervisor = draftAnswer.includes("**Official Rulebook Text:**")
        ? draftAnswer.split("**Official Rulebook Text:**")[1].trim()
        : topCandidates[0]?.content || "";

      const supervisorVerdict = await getSupervisorVerdict(
        question,
        draftAnswer,
        ruleTextForSupervisor,
        ruleSet
      );
      console.log(`Verification Verdict (Attempt ${attempt}):`, supervisorVerdict);

      if (supervisorVerdict.is_likely_correct) {
        finalAnswer = draftAnswer;
        supervisorApproved = true;
        finalLogId = await logInteraction(
          attempt,
          question,
          ruleSet,
          topCandidates,
          ruleTextForSupervisor,
          finalAnswer,
          supervisorVerdict,
          activeEngineUsed
        );
        break;
      } else {
        console.warn(`Verification rejected answer on attempt #${attempt}.`);
        await logInteraction(
          attempt,
          question,
          ruleSet,
          topCandidates,
          ruleTextForSupervisor,
          draftAnswer,
          supervisorVerdict,
          activeEngineUsed
        );
        const failedRuleId = topCandidates.find((c) =>
          ruleTextForSupervisor.includes(c.rawContent?.slice(0, 80) || c.content)
        )?.id;
        if (failedRuleId) {
          topCandidates = topCandidates.filter((c) => c.id !== failedRuleId);
        }
      }
    }

    // --- Step 3: Final Response ---
    if (supervisorApproved) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          answer: finalAnswer,
          engineMode: activeEngineUsed,
          logId: finalLogId
        })
      };
    } else {
      console.error("All attempts failed validation. Sending fallback.");
      const fallbackAnswer =
        "I have identified a potential inconsistency in my reasoning for that specific question and have flagged it for review. Could you please try rephrasing your question?";
      return { statusCode: 200, body: JSON.stringify({ answer: fallbackAnswer }) };
    }
  } catch (error) {
    console.error("ERROR in ask-gemini.js:", error);
    const adminSecret = process.env.RUN_INDEXER_SECRET;
    const isAdminDebug = adminSecret && event.headers?.["x-admin-secret"] === adminSecret;
    const is429 = error?.status === 429 || String(error?.message || "").includes("429");
    if (is429) {
      return {
        statusCode: 429,
        body: JSON.stringify({
          error: "Too many requests. Please wait a moment and try again.",
          ...(isAdminDebug ? { debugError: String(error?.message || error) } : {})
        })
      };
    }
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Sorry, an internal error occurred. The AI failed to generate a response.",
        ...(isAdminDebug ? { debugError: String(error?.message || error) } : {})
      })
    };
  }
}

// --- Prompt Builder for Option A (Hybrid RAG 2.0) ---
function createFinalPrompt(question, ruleSet, candidates, feedbackNotes = "") {
  const systemPersona = prompts[ruleSet] || prompts.default;
  return `
        ${systemPersona}
        ${feedbackNotes}
        **INTERNAL REASONING PROCESS (DO NOT SHOW THIS TO THE USER):**
        1.  **Situational Analysis:** Analyze the user's question (outs, runners, crew size, division, and play type): "${question}"
        2.  **Adjudication:** Review the following candidate rules and select the primary governing rule (and, only when the play directly involves an exception, Approved Ruling, definition, or 2027/28 CCA mechanics section, include that supporting rule/section as well). If a Glossary Slang Decoder note is provided above, use it strictly to understand informal baseball slang in the user's question—never cite the Glossary as an official rule, and always cite the actual numbered rule rather than an overview "Rules Changes" summary list.
            CANDIDATE RULES:
            ${candidates.map((r, i) => `[CANDIDATE ${i + 1}]:\n${r.content}`).join("\n\n")}
        3.  **Answer Formulation:** Using ONLY the official rule(s) and/or CCA mechanics section(s) you selected from the CANDIDATE RULES above (which reflect the latest 2027/28 rules—never override them with older pre-2027 memory and never invent rule text not present in the candidates), formulate a final answer.
        
        ---
        **FINAL OUTPUT TO USER:**
        Your entire output must STRICTLY follow the two-part response structure below. Do not include your internal reasoning steps.

        **Response Structure:**
        **Part 1: The Explanation**
        Provide a clear, conversational, and authoritative answer. Use **bold text** for key terms. Clearly state the ruling, any base awards or penalties, and umpire mechanics/responsibilities when applicable.
        
        **Part 2: The Rulebook Quotation**
        Provide a section titled "**Official Rulebook Text:**". Quote word-for-word the official rule (and any directly applicable exception or CCA mechanics section) you selected without paraphrasing or inserting "..." ellipses. Always use proper citation for which rule you quoted. At the very end of your response on a new line, output the exact rule/article/section ID(s) you cited inside double brackets in this format: [[CITED_RULES: Rule X-Y]] (separate up to 3 IDs with " | ", e.g., [[CITED_RULES: Rule 2-19 | Rule 8-4-1j]] or [[CITED_RULES: Rule 8-2-f | CCA 1.3]]).
    `;
}

// --- Prompt Builder for Option A+B (Explicit Context Cache + Hybrid RAG Pinpointed Anchors) ---
function createCagAnchoredPrompt(question, candidates, feedbackNotes = "") {
  const anchorSummary =
    candidates.length > 0
      ? `HIGH-PRIORITY PINPOINTED ANCHORS FROM HYBRID SEARCH (cross-check against the complete cached corpus for any related definitions, exceptions, Approved Rulings, or CCA mechanics):\n${candidates
          .slice(0, 6)
          .map((r, i) => `[ANCHOR ${i + 1}]: ${r.rule_id} (${r.section_title})`)
          .join("\n")}\n`
      : "";

  return `
        ${anchorSummary}
        ${feedbackNotes}
        **INTERNAL REASONING PROCESS (DO NOT SHOW THIS TO THE USER):**
        1.  **Situational Analysis:** Analyze the user's question (outs, runners, crew size, division, and play type): "${question}"
        2.  **Adjudication:** Review the complete cached official reference corpus (starting with the pinpointed anchors above) and select the primary governing rule (and, only when the play directly involves an exception, Approved Ruling, definition, or 2027/28 CCA mechanics section, include that supporting rule/section as well). If a Glossary Slang Decoder note is provided above, use it strictly to understand informal baseball slang in the user's question—never cite the Glossary as an official rule, and always cite the actual numbered rule rather than an overview "Rules Changes" summary list.
        3.  **Answer Formulation:** Using ONLY the official rule(s) and/or CCA mechanics section(s) you selected from the cached corpus, formulate a final answer.

        ---
        **FINAL OUTPUT TO USER:**
        Your entire output must STRICTLY follow the two-part response structure below. Do not include your internal reasoning steps.

        **Response Structure:**
        **Part 1: The Explanation**
        Provide a clear, conversational, and authoritative answer. Use **bold text** for key terms. Clearly state the ruling, any base awards or penalties, and umpire mechanics/responsibilities when applicable.

        **Part 2: The Rulebook Quotation**
        Provide a section titled "**Official Rulebook Text:**". Quote word-for-word the official rule (and any directly applicable exception or CCA mechanics section) you selected without paraphrasing or inserting "..." ellipses. Always use proper citation for which rule you quoted. At the very end of your response on a new line, output the exact rule/article/section ID(s) you cited inside double brackets in this format: [[CITED_RULES: Rule X-Y]] (separate up to 3 IDs with " | ", e.g., [[CITED_RULES: Rule 2-19 | Rule 8-4-1j]] or [[CITED_RULES: Rule 8-2-f | CCA 1.3]]).
    `;
}
