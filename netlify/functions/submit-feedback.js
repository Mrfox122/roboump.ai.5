import { Pool } from "pg";
import { upsertFeedbackLesson } from "./lib/feedback-memory.js";

const pool = new Pool({ connectionString: process.env.NETLIFY_DATABASE_URL });

export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  try {
    const { logId, question, feedback_type, comment } = JSON.parse(event.body);

    if ((!logId && !question) || !feedback_type) {
      return { statusCode: 400, body: "Missing required feedback fields." };
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      let result;
      if (logId && Number.isInteger(Number(logId))) {
        result = await client.query(
          `UPDATE query_logs
           SET feedback_type = $1,
               user_comment = $2
           WHERE id = $3
           RETURNING id, ruleset, user_question, feedback_type, user_comment, selected_rule_id, ai_answer`,
          [feedback_type, comment || null, Number(logId)]
        );
      }

      if (!result || result.rowCount === 0) {
        result = await client.query(
          `UPDATE query_logs
           SET feedback_type = $1,
               user_comment = $2
           WHERE id = (SELECT max(id) FROM query_logs WHERE user_question = $3)
           RETURNING id, ruleset, user_question, feedback_type, user_comment, selected_rule_id, ai_answer`,
          [feedback_type, comment || null, question]
        );
      }

      if (!result || result.rowCount === 0) {
        await client.query("ROLLBACK");
        return { statusCode: 404, body: "Log entry not found to update." };
      }

      // Immediately store distilled lesson in Neon so RoboUmp learns in real time even when local PC is offline
      await upsertFeedbackLesson(client, result.rows[0]);

      await client.query("COMMIT");
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Feedback saved.", logId: result.rows[0].id })
      };
    } catch (dbErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Feedback Error:", error);
    return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
  }
}
