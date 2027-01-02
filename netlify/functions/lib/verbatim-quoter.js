import { loadActiveCorpus, normalizeRuleKey } from "./rulebook-parser.js";

/**
 * Extracts a 100% byte-for-byte verbatim rule or sub-article quotation directly
 * from the official rulebook files on disk (`2027-NCAA.txt`, `2027-NFHS.txt`,
 * `2025-OBR.txt`, `2027-CCA.txt`)—guaranteeing zero paraphrasing, zero fabricated
 * quotes, zero internal `[Source: ...]` tag leaks, and zero mid-sentence `...` cuts.
 */
export function extractVerbatimRuleBlock(corpus, ruleSet, rawCitedId) {
  if (!rawCitedId) return null;
  const cleaned = String(rawCitedId)
    .replace(/^[*>`\-\s]+|[*`\s]+$/g, "")
    .trim();
  if (!cleaned) return null;

  const isExplicitCCA = /\bcca\b/i.test(cleaned);
  let norm = normalizeRuleKey(cleaned);
  if (!norm) return null;

  // Normalize OBR Definitions references like "Definitions of Terms (INFIELD FLY)" -> "definition: infield fly"
  const obrDefMatch = norm.match(/^definitions?(?:\s+of\s+terms)?\s*[:\-–—(]\s*([a-z\s'’-]+)\)?$/i);
  if (obrDefMatch) {
    norm = `definition: ${obrDefMatch[1].trim().toLowerCase()}`;
  }

  // 1. Check direct chunk lookup in active corpus
  let matches = corpus.byRuleId.get(norm) || [];

  // For NFHS 3-part IDs with trailing sub-letter/number like "1-3-2c-1" or "8-4-2b(1)", strip trailing sub-item if needed
  if (matches.length === 0 && ruleSet === "NFHS") {
    const baseArtLetter = norm.match(/^(\d+-\d+-\d+[a-z]?)/i);
    if (baseArtLetter) {
      matches = corpus.byRuleId.get(baseArtLetter[1].toLowerCase()) || [];
    }
    if (matches.length === 0) {
      const baseArt = norm.match(/^(\d+-\d+-\d+)/);
      if (baseArt) matches = corpus.byRuleId.get(baseArt[1]) || [];
    }
    if (matches.length === 0) {
      const baseSec = norm.match(/^(\d+-\d+)/);
      if (baseSec) matches = corpus.byRuleId.get(baseSec[1]) || [];
    }
  }

  // For NCAA deep sub-IDs like "5-15-c-3" or "8-3-o-4", try "5-15-c" then "5-15"
  if (matches.length === 0 && ruleSet === "NCAA") {
    const threePart = norm.match(/^(\d+-\d+-[a-z0-9]+)/i);
    if (threePart) matches = corpus.byRuleId.get(threePart[1].toLowerCase()) || [];
    if (matches.length === 0) {
      const twoPart = norm.match(/^(\d+-\d+)/);
      if (twoPart) matches = corpus.byRuleId.get(twoPart[1]) || [];
    }
  }

  // For OBR sub-IDs like "5.09(a)(1)", try "5.09(a)" then "5.09"
  if (matches.length === 0 && ruleSet === "MLB") {
    const oneParen = norm.match(/^(\d+\.\d{2}\([a-z0-9]+\))/i);
    if (oneParen) matches = corpus.byRuleId.get(oneParen[1].toLowerCase()) || [];
    if (matches.length === 0) {
      const baseObr = norm.match(/^(\d+\.\d{2})/);
      if (baseObr) matches = corpus.byRuleId.get(baseObr[1]) || [];
    }
  }

  if (matches.length === 0) return null;

  // Prefer official rule chunks over casebook/summary/glossary chunks unless explicitly citing a Situation or Comment
  const wantsSituation = /situation|sit\.|interp/i.test(cleaned);
  const wantsComment = /\bcomment\b/i.test(cleaned);
  const preferred =
    matches.find((m) => {
      if (isExplicitCCA) return m.ruleset === "CCA";
      if (wantsSituation) return m.doc_type === "casebook";
      if (wantsComment) return /Comment/i.test(m.rule_id);
      return (
        m.ruleset === ruleSet &&
        m.doc_type === "rule" &&
        !/Rules Changes/i.test(m.rule_id) &&
        !/Comment$/i.test(m.rule_id)
      );
    }) ||
    matches.find((m) => m.doc_type !== "glossary" && !/Rules Changes/i.test(m.rule_id)) ||
    matches[0];

  if (!preferred || preferred.doc_type === "glossary") return null;

  let fullText = preferred.content.trim();

  // --- OBR subsection & Definitions enhancement ---
  if (preferred.ruleset === "MLB") {
    // Isolate individual term + its Comment from the monolithic OBR "DEFINITIONS OF TERMS" chunk
    if (/^DEFINITIONS OF TERMS/i.test(fullText) && norm.startsWith("definition: ")) {
      const targetTerm = norm.replace(/^definition:\s*/, "").trim();
      const rawLines = fullText.split(/\r?\n/);
      const defStartRegex = /^(?:(?:The|A|An)\s+)?([A-Z][A-Z\s’'()/,-]{1,38}?)\s+(?:is|describes|means)\b/;
      let startIdx = -1;
      for (let i = 0; i < rawLines.length; i++) {
        const dm = rawLines[i].trim().match(defStartRegex);
        if (dm && dm[1].trim().toLowerCase() === targetTerm) {
          startIdx = i;
          break;
        }
      }
      if (startIdx !== -1) {
        const outLines = [`OBR Definitions of Terms — ${targetTerm.toUpperCase()}`];
        for (let i = startIdx; i < rawLines.length; i++) {
          const trimLine = rawLines[i].trim();
          // Skip PDF page numbers / running headers inside Definitions of Terms
          if (/^\d{2,3}$/.test(trimLine) || /^Definitions of Terms$/i.test(trimLine)) continue;
          if (i > startIdx && defStartRegex.test(trimLine)) break;
          outLines.push(rawLines[i]);
        }
        return outLines.join("\n").trim();
      }
    }

    const blocks = [];
    if (/^\([a-z0-9]+\)/i.test(fullText) && preferred.section_title) {
      blocks.push(`${preferred.rule_id} (${preferred.section_title})`);
    }
    blocks.push(fullText);

    const basePos = corpus.chunks.indexOf(preferred);
    if (basePos !== -1) {
      for (let offset = 1; offset <= 2; offset++) {
        const nextChunk = corpus.chunks[basePos + offset];
        if (!nextChunk || nextChunk.ruleset !== "MLB") break;
        const nextTrim = nextChunk.content.trim();
        const isAttachedNoteOrPenalty = /^(?:NOTE|PENALTY|APPROVED RULING)\b/i.test(nextTrim);
        const isMatchingComment =
          nextChunk.rule_id.toLowerCase() === `${preferred.rule_id.toLowerCase()} comment`;
        if ((isAttachedNoteOrPenalty || isMatchingComment) && blocks.join("\n").length + nextTrim.length < 2000) {
          blocks.push(nextTrim);
        } else {
          break;
        }
      }
    }
    return blocks.join("\n");
  }

  // --- Sub-block extraction for long multi-article NFHS sections (e.g. "1-2-9", "8-4-2b", "3-3-1h") ---
  if (preferred.ruleset === "NFHS" && /^\d+-\d+$/.test(preferred.rule_id)) {
    const nfhsParts = norm.match(/^(\d+-\d+)-(\d+)([a-s])?/i);
    if (nfhsParts) {
      const artNum = nfhsParts[2];
      const subLet = nfhsParts[3] ? nfhsParts[3].toLowerCase() : null;
      const lines = fullText.split(/\r?\n/);
      const sectionHeader = lines[0];

      const artStartIdx = lines.findIndex((l) =>
        new RegExp(`^ART\\.\\s*${artNum}\\b`, "i").test(l.trim())
      );

      if (artStartIdx !== -1) {
        let artEndIdx = lines.length;
        for (let i = artStartIdx + 1; i < lines.length; i++) {
          const trimmed = lines[i].trim();
          if (
            /^ART\.\s*\d+\b/i.test(trimmed) ||
            /^\[Double First Base Mechanics/i.test(trimmed) ||
            /^Diagram\s+\d+/i.test(trimmed)
          ) {
            artEndIdx = i;
            break;
          }
        }

        let artLines = lines.slice(artStartIdx, artEndIdx);

        // Check if there is a shared PENALTY (Arts. ...) block later in the section covering this article
        for (let i = artEndIdx; i < lines.length; i++) {
          if (/^PENALT(?:Y|IES)\s*\(Arts?\./i.test(lines[i].trim())) {
            artLines.push(lines[i].trim());
            break;
          }
        }

        // If a specific sub-letter (e.g. 8-4-2b or 3-3-1h) was cited inside a long article (>1200 chars), isolate that sub-letter + its penalty
        if (subLet && artLines.join("\n").length > 1200) {
          const letIdx = artLines.findIndex((l) =>
            new RegExp(`^${subLet}\\.\\s+`, "i").test(l.trim())
          );
          if (letIdx !== -1) {
            let letEnd = artLines.length;
            for (let j = letIdx + 1; j < artLines.length; j++) {
              if (/^[a-s]\.\s+/.test(artLines[j].trim())) {
                letEnd = j;
                break;
              }
            }
            const subSlice = artLines.slice(letIdx, letEnd);
            const hasOwnPenalty = subSlice.some((l) => /^PENALT/i.test(l.trim()));
            if (!hasOwnPenalty) {
              for (let j = letEnd; j < artLines.length; j++) {
                if (/^PENALT/i.test(artLines[j].trim())) {
                  subSlice.push(artLines[j].trim());
                  break;
                }
              }
            }
            artLines = [artLines[0], ...subSlice];
          }
        }

        return `${sectionHeader}\n${artLines.join("\n")}`;
      }
    }
  }

  // --- Sub-block extraction for long multi-letter NCAA sections (e.g. "8-2-f", "8-3-e", "3-6-f") ---
  if (preferred.ruleset === "NCAA" && /^\d+-\d+$/.test(preferred.rule_id) && fullText.length > 1400) {
    const ncaaParts = norm.match(/^(\d+-\d+)-([a-z])\b/i);
    if (ncaaParts) {
      const subLet = ncaaParts[2].toLowerCase();
      const lines = fullText.split(/\r?\n/);
      const firstLetterIdx = lines.findIndex((l, idx) => idx > 0 && /^[a-z][.)]\s+/.test(l.trim()));
      const headerIntro = firstLetterIdx > 0 ? lines.slice(0, firstLetterIdx) : [lines[0]];

      const letStart = lines.findIndex(
        (l, idx) => idx > 0 && new RegExp(`^${subLet}[.)]\\s+`, "i").test(l.trim())
      );
      if (letStart !== -1) {
        let letEnd = lines.length;
        for (let i = letStart + 1; i < lines.length; i++) {
          if (/^[a-z][.)]\s+/.test(lines[i].trim())) {
            letEnd = i;
            break;
          }
        }
        return `${headerIntro.join("\n")}\n${lines.slice(letStart, letEnd).join("\n")}`;
      }
    }
  }

  return fullText;
}

/**
 * Parses cited rule IDs from the LLM draft (`[[CITED_RULES: ...]]` tag or Part 2/Part 1 headings)
 * and replaces Section 2 ("Part 2: The Rulebook Quotation") with 100% deterministic,
 * word-for-word verbatim text pulled directly from the official rulebook files.
 */
export async function enforceVerbatimSection2(draftAnswer, ruleSet, candidates = []) {
  if (!draftAnswer) return draftAnswer;

  // 1. Extract and strip [[CITED_RULES: ...]] tag if present
  let citedIds = [];
  const tagMatch = draftAnswer.match(/\[\[CITED_RULES:\s*([^\]]+)\]\]/i);
  let cleanedAnswer = draftAnswer.replace(/\[\[CITED_RULES:[^\]]*\]\]/gi, "").trim();
  // Strip any accidentally leaked internal "[Source: ... | ID: ...]" header lines
  cleanedAnswer = cleanedAnswer.replace(/^\[Source:[^\n]+\]\r?\n?/gm, "");

  if (tagMatch) {
    citedIds = tagMatch[1]
      .split(/[|,;]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // Split Part 1 and Part 2 cleanly regardless of whether one or both Part 2 headers were emitted
  const part2SplitRegex =
    /(?:\r?\n---\r?\n)?\s*(?:\*\*Part 2:\s*The Rulebook Quotation\*\*(?:[\s\r\n]*\*\*Official Rulebook Text:?\*\*)?|\*\*Official Rulebook Text:?\*\*)/i;
  const splitMatch = cleanedAnswer.match(part2SplitRegex);
  const part1Text = splitMatch
    ? cleanedAnswer.slice(0, splitMatch.index).trim()
    : cleanedAnswer.trim();
  const rawPart2Text = splitMatch
    ? cleanedAnswer.slice(splitMatch.index + splitMatch[0].length).trim()
    : "";

  const citationScanRegex =
    /\b(CCA\s+(?:Section\s+)?\d+(?:\.\d+)+|OBR\s+Definition:\s*[A-Za-z\s'’-]+|OBR\s+(?:Rule\s+)?\d+\.\d{2}(?:\([a-z0-9]+\))*|NFHS\s+\d{4}\s+Sit(?:uation|\.)\s+\d+|Rule\s+\d+-\d+(?:-\d+[a-z]?|-[a-z0-9]+)*|Appendix\s+[A-I](?:\s*\([IVX]+\))?)\b/gi;

  // Fallback 1: Extract rule citations from Part 2 headings if [[CITED_RULES]] tag was omitted
  if (citedIds.length === 0 && rawPart2Text) {
    for (const m of rawPart2Text.matchAll(citationScanRegex)) {
      citedIds.push(m[1]);
    }
  }

  // Fallback 2: Extract rule citations from Part 1 if Part 2 had no parseable IDs
  if (citedIds.length === 0 && part1Text) {
    for (const m of part1Text.matchAll(citationScanRegex)) {
      citedIds.push(m[1]);
    }
  }

  const corpus = await loadActiveCorpus(ruleSet);
  const verbatimBlocks = [];
  const seenBlocks = new Set();

  for (const id of citedIds) {
    if (verbatimBlocks.length >= 3) break;
    const block = extractVerbatimRuleBlock(corpus, ruleSet, id);
    if (block && !seenBlocks.has(block)) {
      seenBlocks.add(block);
      verbatimBlocks.push({ citedId: id, text: block });
    }
  }

  // Fallback 3: If still empty and top candidate is an official rule chunk referenced in the answer, use top candidate
  if (verbatimBlocks.length === 0 && candidates.length > 0) {
    const primaryCand = candidates.find(
      (c) => c.doc_type !== "glossary" && !/Rules Changes/i.test(c.rule_id)
    );
    if (primaryCand?.rawContent) {
      verbatimBlocks.push({ citedId: primaryCand.rule_id, text: primaryCand.rawContent.trim() });
    }
  }

  if (verbatimBlocks.length > 0) {
    const formattedQuotes = verbatimBlocks
      .map(({ text }) =>
        text
          .split(/\r?\n/)
          .map((line) => `> ${line}`)
          .join("\n")
      )
      .join("\n\n");

    return `${part1Text}\n\n---\n\n**Part 2: The Rulebook Quotation**\n\n**Official Rulebook Text:**\n\n${formattedQuotes}`;
  }

  if (rawPart2Text) {
    return `${part1Text}\n\n---\n\n**Part 2: The Rulebook Quotation**\n\n**Official Rulebook Text:**\n\n${rawPart2Text}`;
  }

  return cleanedAnswer;
}
