import { GoogleGenerativeAI } from "@google/generative-ai";
import { Pool } from "pg";
import fs from "fs/promises";
import path from "path";

const geminiApiKey = process.env.Gemini_api_key || process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(geminiApiKey);
const embeddingModel = genAI.getGenerativeModel({ model: "gemini-embedding-001" });
const pool = new Pool({ connectionString: process.env.NETLIFY_DATABASE_URL });

const filesToIndex = {
  "NCAA": './rulebooks/2027-NCAA.txt',
  "CCA": './rulebooks/2027-CCA.txt',
  "MLB": './rulebooks/2025-OBR.txt',
  "Glossary": './rulebooks/glossary.txt'
};

export async function handler(event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  const adminSecret = process.env.RUN_INDEXER_SECRET || process.env.ADMIN_SECRET_KEY || process.env.INDEXER_SECRET_KEY;
  if (adminSecret && event.headers['x-secret-key'] !== adminSecret) {
    return { statusCode: 401, body: 'Unauthorized' };
  }

  const fileKey = event.headers['x-file-key'];
  if (!filesToIndex[fileKey]) return { statusCode: 400, body: `Invalid selection` };

  const offset = Math.max(0, parseInt(event.headers['x-offset'] || '0', 10) || 0);
  const limit = Math.min(50, Math.max(1, parseInt(event.headers['x-limit'] || '40', 10) || 40));

  try {
    // 1. Read and Chunk
    const filePath = filesToIndex[fileKey];
    const absolutePath = path.resolve(process.cwd(), filePath);
    const text = await fs.readFile(absolutePath, 'utf-8');
    const chunks = text.split('---').map(c => c.trim()).filter(c => c.length > 10);

    const total = chunks.length;
    const batch = chunks.slice(offset, offset + limit);

    if (batch.length === 0) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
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

    console.log(`Processing ${fileKey} batch: offset=${offset}, count=${batch.length}, total=${total}`);

    // 2. Get Embeddings for this single batch (stays well under Netlify's 10s timeout)
    let embeddingResult;
    try {
      embeddingResult = await embeddingModel.batchEmbedContents({
        requests: batch.map(t => ({
          content: { parts: [{ text: t }] },
          taskType: "RETRIEVAL_DOCUMENT",
          outputDimensionality: 768
        }))
      });
    } catch (err) {
      const isRateLimit = err?.status === 429 || String(err?.message || '').includes('429');
      if (isRateLimit) {
        return {
          statusCode: 429,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: 'Rate limit (429) hit. Please retry this batch after a short pause.', offset })
        };
      }
      throw err;
    }

    const embeddings = embeddingResult.embeddings.map(e => e.values);

    // 3. Save batch to Neon Postgres
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (offset === 0) {
        await client.query('DELETE FROM rulebooks WHERE ruleset = $1', [fileKey]);
      }

      const values = [];
      const placeholders = [];

      batch.forEach((chunk, index) => {
        const paramOffset = index * 3;
        placeholders.push(`($${paramOffset + 1}, $${paramOffset + 2}, $${paramOffset + 3})`);
        values.push(chunk, fileKey, JSON.stringify(embeddings[index]));
      });

      const queryText = `
        INSERT INTO rulebooks (content, ruleset, embedding)
        VALUES ${placeholders.join(', ')}
      `;

      await client.query(queryText, values);
      await client.query('COMMIT');

      const nextOffset = offset + batch.length;
      const done = nextOffset >= total;

      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ruleset: fileKey,
          offset,
          indexed: batch.length,
          nextOffset,
          total,
          done,
          message: done
            ? `Success! Indexed all ${total} rules for ${fileKey}.`
            : `Indexed ${nextOffset} / ${total} rules for ${fileKey}...`
        })
      };
    } catch (dbErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error:", error);
    return { statusCode: 500, body: error.message };
  }
}
