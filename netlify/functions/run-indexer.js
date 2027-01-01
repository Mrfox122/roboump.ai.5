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

  try {
    // 1. Read and Chunk
    const filePath = filesToIndex[fileKey];
    const absolutePath = path.resolve(process.cwd(), filePath);
    const text = await fs.readFile(absolutePath, 'utf-8');
    const chunks = text.split('---').map(c => c.trim()).filter(c => c.length > 10);
    
    console.log(`Processing ${chunks.length} chunks for ${fileKey}...`);

    const client = await pool.connect();
    
    try {
        // 2. Prep Database (Create table if missing, Clear old rules)
        await client.query(`
            CREATE TABLE IF NOT EXISTS rulebooks (
                id SERIAL PRIMARY KEY,
                content TEXT NOT NULL,
                ruleset TEXT NOT NULL,
                embedding JSONB NOT NULL
            );
        `);

        await client.query('BEGIN');
        await client.query('DELETE FROM rulebooks WHERE ruleset = $1', [fileKey]);
        
        const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
        const embedBatchWithRetry = async (batch) => {
            for (let attempt = 1; attempt <= 5; attempt++) {
                try {
                    return await embeddingModel.batchEmbedContents({
                        requests: batch.map(t => ({
                            content: { parts: [{ text: t }] },
                            taskType: "RETRIEVAL_DOCUMENT",
                            outputDimensionality: 768
                        }))
                    });
                } catch (err) {
                    const isRateLimit = err?.status === 429 || String(err?.message || '').includes('429');
                    if (isRateLimit && attempt < 5) {
                        const waitMs = attempt * 15000;
                        console.warn(`Rate limit (429) hit on batch; waiting ${waitMs / 1000}s before retry #${attempt}...`);
                        await sleep(waitMs);
                        continue;
                    }
                    throw err;
                }
            }
        };

        // 3. Process in LARGER Batches (Speed Boost #1)
        // We can do 100 at a time with Google, which is much faster than 20
        const batchSize = 50; 
        
        for (let i = 0; i < chunks.length; i += batchSize) {
            const batch = chunks.slice(i, i + batchSize);
            
            // A. Get Embeddings (One call to Google, with free-tier 429 retry backoff)
            console.log(`Fetching embeddings for batch ${Math.floor(i / batchSize) + 1}...`);
            const embeddingResult = await embedBatchWithRetry(batch);
            const embeddings = embeddingResult.embeddings.map(e => e.values);

            // B. SQL Bulk Insert (Speed Boost #2)
            // Instead of looping await client.query(), we build ONE giant query.
            
            const values = [];
            const placeholders = [];
            
            batch.forEach((chunk, index) => {
                const offset = index * 3; // 3 parameters per row ($1, $2, $3)
                placeholders.push(`($${offset + 1}, $${offset + 2}, $${offset + 3})`);
                values.push(chunk, fileKey, JSON.stringify(embeddings[index]));
            });

            const queryText = `
                INSERT INTO rulebooks (content, ruleset, embedding) 
                VALUES ${placeholders.join(', ')}
            `;

            // ONE call to database per batch
            await client.query(queryText, values);
            console.log(`Saved batch ${Math.floor(i / batchSize) + 1} to DB.`);
        }

        await client.query('COMMIT');
        return { statusCode: 200, body: `Success! Indexed ${chunks.length} rules.` };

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