/**
 * Stage-0 Baseball Glossary & Slang Search Accelerator
 *
 * Instead of letting 1-sentence informal Glossary definitions compete against official
 * rules inside CANDIDATE RULES (which wastes retrieval slots and risks oversimplified
 * generic definitions confusing NCAA vs. NFHS vs. MLB rules), this module:
 *  1. Detects informal baseball/umpire slang in the user's question in <1 ms.
 *  2. Accelerates SQL vector & BM25 retrieval by expanding slang into exact official
 *     rulebook terminology (`searchExpansion`).
 *  3. Emits a brief, non-authoritative `[Slang Decoder Hint]` ONLY when non-obvious
 *     slang is present so the AI understands the user's question while relying 100%
 *     on official rulebook sections for the ruling and quotation.
 */

const SLANG_ACCELERATOR_MAP = [
  {
    pattern: /\b(3-?1\s+move|31\s+move|spaghetti\s+move)\b/i,
    term: "3-1 move (spaghetti move)",
    meaning: "A pickoff move where the pitcher steps/feints toward third base and then turns or throws to first base.",
    searchExpansion: "balk feints third throws first step directly non-pivot foot infractions by pitcher"
  },
  {
    pattern: /\bneighborhood\s+play\b/i,
    term: "neighborhood play",
    meaning: "An infielder pivoting near second base on a double-play attempt without actually touching the bag while holding the ball.",
    searchExpansion: "force out touch base holding ball appeal double play slide"
  },
  {
    pattern: /\bpickle\b/i,
    term: "pickle",
    meaning: "A rundown play where a runner is trapped between two bases.",
    searchExpansion: "rundown obstruction impedes progress fielder not in possession baseline tag"
  },
  {
    pattern: /\b(plunk(?:ed)?|bean(?:ed|ball)?)\b/i,
    term: "plunked / beanball",
    meaning: "A batter hit by a pitched ball (or intentionally pitched at).",
    searchExpansion: "hit by pitch pitched ball touches batter intentionally pitch close"
  },
  {
    pattern: /\b(chin\s+music|brushback|purpose\s+pitch)\b/i,
    term: "brushback / chin music / purpose pitch",
    meaning: "An inside pitch thrown close to intimidate or move a batter back off the plate.",
    searchExpansion: "intentionally pitch close batter warning ejection"
  },
  {
    pattern: /\b(can\s+of\s+corn)\b/i,
    term: "can of corn",
    meaning: "A routine, easy-to-catch fly ball.",
    searchExpansion: "fly ball catch ordinary effort"
  },
  {
    pattern: /\b(texas\s+leaguer|bloop(?:er)?|dying\s+quail|duck\s+snort)\b/i,
    term: "Texas Leaguer / blooper",
    meaning: "A softly hit fly ball dropping between an infielder and an outfielder.",
    searchExpansion: "fly ball catch infielder outfielder trouble ball"
  },
  {
    pattern: /\b(baltimore\s+chop|chopper)\b/i,
    term: "Baltimore chop / chopper",
    meaning: "A batted ball driven hard into the ground near home plate that bounces high into the infield.",
    searchExpansion: "fair ball foul ball home plate batter's box"
  },
  {
    pattern: /\b(ground[\s-]*rule\s+double|book[\s-]*rule\s+double)\b/i,
    term: "ground-rule double",
    meaning: "A fair batted ball that bounces in play and goes over, under, through, or lodges in an outfield fence.",
    searchExpansion: "fair batted ball bounces over through lodges fence two bases"
  },
  {
    pattern: /\b(around\s+the\s+horn)\b/i,
    term: "around the horn",
    meaning: "Infielders throwing the ball around the bases after an out with no runners on base.",
    searchExpansion: "after putout infield throw defensive meeting"
  },
  {
    pattern: /\b(benches?\s+clear(?:ing)?)\b/i,
    term: "benches clear",
    meaning: "Players or bench personnel leaving the dugout/positions during an altercation or fight.",
    searchExpansion: "leave position bench dugout fight physical confrontation ejection suspension"
  },
  {
    pattern: /\b(bat\s+flip)\b/i,
    term: "bat flip",
    meaning: "Tossing or flipping the bat demonstratively, or carelessly/deliberately throwing a bat.",
    searchExpansion: "carelessly deliberately throw bat unsportsmanlike taunting"
  },
  {
    pattern: /\b(spitball|doctored\s+ball)\b/i,
    term: "spitball / doctored ball",
    meaning: "A baseball altered with saliva or a foreign substance.",
    searchExpansion: "foreign substance spitting deface discolor ball pitcher ejection"
  },
  {
    pattern: /\b(hidden\s+ball\s+trick)\b/i,
    term: "hidden ball trick",
    meaning: "Deceptive play where a fielder conceals the live ball while the pitcher stays off the rubber/mound dirt to tag a runner leading off.",
    searchExpansion: "balk astride pitcher's plate five feet without ball tag"
  },
  {
    pattern: /\b(suicide\s+squeeze|safety\s+squeeze)\b/i,
    term: "squeeze play",
    meaning: "Runner on third breaking toward home plate on the pitch while the batter bunts.",
    searchExpansion: "squeeze play bunt catcher obstruction interference home plate"
  },
  {
    pattern: /\b(check(?:ed)?[\s-]*swing|half[\s-]*swing)\b/i,
    term: "check swing / half swing",
    meaning: "A batter starting a swing and attempting to stop before striking at the pitch.",
    searchExpansion: "half swing check swing appeal base umpire strike"
  },
  {
    pattern: /\b(walk[\s-]*off)\b/i,
    term: "walk-off",
    meaning: "Game-ending play in the bottom of the final inning where the home team scores the winning run.",
    searchExpansion: "winning run last half inning touch bases home run"
  },
  {
    pattern: /\b(fourth\s+out)\b/i,
    term: "fourth out",
    meaning: "A valid appeal made after the third out of an inning in order to negate a run that scored on the play.",
    searchExpansion: "fourth out appeal advantageous out negate score"
  },
  {
    pattern: /\b(time\s+play)\b/i,
    term: "time play",
    meaning: "A two-out play where the third out is NOT a force out (nor on the batter-runner before first base), so runs crossing home plate before the third out count.",
    searchExpansion: "how a team scores third out force out tag up appeal before"
  },
  {
    pattern: /\b(backdoor|frontdoor)\s+(slider|curve|breaking\s+ball|cutter)\b/i,
    term: "backdoor breaking ball",
    meaning: "A breaking pitch that curves laterally over the outside corner of the strike zone.",
    searchExpansion: "strike zone pitch flight"
  },
  {
    pattern: /\b(caught\s+looking)\b/i,
    term: "caught looking",
    meaning: "Called third strike without the batter swinging.",
    searchExpansion: "third strike strike zone called"
  },
  {
    pattern: /\b(dinger|tater|four[\s-]*bagger|left\s+the\s+yard)\b/i,
    term: "home run slang (dinger / tater / four-bagger)",
    meaning: "An over-the-fence home run.",
    searchExpansion: "home run fair ball over fence four bases"
  },
  {
    pattern: /\b(southpaw)\b/i,
    term: "southpaw",
    meaning: "A left-handed pitcher or player.",
    searchExpansion: "left-handed pitcher pivot foot"
  },
  {
    pattern: /\b(twin\s+bill)\b/i,
    term: "twin bill",
    meaning: "A doubleheader (two games played in succession).",
    searchExpansion: "doubleheader"
  },
  {
    pattern: /\b(hot\s+corner)\b/i,
    term: "hot corner",
    meaning: "Third base / third baseman's area.",
    searchExpansion: "third base third baseman"
  },
  {
    pattern: /\b(trouble\s+ball)\b/i,
    term: "trouble ball",
    meaning: "A fly ball near a foul line, wall/fence, converging fielders, or diving fielder requiring an umpire to go out or take priority coverage.",
    searchExpansion: "trouble ball fly ball goes out outfield coverage"
  }
];

/**
 * Scans the user's question for baseball/umpire slang and returns:
 * - `expandedQuestion`: question augmented with official rulebook terms for vector & BM25 search
 * - `slangHints`: formatted decoder notes for internal LLM comprehension (empty if no slang used)
 */
export function accelerateQueryWithGlossary(question) {
  if (!question) {
    return { expandedQuestion: "", matchedSlang: [], slangHints: "" };
  }

  const matchedSlang = [];
  const expansionTerms = [];

  for (const item of SLANG_ACCELERATOR_MAP) {
    if (item.pattern.test(question)) {
      matchedSlang.push(item);
      expansionTerms.push(item.searchExpansion);
    }
  }

  if (matchedSlang.length === 0) {
    return { expandedQuestion: question, matchedSlang: [], slangHints: "" };
  }

  const expandedQuestion = `${question} ${expansionTerms.join(" ")}`;
  const slangLines = matchedSlang
    .map((m) => `- "${m.term}": ${m.meaning}`)
    .join("\n        ");

  const slangHints = `
        **GLOSSARY SLANG DECODER (For understanding informal terms in the user's question ONLY — NEVER cite as a rule):**
        ${slangLines}
    `;

  return {
    expandedQuestion,
    matchedSlang,
    slangHints
  };
}
