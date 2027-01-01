import { GoogleGenerativeAI } from "@google/generative-ai";
import { Pool } from "pg";
import {
  FILES_TO_INDEX,
  loadSingleParsedFile,
  normalizeRuleKey
} from "./lib/rulebook-parser.js";

const geminiApiKey = process.env.Gemini_api_key || process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(geminiApiKey);
const embeddingModel = genAI.getGenerativeModel({ model: "gemini-embedding-001" });
const pool = new Pool({ connectionString: process.env.NETLIFY_DATABASE_URL });

const normContent = (s) => String(s || "").replace(/\r\n/g, "\n").trim();

export async function handler(event) {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Method Not Allowed" };

  const adminSecret =
    process.env.RUN_INDEXER_SECRET ||
    process.env.ADMIN_SECRET_KEY ||
    process.env.INDEXER_SECRET_KEY;
  if (adminSecret && event.headers["x-secret-key"] !== adminSecret) {
    return { statusCode: 401, body: "Unauthorized" };
  }

  const fileKey = event.headers["x-file-key"];
  if (!FILES_TO_INDEX[fileKey]) return { statusCode: 400, body: "Invalid selection" };

  const offset = Math.max(0, parseInt(event.headers["x-offset"] || "0", 10) || 0);
  const limit = Math.min(50, Math.max(1, parseInt(event.headers["x-limit"] || "40", 10) || 40));
  const forceReembed = event.headers["x-force-reembed"] === "true";

  try {
    // 1. Parse rulebook with hierarchical section titles, rule_id, sub_ids, and crew_size
    const parsedChunks = await loadSingleParsedFile(fileKey);
    const total = parsedChunks.length;
    const batch = parsedChunks.slice(offset, offset + limit);

    if (batch.length === 0) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ruleset: fileKey,
          offset,
          indexed: 0,
          nextOffset: total,
          total,
          done: true,
          message: `Completed indexing ${total} rules for ${fileKey}.`
        })
      };
    }

    const client = await pool.connect();
    try {
      // 2. Smart Embedding Reuse: reuse existing vector(768) embeddings for unchanged chunk text
      const existingVectorMap = new Map();
      if (!forceReembed) {
        const batchContents = batch.map((b) => b.content);
        const existingRes = await client.query(
          `SELECT content, embedding::text AS emb
           FROM rulebooks
           WHERE ruleset = $1
             AND embedding IS NOT NULL
             AND content = ANY($2::text[])`,
          [fileKey, batchContents]
        );
        for (const r of existingRes.rows) {
          existingVectorMap.set(normContent(r.content), r.emb);
        }
      }

      const chunksNeedingEmbed = batch.filter(
        (b) => !existingVectorMap.has(normContent(b.content))
      );

      if (chunksNeedingEmbed.length > 0) {
        console.log(
          `[${fileKey}] Embedding ${chunksNeedingEmbed.length}/${batch.length} new/changed chunks (reusing ${batch.length - chunksNeedingEmbed.length} cached vectors)...`
        );
        try {
          const embeddingResult = await embeddingModel.batchEmbedContents({
            requests: chunksNeedingEmbed.map((c) => ({
              content: { parts: [{ text: c.formattedChunk }] },
              taskType: "RETRIEVAL_DOCUMENT",
              outputDimensionality: 768
            }))
          });
          embeddingResult.embeddings.forEach((e, idx) => {
            existingVectorMap.set(
              normContent(chunksNeedingEmbed[idx].content),
              JSON.stringify(e.values)
            );
          });
        } catch (err) {
          const isRateLimit = err?.status === 429 || String(err?.message || "").includes("429");
          if (isRateLimit) {
            return {
              statusCode: 429,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                error: "Rate limit (429) hit. Please retry this batch after a short pause.",
                offset
              })
            };
          }
          throw err;
        }
      } else {
        console.log(`[${fileKey}] Reused all ${batch.length} existing vectors (0 embedding API calls).`);
      }

      // 3. Upsert this chunk_index slice into Neon Postgres with pgvector + tsvector BM25
      const nextOffset = offset + batch.length;
      const done = nextOffset >= total;

      await client.query("BEGIN");

      await client.query(
        `DELETE FROM rulebooks
         WHERE ruleset = $1
           AND chunk_index >= $2
           AND chunk_index < $3`,
        [fileKey, offset, nextOffset]
      );

      if (done) {
        await client.query(
          `DELETE FROM rulebooks
           WHERE ruleset = $1
             AND (chunk_index IS NULL OR chunk_index >= $2)`,
          [fileKey, total]
        );
      }

      for (const chunk of batch) {
        const vecText = existingVectorMap.get(normContent(chunk.content)) || null;
        const lookupKeys = Array.from(
          new Set([
            chunk.rule_id.toLowerCase(),
            normalizeRuleKey(chunk.rule_id),
            ...(chunk.sub_ids || []).flatMap((s) => [s.toLowerCase(), normalizeRuleKey(s)])
          ])
        ).filter(Boolean);

        await client.query(
          `INSERT INTO rulebooks (
             content, ruleset, embedding, rule_id, sub_ids, section_title, doc_type, crew_size, chunk_index, search_tsv
           )
           VALUES (
             $1, $2, $3::vector, $4, $5, $6, $7, $8, $9,
             setweight(to_tsvector('simple', coalesce($4, '') || ' ' || array_to_string($5::text[], ' ')), 'A') ||
             setweight(to_tsvector('english', coalesce($6, '')), 'A') ||
             setweight(to_tsvector('english', coalesce($1, '')), 'B')
           )`,
          [
            chunk.content,
            fileKey,
            vecText,
            chunk.rule_id,
            lookupKeys,
            chunk.section_title,
            chunk.doc_type,
            chunk.crew_size,
            chunk.index
          ]
        );
      }

      await client.query("COMMIT");

      const reusedCount = batch.length - chunksNeedingEmbed.length;
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ruleset: fileKey,
          offset,
          indexed: batch.length,
          embeddedNew: chunksNeedingEmbed.length,
          reusedVectors: reusedCount,
          nextOffset,
          total,
          done,
          message: done
            ? `Success! Indexed all ${total} rules for ${fileKey} (${chunksNeedingEmbed.length} newly embedded, ${reusedCount} reused in final batch).`
            : `Indexed ${nextOffset} / ${total} rules for ${fileKey} (${chunksNeedingEmbed.length} newly embedded, ${reusedCount} reused)...`
        })
      };
    } catch (dbErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error:", error);
    return { statusCode: 500, body: error.message };
  }
}
