import fs from "fs/promises";
import path from "path";

export const FILES_TO_INDEX = {
  NCAA: "./rulebooks/2027-NCAA.txt",
  NFHS: "./rulebooks/2027-NFHS.txt",
  CCA: "./rulebooks/2027-CCA.txt",
  MLB: "./rulebooks/2025-OBR.txt",
  Glossary: "./rulebooks/glossary.txt"
};

const corpusCache = new Map();

export function normalizeRuleKey(id) {
  if (!id) return "";
  let s = String(id).trim().toLowerCase();
  // Convert verbose "Rule X, Section Y, Article Z" -> "X-Y-Z" or "X-Y"
  s = s.replace(
    /\brule\s+(\d+)\s*[,–—-]?\s*(?:section|sec\.?)\s+(\d+)(?:\s*[,–—-]?\s*(?:article|art\.?)\s*([a-z0-9]+))?/gi,
    (_, r, sec, art) => (art ? `${r}-${sec}-${art}` : `${r}-${sec}`)
  );
  // Normalize "Situation" -> "sit." for NFHS Official Interpretations
  s = s.replace(/\bsituation\b/gi, "sit.");
  // Strip stacked leading prefixes (e.g. "NCAA Rule 8-2-f", "NFHS Rule 1-2-9", "OBR Rule 5.08(a)", "CCA Section 1.3")
  s = s.replace(/^(?:(?:ncaa|nfhs|obr|mlb|cca|rule|section|sec\.?)\s+)+/i, "");
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Parses raw rulebook text (split on '---') into structured chunks with
 * hierarchical parent headers, canonical rule_id, doc_type, and crew_size.
 * Preserves exact `content` string so existing DB rows match 1:1.
 */
export function parseRulebookText(ruleset, rawText) {
  const rawChunks = rawText
    .split("---")
    .map((c) => c.trim())
    .filter((c) => c.length > 10);

  const parsed = [];

  // Sequential state trackers for orphan subsections (especially OBR & NCAA Appendices)
  let currentMajorHeader = ruleset;
  let currentRuleNum = "";
  let currentSectionTitle = "";

  for (let idx = 0; idx < rawChunks.length; idx++) {
    const content = rawChunks[idx];
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const firstLine = lines[0] || "";
    const secondLine = lines[1] || "";

    let doc_type = "rule";
    let rule_id = "";
    let section_title = "";
    let crew_size = null;

    if (ruleset === "Glossary") {
      doc_type = "glossary";
      // Either "term - definition" on line 1, or "term" on line 1 + definition on line 2
      let term = firstLine;
      const dashIdx = firstLine.indexOf(" - ");
      if (dashIdx > 0 && lines.length === 1) {
        term = firstLine.slice(0, dashIdx).trim();
      }
      rule_id = `Glossary: ${term}`;
      section_title = `Baseball Glossary — ${term}`;
    } else if (ruleset === "CCA") {
      doc_type = "mechanics";
      // Line 1 is typically "Section X - Title", Line 2 is "X.Y.Z Play Title"
      const secMatch = firstLine.match(/^Section\s+\d+[^\n]*/i);
      if (secMatch) {
        currentMajorHeader = secMatch[0].trim();
      }
      const numMatch =
        secondLine.match(/^(\d+(?:\.\d+)+)\b/) ||
        firstLine.match(/^(\d+(?:\.\d+)+)\b/) ||
        content.match(/\bSECTION\s+(\d+(?:\.\d+)*)\b/i);

      if (numMatch) {
        rule_id = `CCA ${numMatch[1]}`;
      } else {
        const topSec = firstLine.match(/^Section\s+(\d+)/i);
        rule_id = topSec ? `CCA Section ${topSec[1]}` : `CCA #${idx + 1}`;
      }

      section_title = secondLine && secondLine !== firstLine
        ? `${currentMajorHeader} — ${secondLine.slice(0, 110)}`
        : currentMajorHeader;

      // Detect crew size (2, 3, 4, 6, or all)
      const combinedHeader = `${firstLine} ${secondLine}`.toLowerCase();
      if (combinedHeader.includes("all umpire systems")) crew_size = "all";
      else if (combinedHeader.includes("two-umpire") || combinedHeader.includes("crew of two")) crew_size = "2";
      else if (combinedHeader.includes("three-umpire") || combinedHeader.includes("crew of three")) crew_size = "3";
      else if (combinedHeader.includes("four-umpire") || combinedHeader.includes("four umpire") || combinedHeader.includes("crew of four")) crew_size = "4";
      else if (combinedHeader.includes("six-umpire") || combinedHeader.includes("crew of six")) crew_size = "6";
    } else if (ruleset === "NCAA") {
      doc_type = "rule";

      // Track RULE X or Appendix X headers
      const ruleBanner = firstLine.match(/^RULE\s+(\d+)\s+(.*)$/i);
      const appendixBanner = firstLine.match(/^(Appendix\s+[A-Z])\b(.*)$/i);
      const explicitSubRule = firstLine.match(/^(\d+-\d+(?:-[a-z0-9]+)*)\b\s*(.*)$/i);

      if (ruleBanner) {
        currentMajorHeader = `RULE ${ruleBanner[1]} ${ruleBanner[2]}`.trim();
        currentRuleNum = `Rule ${ruleBanner[1]}`;
        rule_id = currentRuleNum;
        section_title = currentMajorHeader;
      } else if (appendixBanner) {
        const appId = appendixBanner[1].replace(/\s+/g, " ").trim(); // "Appendix E"
        currentMajorHeader = firstLine;
        currentRuleNum = appId;
        rule_id = appId;
        section_title = firstLine;
      } else if (explicitSubRule) {
        const baseId = explicitSubRule[1]; // e.g., "1-2" or "1-3-c"
        const titleRest = explicitSubRule[2].replace(/^[:\-–—\s]+/, "").trim();
        currentSectionTitle = `${baseId} ${titleRest}`.trim();

        // Check if secondLine starts with a single letter subsection like "a. ..." or "b. ..."
        const subLetterStarts = lines.slice(1).filter((l) => /^[a-z]\.\s+/.test(l));
        if (subLetterStarts.length === 1 && !/-[a-z]$/i.test(baseId)) {
          const letter = subLetterStarts[0].match(/^([a-z])\.\s+/)[1];
          rule_id = `${baseId}-${letter}`;
        } else {
          rule_id = baseId;
        }
        section_title = currentSectionTitle;
      } else if (/^[IVX]+\.\s+/.test(firstLine) && currentRuleNum.startsWith("Appendix")) {
        const roman = firstLine.match(/^([IVX]+)\.\s+(.*)$/);
        rule_id = roman ? `${currentRuleNum} (${roman[1]})` : currentRuleNum;
        section_title = `${currentMajorHeader} — ${firstLine}`;
      } else if (firstLine.includes("PREFACE")) {
        rule_id = "Preface";
        section_title = firstLine;
      } else if (firstLine.includes("MAJOR RULES CHANGES")) {
        rule_id = "Major Rules Changes";
        section_title = firstLine;
      } else if (firstLine.includes("CODE OF ETHICS")) {
        rule_id = "Code of Ethics";
        section_title = firstLine;
      } else {
        rule_id = currentRuleNum || `NCAA #${idx + 1}`;
        section_title = `${currentMajorHeader} — ${firstLine.slice(0, 90)}`;
      }
    } else if (ruleset === "NFHS") {
      doc_type = "rule";
      const nfhsRuleHeader = firstLine.match(/^Rule\s+(\d+-\d+)\s+(.*)$/i);
      const nfhsTableHeader = firstLine.match(/^Rule\s+(\d+)\s+Table\s+[—\-]\s+(.*)$/i);
      const nfhsInterpHeader = firstLine.match(/^NFHS Official Rules Interpretation\s+\((\d{4})\s+Situation\s+(\d+)\)/i);
      const nfhsAppHeader = firstLine.match(/^NFHS\s+(Appendix\s+[A-G](?:\s*&\s*Appendix\s+[A-G])?)\b/i);

      if (nfhsRuleHeader) {
        rule_id = nfhsRuleHeader[1]; // e.g., "1-6", "8-4"
        section_title = firstLine;
      } else if (nfhsTableHeader) {
        rule_id = `Rule ${nfhsTableHeader[1]} Table`;
        section_title = firstLine;
      } else if (nfhsInterpHeader) {
        doc_type = "casebook";
        rule_id = `NFHS ${nfhsInterpHeader[1]} Sit. ${nfhsInterpHeader[2]}`;
        section_title = firstLine;
      } else if (nfhsAppHeader) {
        rule_id = nfhsAppHeader[1];
        section_title = firstLine;
      } else if (firstLine.includes("RULES CHANGES")) {
        rule_id = "NFHS 2027 Rules Changes";
        section_title = firstLine;
      } else if (firstLine.includes("SPEED-UP RULES")) {
        rule_id = "Speed-Up Rules";
        section_title = firstLine;
      } else if (firstLine.includes("DOUBLE FIRST BASE")) {
        rule_id = "Double First Base";
        section_title = firstLine;
      } else if (firstLine.includes("STATE ASSOCIATION ADOPTION")) {
        rule_id = "State Adoptions";
        section_title = firstLine;
      } else if (firstLine.includes("UMPIRE SIGNALS")) {
        rule_id = "Official Signals";
        section_title = firstLine;
      } else {
        rule_id = `NFHS #${idx + 1}`;
        section_title = firstLine.slice(0, 110);
      }
    } else if (ruleset === "MLB") {
      doc_type = "rule";

      // Check for "DEFINITIONS OF TERMS"
      if (/DEFINITIONS OF TERMS/i.test(content.slice(0, 120))) {
        currentMajorHeader = "OBR Definitions of Terms";
        currentRuleNum = "Definitions";
      }

      // Check for "2.00–THE PLAYING FIELD" or "Rule 1 / 1.00–OBJECTIVES"
      const majorObr = content.match(/^(\d+\.00)\s*[–\-—]\s*([^\n]+)/m);
      if (majorObr) {
        currentMajorHeader = `OBR ${majorObr[1]} ${majorObr[2].trim()}`;
      }

      // Check for numbered section on first few lines like "5.08 How a Team Scores" or "Rule 1 / 1.00 / 1.01 Baseball is..."
      const secObrLine = lines.slice(0, 3).find((l) => /^(\d+\.\d{2})\s+/.test(l) && !/^\d+\.00\b/.test(l));
      const secObr = secObrLine ? secObrLine.match(/^(\d+\.\d{2})\s+(.*)$/) : null;
      const letterSub = firstLine.match(/^\(([a-z0-9]+)\)\s+/i);
      const commentHeader = firstLine.match(/^Rule\s+(\d+\.\d{2}(?:\([a-z0-9]+\))*)\s+Comment/i);
      const inlineComment = content.match(/Rule\s+(\d+\.\d{2}(?:\([a-z0-9]+\))*)\s+Comment/i);

      if (secObr) {
        currentRuleNum = secObr[1];
        const maybeTitle = secObr[2].trim();
        // Short capitalized title line like "Layout of the Field" vs full sentence
        if (maybeTitle.length < 65 && !maybeTitle.endsWith(".")) {
          currentSectionTitle = `OBR ${currentRuleNum} ${maybeTitle}`;
        } else {
          currentSectionTitle = `${currentMajorHeader} — Rule ${currentRuleNum}`;
        }
        rule_id = `OBR ${currentRuleNum}`;
        section_title = currentSectionTitle;
      } else if (commentHeader) {
        rule_id = `OBR ${commentHeader[1]} Comment`;
        section_title = currentSectionTitle || `${currentMajorHeader} — Rule ${commentHeader[1]}`;
      } else if (letterSub && currentRuleNum && currentRuleNum !== "Definitions") {
        rule_id = `OBR ${currentRuleNum}(${letterSub[1]})`;
        section_title = currentSectionTitle || `${currentMajorHeader} — Rule ${currentRuleNum}`;
      } else if (inlineComment) {
        rule_id = `OBR ${inlineComment[1]}`;
        section_title = currentSectionTitle || `${currentMajorHeader} — Rule ${inlineComment[1]}`;
      } else if (currentRuleNum === "Definitions" || /^(?:(?:The|A|An)\s+)?[A-Z][A-Z\s’'-]{2,30}\s+is\s+/.test(firstLine)) {
        if (/^DEFINITIONS OF TERMS/i.test(firstLine)) {
          rule_id = "OBR Definitions of Terms";
          section_title = "OBR Definitions of Terms";
        } else {
          const defTerm = firstLine.match(/^(?:(?:The|A|An)\s+)?([A-Z][A-Z\s’'()-]{2,35})\s+is\b/);
          const termName = defTerm ? defTerm[1].trim() : "Term";
          rule_id = `OBR Definition: ${termName}`;
          section_title = `OBR Definitions of Terms — ${termName}`;
        }
      } else {
        rule_id = currentRuleNum ? `OBR ${currentRuleNum}` : `OBR #${idx + 1}`;
        section_title = currentSectionTitle || currentMajorHeader;
      }
    }

    // Collect synthetic subsection IDs inside multi-paragraph rules
    const sub_ids = [];
    if (ruleset === "NCAA" && /^\d+-\d+$/.test(rule_id)) {
      for (const line of lines.slice(1)) {
        const m = line.match(/^([a-z])[.)]\s+/);
        if (m) sub_ids.push(`${rule_id}-${m[1]}`);
      }
    } else if (ruleset === "NFHS") {
      if (/^\d+-\d+$/.test(rule_id)) {
        // Track ART. N and lettered sub-items a..s under each ART. N -> e.g. "8-4-2", "8-4-2b", "1-3-2c"
        let curArt = null;
        for (const line of lines.slice(1)) {
          const artMatch = line.match(/^ART\.\s*(\d+)\b/i);
          if (artMatch) {
            curArt = artMatch[1];
            sub_ids.push(`${rule_id}-${curArt}`);
            continue;
          }
          const letMatch = line.match(/^([a-s])\.\s+/);
          if (letMatch && curArt) {
            sub_ids.push(`${rule_id}-${curArt}${letMatch[1]}`, `${rule_id}-${curArt}-${letMatch[1]}`);
          }
        }
      } else if (doc_type === "casebook") {
        // Register all cited NFHS rule numbers on this official interpretation (e.g. "2-10-3", "3-4-6", "8-4-2b")
        for (const m of content.matchAll(/\b(\d{1,2}-\d{1,2}-\d{1,2}[a-z]?(?:-\d+)?)\b/gi)) {
          sub_ids.push(m[1].toLowerCase());
          const baseArt = m[1].match(/^(\d{1,2}-\d{1,2}-\d{1,2})/);
          if (baseArt) sub_ids.push(baseArt[1]);
        }
      }
    } else if (ruleset === "MLB") {
      if (/^OBR\s+(\d+\.\d{2})$/.test(rule_id)) {
        const baseNum = rule_id.replace(/^OBR\s+/, "");
        for (const line of lines.slice(1)) {
          const m = line.match(/^\(([a-z0-9]+)\)\s+/i);
          if (m) sub_ids.push(`OBR ${baseNum}(${m[1]})`, `${baseNum}(${m[1]})`);
        }
      } else if (rule_id === "OBR Definitions of Terms") {
        for (const line of lines) {
          const dm = line.match(/^(?:(?:The|A|An)\s+)?([A-Z][A-Z\s’'()/,-]{1,38}?)\s+(?:is|describes|means)\b/);
          if (dm) {
            const termKey = dm[1].trim().toLowerCase();
            sub_ids.push(`definition: ${termKey}`, `obr definition: ${termKey}`);
          }
        }
      }
    }

    const enrichedHeader = `[Source: ${ruleset} | ID: ${rule_id}${section_title ? ` | Section: ${section_title}` : ""}${crew_size ? ` | Crew: ${crew_size}` : ""}]`;

    parsed.push({
      index: idx,
      ruleset,
      doc_type,
      rule_id,
      sub_ids,
      section_title,
      crew_size,
      content,
      enrichedHeader,
      formattedChunk: `${enrichedHeader}\n${content}`
    });
  }

  return parsed;
}

export async function loadSingleParsedFile(ruleset) {
  const relPath = FILES_TO_INDEX[ruleset];
  if (!relPath) throw new Error(`Unknown ruleset: ${ruleset}`);
  const absPath = path.resolve(process.cwd(), relPath);
  const rawText = await fs.readFile(absPath, "utf-8");
  return parseRulebookText(ruleset, rawText);
}

/**
 * Loads and memoizes the active official multi-document corpus ([ruleSet, 'CCA'])
 * along with a deterministic rule_id lookup map and full CAG corpus string.
 * (Glossary slang is handled upstream by Stage-0 glossary-accelerator.js so informal
 * summaries never pollute official rule retrieval or deterministic quote verification.)
 */
export async function loadActiveCorpus(ruleSet) {
  const primarySet = FILES_TO_INDEX[ruleSet] ? ruleSet : "NCAA";
  if (corpusCache.has(primarySet)) {
    return corpusCache.get(primarySet);
  }

  const targetSets = [primarySet, "CCA"];
  const allChunks = [];
  const byRuleId = new Map();

  for (const rs of targetSets) {
    const chunks = await loadSingleParsedFile(rs);
    for (const chunk of chunks) {
      allChunks.push(chunk);

      const keysToRegister = new Set([
        chunk.rule_id.toLowerCase(),
        normalizeRuleKey(chunk.rule_id),
        ...(chunk.sub_ids || []).flatMap((s) => [s.toLowerCase(), normalizeRuleKey(s)])
      ]);

      // Also register base parent ID (e.g. "8-3" for "8-3-e", "5.08" for "5.08(b)")
      const norm = normalizeRuleKey(chunk.rule_id);
      const ncaaParent = norm.match(/^(\d+-\d+)-[a-z0-9]+$/);
      if (ncaaParent) keysToRegister.add(ncaaParent[1]);
      const obrParent = norm.match(/^(\d+\.\d{2})\(/);
      if (obrParent) keysToRegister.add(obrParent[1]);

      for (const k of keysToRegister) {
        if (!k) continue;
        if (!byRuleId.has(k)) byRuleId.set(k, []);
        byRuleId.get(k).push(chunk);
      }
    }
  }

  const fullFormattedCorpus = allChunks.map((c) => c.formattedChunk).join("\n\n---\n\n");

  const entry = {
    ruleSet: primarySet,
    chunks: allChunks,
    byRuleId,
    fullFormattedCorpus
  };
  corpusCache.set(primarySet, entry);
  return entry;
}

/**
 * Extracts explicit rule numbers, appendix names, and CCA section numbers
 * mentioned in a question or rule text (e.g. "8-3-e", "Rule 1-7", "5.09(a)", "1.3", "Appendix E").
 */
export function extractReferencedRuleIds(text) {
  if (!text) return [];
  const refs = new Set();

  // NCAA hyphenated rule numbers: e.g., 8-3-e, 1-12, 5-15-c-3
  for (const m of text.matchAll(/\b(\d{1,2}-\d{1,2}(?:-[a-z0-9]+){0,2})\b/gi)) {
    // Exclude common baseball counts/slang/scores like "3-2 count", "3-1 move", "1-2-3 inning", "6-4-3 double play"
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 22).toLowerCase();
    if (/^\s*(count|inning|double|triple|move|pickoff|lead|pitch|ball|out|game|score|win|loss)/.test(after)) continue;
    refs.add(normalizeRuleKey(m[1]));
  }

  // OBR & CCA decimal sections (note: ')' is non-word so do not put \b after parenthesized subsections!)
  for (const m of text.matchAll(/\b(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?:\([a-z0-9]+\))+|\d{1,2}\.\d{1,2}(?:\.\d{1,2})?\b)/gi)) {
    refs.add(normalizeRuleKey(m[1]));
  }

  // Appendices: Appendix A..I
  for (const m of text.matchAll(/\b(Appendix\s+[A-I])\b/gi)) {
    refs.add(normalizeRuleKey(m[1]));
  }

  return [...refs];
}
