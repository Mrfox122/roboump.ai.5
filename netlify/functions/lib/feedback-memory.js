import { buildBroadOrTsQuery } from "./hybrid-rag-engine.js";

/**
 * Retrieves high-relevance past human-umpire feedback & corrections from Neon Postgres
 * in <5 ms so RoboUmp avoids repeating previously flagged mistakes—even if the
 * local NSSM Windows worker is currently offline.
 */
export async function retrieveFeedbackMemory({ pool, question, ruleSet, limit = 3 }) {
  const broadQuery = buildBroadOrTsQuery(question);
  if (!broadQuery) return { lessons: [], formattedNotes: "" };

  try {
    const sql = `
      WITH strict_matches AS (
        SELECT id,
               feedback_type,
               flagged_rule_id,
               umpire_comment,
               distilled_guidance,
               is_positive,
               ts_rank_cd(question_tsv, websearch_to_tsquery('english', $2), 32) * 2.0 AS rank_score
        FROM feedback_lessons
        WHERE ruleset = $1
          AND question_tsv @@ websearch_to_tsquery('english', $2)
      ),
      broad_matches AS (
        SELECT id,
               feedback_type,
               flagged_rule_id,
               umpire_comment,
               distilled_guidance,
               is_positive,
               ts_rank_cd(question_tsv, to_tsquery('english', $3), 32) AS rank_score
        FROM feedback_lessons
        WHERE ruleset = $1
          AND question_tsv @@ to_tsquery('english', $3)
      ),
      merged AS (
        SELECT DISTINCT ON (id)
               id, feedback_type, flagged_rule_id, umpire_comment, distilled_guidance, is_positive,
               (rank_score + CASE WHEN NOT is_positive THEN 0.05 ELSE 0 END) AS final_score
        FROM (
          SELECT * FROM strict_matches
          UNION ALL
          SELECT * FROM broad_matches
        ) u
        ORDER BY id, rank_score DESC
      )
      SELECT id, feedback_type, flagged_rule_id, umpire_comment, distilled_guidance, is_positive, final_score
      FROM merged
      WHERE final_score >= 0.12
      ORDER BY final_score DESC
      LIMIT $4;
    `;

    const { rows } = await pool.query(sql, [ruleSet, question, broadQuery, limit]);
    if (rows.length === 0) {
      return { lessons: [], formattedNotes: "" };
    }

    const bulletLines = rows.map((r) => `- ${r.distilled_guidance}`).join("\n        ");
    const formattedNotes = `
        **LEARNED SELF-CORRECTION NOTES FROM PAST UMPIRE FEEDBACK (Apply if directly relevant to this play; do NOT mention these internal notes to the user):**
        ${bulletLines}
    `;

    return { lessons: rows, formattedNotes };
  } catch (err) {
    console.warn("[FeedbackMemory] Non-fatal lookup skip:", err.message);
    return { lessons: [], formattedNotes: "" };
  }
}

/**
 * Upserts a distilled self-correction or verified-ruling lesson into Neon's
 * feedback_lessons table immediately upon user feedback submission.
 */
export async function upsertFeedbackLesson(client, logRow) {
  if (!logRow || !logRow.id || !logRow.user_question) return;
  const fbType = logRow.feedback_type || "NO_FEEDBACK";
  if (fbType === "NO_FEEDBACK") return;

  const isPos = fbType === "GOOD";
  let guidance = "";

  if (isPos) {
    const shortAns = String(logRow.ai_answer || "")
      .split(/Official Rulebook Text[:*#\s]*/i)[0]
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 320);
    if (!shortAns) return;
    guidance = `Verified GOOD ruling for similar play${logRow.selected_rule_id ? ` (cited ${logRow.selected_rule_id})` : ""}: ${shortAns}`;
  } else {
    const comment = String(logRow.user_comment || "").trim();
    if (!comment) {
      guidance = `Previously flagged [${fbType}] on similar question${logRow.selected_rule_id ? ` when citing ${logRow.selected_rule_id}` : ""}—double-check exact rule citation and exceptions before answering.`;
    } else {
      guidance = `Past umpire correction [${fbType}]${logRow.selected_rule_id ? ` (check ${logRow.selected_rule_id} carefully)` : ""}: "${comment}"`;
    }
  }

  await client.query(
    `INSERT INTO feedback_lessons (
       source_log_id, ruleset, feedback_type, user_question, flagged_rule_id, umpire_comment, distilled_guidance, is_positive, question_tsv
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_tsvector('english', coalesce($4, '')))
     ON CONFLICT (source_log_id) DO UPDATE
     SET feedback_type = EXCLUDED.feedback_type,
         umpire_comment = EXCLUDED.umpire_comment,
         distilled_guidance = EXCLUDED.distilled_guidance,
         is_positive = EXCLUDED.is_positive`,
    [
      logRow.id,
      logRow.ruleset || "NCAA",
      fbType,
      logRow.user_question,
      logRow.selected_rule_id || null,
      logRow.user_comment || null,
      guidance,
      isPos
    ]
  );
}
