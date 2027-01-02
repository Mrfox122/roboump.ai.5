import {
  extractReferencedRuleIds,
  loadActiveCorpus,
  normalizeRuleKey
} from "./rulebook-parser.js";
import { accelerateQueryWithGlossary } from "./glossary-accelerator.js";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for",
  "from", "had", "has", "have", "he", "her", "his", "how", "if", "in", "into",
  "is", "it", "its", "may", "no", "not", "of", "on", "or", "our", "should",
  "so", "than", "that", "the", "their", "them", "then", "there", "these",
  "they", "this", "to", "was", "we", "were", "what", "when", "where", "which",
  "while", "who", "with", "would", "you", "your", "rule", "rules", "ncaa",
  "nfhs", "mlb", "obr", "baseball", "umpire", "umpires", "game", "play"
]);

const BASEBALL_ABBREV_EXPANSIONS = [
  [/\b3-?1\s+move\b/gi, "31 move third first feint pickoff balk"],
  [/\bpu\b/gi, "plate umpire home"],
  [/\bu1\b/gi, "first base umpire"],
  [/\bu2\b/gi, "second base umpire"],
  [/\bu3\b/gi, "third base umpire"],
  [/\br1\b/gi, "runner first base"],
  [/\br2\b/gi, "runner second base"],
  [/\br3\b/gi, "runner third base"],
  [/\bb-?r\b/gi, "batter runner"],
  [/\bdh\b/gi, "designated hitter"],
  [/\bhbp\b/gi, "hit by pitch"],
  [/\biff\b/gi, "infield fly"]
];

function detectCrewSize(question) {
  const q = question.toLowerCase();
  if (/\b(2|two)[\s-]*umpire|\bcrew of (2|two)\b/.test(q)) return "2";
  if (/\b(3|three)[\s-]*umpire|\bcrew of (3|three)\b/.test(q)) return "3";
  if (/\b(4|four)[\s-]*umpire|\bcrew of (4|four)\b/.test(q)) return "4";
  if (/\b(6|six)[\s-]*umpire|\bcrew of (6|six)\b/.test(q)) return "6";
  return null;
}

function isMechanicsFocusedQuery(question) {
  return /\b(cca|mechanic|mechanics|rotat(?:e|ion|ing)|position(?:ed|ing)?|coverage|goes\s+out|go\s+out|going\s+out|trouble\s+ball|who\s+has|who\s+covers|umpire\s+system|crew|pu|u1|u2|u3|signal)\b/i.test(
    question
  );
}

/**
 * Builds a broad OR-joined Postgres tsquery string with baseball abbreviation
 * expansion so BM25 retrieves accurate rules even when phrasing differs.
 */
export function buildBroadOrTsQuery(question) {
  let expanded = question;
  for (const [regex, replacement] of BASEBALL_ABBREV_EXPANSIONS) {
    if (regex.test(question)) {
      expanded += ` ${replacement}`;
    }
  }

  const rawTokens = expanded
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t) && !/^\d+$/.test(t));

  const unique = [...new Set(rawTokens)].slice(0, 18);
  if (unique.length === 0) return null;
  return unique.join(" | ");
}

/**
 * Option A: Hybrid RAG 2.0 on Neon Postgres
 * Runs pgvector HNSW cosine similarity + Postgres tsvector BM25 + exact rule_id
 * matching in ONE single SQL query with Reciprocal Rank Fusion (RRF), plus
 * automatic Zero-Embedding-Quota BM25 fallback and cross-reference expansion.
 */
export async function retrieveHybridCandidates({
  pool,
  embeddingModel,
  question,
  ruleSet,
  topK = 10
}) {
  // Stage-0 Glossary Slang Accelerator: translates baseball slang into official rulebook
  // search terminology while keeping informal Glossary chunks out of CANDIDATE RULES!
  const { expandedQuestion, matchedSlang, slangHints } =
    accelerateQueryWithGlossary(question);
  const targetRulesets = [ruleSet, "CCA"];
  const refIds = extractReferencedRuleIds(question);
  const crewSizeHint = detectCrewSize(question);
  const primaryBoost = isMechanicsFocusedQuery(question) ? 0.004 : 0.012;
  const broadOrQuery = buildBroadOrTsQuery(expandedQuestion);

  // 1. Check whether the selected primary ruleset has vector embeddings populated;
  //    if not (e.g. newly added ruleset awaiting daily Free-Tier vector backfill),
  //    use equal-footing Neon SQL BM25 + Exact-ID RRF so secondary rulesets with vectors don't outscore it.
  let vectorLiteral = null;
  let usedVectorSearch = false;

  const vecCheck = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM rulebooks WHERE ruleset = $1 AND embedding IS NOT NULL) AS has_vectors`,
    [ruleSet]
  );
  const primaryHasVectors = Boolean(vecCheck.rows[0]?.has_vectors);

  if (embeddingModel && primaryHasVectors) {
    try {
      const queryTextForEmbedding =
        matchedSlang.length > 0 ? expandedQuestion : question;
      const embRes = await embeddingModel.embedContent({
        content: { parts: [{ text: queryTextForEmbedding }] },
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: 768
      });
      const vals = embRes?.embedding?.values;
      if (Array.isArray(vals) && vals.length === 768) {
        vectorLiteral = `[${vals.join(",")}]`;
        usedVectorSearch = true;
      }
    } catch (embErr) {
      console.warn(
        `[HybridRAG] Query embedding unavailable (${embErr?.status || embErr?.message}); falling back to Neon Postgres tsvector BM25 search.`
      );
    }
  }

  // 2. Execute single-query Reciprocal Rank Fusion (RRF) directly in Neon Postgres
  let rows = [];
  if (usedVectorSearch && vectorLiteral) {
    const sql = `
      WITH vector_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (ORDER BY embedding <=> $2::vector) AS vec_rank,
               1 - (embedding <=> $2::vector) AS vec_sim
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND embedding IS NOT NULL
        ORDER BY embedding <=> $2::vector
        LIMIT 30
      ),
      exact_id_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (ORDER BY id ASC) AS exact_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND cardinality($3::text[]) > 0
          AND sub_ids && $3::text[]
        LIMIT 15
      ),
      fts_strict_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (
                 ORDER BY ts_rank_cd(search_tsv, websearch_to_tsquery('english', $4), 32) DESC
               ) AS strict_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND search_tsv @@ websearch_to_tsquery('english', $4)
        LIMIT 25
      ),
      fts_broad_raw AS (
        SELECT id,
               ruleset,
               ts_rank(search_tsv, to_tsquery('english', $5), 33) AS b_score,
               ROW_NUMBER() OVER (
                 PARTITION BY ruleset
                 ORDER BY ts_rank(search_tsv, to_tsquery('english', $5), 33) DESC
               ) AS rs_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND $5::text IS NOT NULL
          AND search_tsv @@ to_tsquery('english', $5)
      ),
      fts_broad_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (ORDER BY b_score DESC) AS broad_rank
        FROM fts_broad_raw
        WHERE (ruleset = $8::text AND rs_rank <= 25)
           OR (ruleset <> $8::text AND rs_rank <= 12)
      ),
      combined_ids AS (
        SELECT id FROM vector_hits
        UNION
        SELECT id FROM exact_id_hits
        UNION
        SELECT id FROM fts_strict_hits
        UNION
        SELECT id FROM fts_broad_hits
      ),
      scored AS (
        SELECT c.id,
               COALESCE(2.5 / (10.0 + e.exact_rank), 0) +
               COALESCE(1.25 / (60.0 + v.vec_rank), 0) +
               COALESCE(1.15 / (45.0 + s.strict_rank), 0) +
               COALESCE(0.85 / (60.0 + b.broad_rank), 0) AS rrf_score,
               v.vec_sim,
               e.exact_rank,
               s.strict_rank,
               b.broad_rank
        FROM combined_ids c
        LEFT JOIN vector_hits v ON v.id = c.id
        LEFT JOIN exact_id_hits e ON e.id = c.id
        LEFT JOIN fts_strict_hits s ON s.id = c.id
        LEFT JOIN fts_broad_hits b ON b.id = c.id
      )
      SELECT r.id,
             r.ruleset,
             r.rule_id,
             r.section_title,
             r.doc_type,
             r.crew_size,
             r.content,
             (sc.rrf_score
               + CASE WHEN r.ruleset = $8::text THEN $9::float8 ELSE 0 END
               + CASE WHEN $6::text IS NOT NULL AND r.crew_size IN ($6::text, 'all') THEN 0.014 ELSE 0 END
               - CASE WHEN r.section_title ILIKE '%Previous Points of Emphasis%' THEN 0.015 ELSE 0 END
             ) AS score
      FROM scored sc
      JOIN rulebooks r ON r.id = sc.id
      ORDER BY score DESC
      LIMIT $7;
    `;
    const res = await pool.query(sql, [
      targetRulesets,
      vectorLiteral,
      refIds,
      question,
      broadOrQuery,
      crewSizeHint,
      topK,
      ruleSet,
      primaryBoost
    ]);
    rows = res.rows;
  } else {
    // Pure Neon Postgres Lexical + Exact Rule ID BM25 Search ($0, 0 embedding API calls)
    const sql = `
      WITH exact_id_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (ORDER BY id ASC) AS exact_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND cardinality($2::text[]) > 0
          AND sub_ids && $2::text[]
        LIMIT 15
      ),
      fts_strict_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (
                 ORDER BY ts_rank_cd(search_tsv, websearch_to_tsquery('english', $3), 32) DESC
               ) AS strict_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND search_tsv @@ websearch_to_tsquery('english', $3)
        LIMIT 25
      ),
      fts_broad_raw AS (
        SELECT id,
               ruleset,
               ts_rank(search_tsv, to_tsquery('english', $4), 33) AS b_score,
               ROW_NUMBER() OVER (
                 PARTITION BY ruleset
                 ORDER BY ts_rank(search_tsv, to_tsquery('english', $4), 33) DESC
               ) AS rs_rank
        FROM rulebooks
        WHERE ruleset = ANY($1)
          AND $4::text IS NOT NULL
          AND search_tsv @@ to_tsquery('english', $4)
      ),
      fts_broad_hits AS (
        SELECT id,
               ROW_NUMBER() OVER (ORDER BY b_score DESC) AS broad_rank
        FROM fts_broad_raw
        WHERE (ruleset = $7::text AND rs_rank <= 25)
           OR (ruleset <> $7::text AND rs_rank <= 12)
      ),
      combined_ids AS (
        SELECT id FROM exact_id_hits
        UNION
        SELECT id FROM fts_strict_hits
        UNION
        SELECT id FROM fts_broad_hits
      ),
      scored AS (
        SELECT c.id,
               COALESCE(2.5 / (10.0 + e.exact_rank), 0) +
               COALESCE(1.3 / (40.0 + s.strict_rank), 0) +
               COALESCE(1.0 / (50.0 + b.broad_rank), 0) AS rrf_score
        FROM combined_ids c
        LEFT JOIN exact_id_hits e ON e.id = c.id
        LEFT JOIN fts_strict_hits s ON s.id = c.id
        LEFT JOIN fts_broad_hits b ON b.id = c.id
      )
      SELECT r.id,
             r.ruleset,
             r.rule_id,
             r.section_title,
             r.doc_type,
             r.crew_size,
             r.content,
             (sc.rrf_score
               + CASE WHEN r.ruleset = $7::text THEN $8::float8 ELSE 0 END
               + CASE WHEN $5::text IS NOT NULL AND r.crew_size IN ($5::text, 'all') THEN 0.014 ELSE 0 END
               - CASE WHEN r.section_title ILIKE '%Previous Points of Emphasis%' THEN 0.015 ELSE 0 END
             ) AS score
      FROM scored sc
      JOIN rulebooks r ON r.id = sc.id
      ORDER BY score DESC
      LIMIT $6;
    `;
    const res = await pool.query(sql, [
      targetRulesets,
      refIds,
      question,
      broadOrQuery,
      crewSizeHint,
      topK,
      ruleSet,
      primaryBoost
    ]);
    rows = res.rows;
  }

  const candidates = rows.map((row) => {
    const isOverviewSummary = /Rules Changes/i.test(row.rule_id || "");
    const summaryNotice = isOverviewSummary
      ? " | Note: OVERVIEW SUMMARY — Use to locate rule numbers, then cite and quote the actual numbered Rule/Article chunk"
      : "";
    const header = `[Source: ${row.ruleset}${row.rule_id ? ` | ID: ${row.rule_id}` : ""}${row.section_title ? ` | Section: ${row.section_title}` : ""}${row.crew_size ? ` | Crew: ${row.crew_size}` : ""}${summaryNotice}]`;
    return {
      id: row.id,
      ruleset: row.ruleset,
      rule_id: row.rule_id || "",
      section_title: row.section_title || "",
      doc_type: row.doc_type || "rule",
      rawContent: row.content,
      content: `${header}\n${row.content}`,
      score: Number(row.score || 0)
    };
  });

  // 3. Deterministic Cross-Reference Expansion (pulls up to 4 cross-referenced rules mentioned in top 3 hits)
  try {
    const corpus = await loadActiveCorpus(ruleSet);
    const existingKeys = new Set(
      candidates.flatMap((c) => [c.rule_id.toLowerCase(), normalizeRuleKey(c.rule_id)])
    );
    const crossRefIds = [];
    for (const topHit of candidates.slice(0, 3)) {
      for (const ref of extractReferencedRuleIds(topHit.rawContent)) {
        if (!existingKeys.has(ref) && corpus.byRuleId.has(ref)) {
          crossRefIds.push(ref);
          existingKeys.add(ref);
        }
      }
    }

    for (const ref of crossRefIds.slice(0, 4)) {
      const matches = corpus.byRuleId.get(ref) || [];
      const linkedChunk =
        matches.find((m) => m.ruleset === ruleSet && m.doc_type === "rule" && !/Rules Changes/i.test(m.rule_id)) ||
        matches[0];
      if (linkedChunk) {
        candidates.push({
          id: `xref-${linkedChunk.ruleset}-${linkedChunk.index}`,
          ruleset: linkedChunk.ruleset,
          rule_id: linkedChunk.rule_id,
          section_title: linkedChunk.section_title,
          doc_type: linkedChunk.doc_type,
          rawContent: linkedChunk.content,
          content: `${linkedChunk.enrichedHeader} (Cross-Referenced Rule)\n${linkedChunk.content}`,
          score: 0.005
        });
      }
    }
  } catch (xrefErr) {
    console.warn("[HybridRAG] Cross-reference expansion skipped:", xrefErr.message);
  }

  return {
    candidates,
    retrievalMode: usedVectorSearch ? "hybrid_rag" : "hybrid_rag_bm25",
    slangHints,
    matchedSlang
  };
}
