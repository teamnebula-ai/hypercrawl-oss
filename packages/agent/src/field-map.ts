/**
 * @hypercrawl/agent — field-map.ts (Batch 4, Architecture §"Field mapping").
 *
 * A PURE function that turns a creator's structured profile into a deterministic list of
 * `{ selector, value }` form fills, by fuzzy-matching profile keys against the
 * interactive-element snapshot the Batch 2 `read_page` already produces (role +
 * accessible name + selector — see `ElementRef` / `PageSnapshot` in types.ts).
 *
 * WHY PURE (no browser import): this is the deterministic backbone of the execute-application
 * flow. Common identity/contact fields (name, email, phone, website, location, bio) are
 * mapped here with no model call, so they go in reliably and identically every run; the
 * agent (DOM or vision) only has to handle the long tail of non-standard questions. Because
 * the only inputs are a plain `PageSnapshot.elements` array (or any `ElementRef[]`) and a
 * `CreatorProfile`, the whole mapping is unit-testable with a hand-built fake snapshot — no
 * page, no network, no model.
 *
 * MATCHING MODEL (intentionally conservative — a wrong fill is worse than an unfilled one):
 *   - Only fillable text-like fields are considered targets: roles `textbox` / `combobox`
 *     (an `<input>`/`<textarea>`/`<select>` or `[role=textbox|combobox]`). Buttons, links,
 *     checkboxes, radios, tabs, etc. are never auto-filled by the field-map (the agent owns
 *     those — they need semantics the field-map can't infer).
 *   - A profile key matches a field when their NORMALIZED forms are equal, OR when a known
 *     ALIAS of the profile key normalizes to the field's normalized name (e.g. `email`
 *     matches a field labelled "E-Mail Address" via the `e mail` alias + substring; `website`
 *     matches "Portfolio URL"). Normalization is case-insensitive and strips non-alphanumerics
 *     to spaces (so `fullName`, `Full Name`, `full-name`, `FULL_NAME` all collapse to the same
 *     token string). Matching is anchored: a field matches if its normalized name EQUALS a
 *     candidate token or CONTAINS it as a whole-word run, so `name` matches "Full Name" /
 *     "Your name" but not "username" or "company".
 *   - Each field is filled by AT MOST one profile key (first profile key wins for a given
 *     field, in profile insertion order), and each profile key fills AT MOST one field (its
 *     best — earliest-in-DOM — matching field). Unmatched profile keys are simply dropped:
 *     "unmatched fields are left unfilled" per the spec, surfaced to the caller in the
 *     dry-run preview rather than guessed.
 *
 * The output order follows DOM order of the matched fields (stable, mirrors how a human
 * would fill top-to-bottom), which also makes the result deterministic for tests.
 */

import type { ElementRef } from "./types.js";

/**
 * The creator's structured profile the form is filled from. Defined here (the agent package
 * that consumes it) rather than in `@hypercrawl/shared`: the spec says it "may live in
 * `@hypercrawl/shared`", and keeping it next to the field-map + orchestrator that are its
 * only consumers avoids a cross-package type hop for a Batch-4-local shape. Callers
 * import it from `@hypercrawl/agent` along with `executeApplication`.
 */
export interface CreatorProfile {
  /**
   * Identity/contact the form commonly needs, keyed by a human-ish field name. The field-map
   * fuzzy-matches these KEYS against form-field labels. Values are written verbatim.
   * e.g. `{ fullName: "Ada Lovelace", email: "ada@x.com", phone, website, location, bio }`.
   */
  fields: Record<string, string>;
  /**
   * Free-form Q→A the agent can draw on for NON-STANDARD questions (e.g. "Why do you want to
   * join?"). The deterministic field-map does NOT use these (it only matches `fields` keys to
   * labels); they're carried on the profile so the orchestrator can hand them to the agent
   * for the long tail. Optional.
   */
  answers?: Array<{ question: string; answer: string }>;
}

/** A single deterministic fill the orchestrator will apply: put `value` into `selector`. */
export interface FieldFill {
  /** CSS selector of the matched field (from `ElementRef.selector`). */
  selector: string;
  /** Value to type into it (verbatim from the profile). */
  value: string;
  /** The profile key that produced this fill (diagnostics / dry-run preview). */
  profileKey: string;
  /** The accessible name of the matched field (diagnostics / dry-run preview). */
  fieldName: string;
}

/**
 * Known aliases per canonical concept. When a profile key OR a field name normalizes to any
 * token in a group, it's treated as that concept, so e.g. a profile `website` key matches a
 * field labelled "Portfolio" or "URL". Kept small and high-precision on purpose — every entry
 * is a synonym that genuinely denotes the same form field across common application forms.
 * Tokens are already in normalized form (lowercase, alphanumerics-as-words).
 */
const ALIAS_GROUPS: string[][] = [
  ["email", "e mail", "email address", "e mail address"],
  ["full name", "name", "your name", "fullname"],
  ["first name", "given name", "firstname", "forename"],
  ["last name", "surname", "family name", "lastname"],
  ["phone", "phone number", "telephone", "mobile", "cell", "tel"],
  ["website", "url", "web site", "portfolio", "portfolio url", "site", "link"],
  ["location", "city", "address", "where are you based", "based"],
  ["bio", "biography", "about", "about you", "summary"],
  ["company", "organization", "organisation", "employer"],
  ["title", "job title", "role", "position"],
  ["linkedin", "linked in"],
  ["instagram", "ig", "insta"],
  ["twitter", "x", "twitter handle"],
  ["github", "git hub"],
];

/**
 * Every alias token across all groups, flattened. Used to detect when a field is denoted MORE
 * SPECIFICALLY by some concept than by the (possibly generic) candidate a given profile key
 * matched it with — see `strongestAliasMatchLen`.
 */
const ALL_ALIAS_TOKENS: string[] = ALIAS_GROUPS.flat();

/**
 * Normalize a label/key for comparison: lowercase, replace every run of non-alphanumeric
 * characters with a single space, and trim. So `fullName`, `Full Name`, `full-name`,
 * `FULL_NAME`, and `full   name` all become `"full name"`. camelCase is split on the
 * lower→Upper boundary first so `fullName` → `full name` (not `fullname`), which keeps
 * multi-word camelCase keys aligned with their spaced labels.
 */
export function normalizeLabel(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // split camelCase: fullName -> full Name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ") // non-alphanumerics -> space
    .trim()
    .replace(/\s+/g, " "); // collapse internal whitespace
}

/**
 * Expand a normalized token into the full set of normalized candidate tokens that denote the
 * same concept: the token itself plus every member of any alias group it belongs to. A
 * profile key "website" expands to {website, url, portfolio, ...}; a field label "Portfolio
 * URL" (normalized "portfolio url") will match because one of those candidates ("portfolio"
 * or "url") appears in it as a whole-word run.
 */
function expandAliases(normalized: string): string[] {
  const candidates = new Set<string>([normalized]);
  for (const group of ALIAS_GROUPS) {
    if (group.includes(normalized)) {
      for (const member of group) candidates.add(member);
    }
  }
  return [...candidates];
}

/**
 * True when `candidate` matches `fieldName` (both already normalized): an exact equality, OR
 * `candidate` appears in `fieldName` as a WHOLE-WORD run (bounded by start/end or spaces). The
 * whole-word anchor is what stops `name` from matching `username` / `company` while still
 * matching "Full Name" and "Your name". Multi-word candidates (e.g. "phone number") match by
 * the same whole-run rule.
 */
function fieldNameMatches(fieldName: string, candidate: string): boolean {
  if (fieldName === candidate) return true;
  if (candidate.length === 0) return false;
  // Whole-word substring: candidate bounded by string edges or single spaces on both sides.
  const padded = ` ${fieldName} `;
  return padded.includes(` ${candidate} `);
}

/** Length of the LONGEST `candidates` token that matches `fieldName` (0 when none match). */
function bestMatchLen(fieldName: string, candidates: string[]): number {
  let best = 0;
  for (const c of candidates) {
    if (c.length > best && fieldNameMatches(fieldName, c)) best = c.length;
  }
  return best;
}

/**
 * Length of the longest KNOWN alias token (any group) that matches `fieldName`. A profile key
 * may only claim a field when its own best matching candidate is at least this long — otherwise
 * a different concept denotes the field more specifically, so a shorter generic alias matching it
 * is a cross-concept FALSE POSITIVE. This is what stops location's generic `address` alias from
 * hijacking an "Email Address" field (whose strongest alias is email's `email address`), or
 * `name` from claiming a "Company Name" field (owned by company's `company`). A wrong fill is
 * worse than an unfilled field, so the shadowed key is left to match elsewhere (or stay unmatched
 * and surface in the dry-run preview).
 */
function strongestAliasMatchLen(fieldName: string): number {
  return bestMatchLen(fieldName, ALL_ALIAS_TOKENS);
}

/**
 * True when a profile value carries no content to fill: `undefined`/`null`, an empty
 * string, OR a whitespace-only string (spaces/tabs/newlines). The form-fill must never
 * type a blank over a field — and a blank that slipped through would also CLAIM the
 * field, locking out a real value behind it and showing as "filled" in the dry-run
 * preview. A whitespace-only value is as empty as `""`, so it's excluded the same way.
 * The orchestrator's unmatched-key preview uses this same predicate so a blank value is
 * "intentionally excluded", never surfaced as an unmatched key.
 */
export function isBlankValue(value: string | undefined | null): boolean {
  return value === undefined || value === null || value.trim() === "";
}

/**
 * A field is a fillable text target iff its role is `textbox` or `combobox` (our snapshot's
 * role for `<input type=text|email|tel|url|...>`, `<textarea>`, `<select>`, and explicit
 * `[role=textbox|combobox]`) AND it has a usable selector. Buttons/links/checkboxes/radios/
 * tabs are excluded — the field-map never auto-fills them.
 */
function isFillableTextField(el: ElementRef): el is ElementRef & { selector: string } {
  if (!el.selector) return false;
  return el.role === "textbox" || el.role === "combobox";
}

/**
 * Map a `CreatorProfile` onto a deterministic list of `{ selector, value }` fills against an
 * interactive-element snapshot.
 *
 * Algorithm (greedy, deterministic):
 *   1. Pre-compute, for every fillable text field, its normalized accessible name (DOM order).
 *   2. For each profile key in insertion order, expand it to its alias candidates and find the
 *      FIRST not-yet-claimed field whose normalized name matches any candidate. Claim it.
 *   3. Emit one `FieldFill` per claimed (key, field) pair.
 *   4. Re-sort the emitted fills into DOM order of their fields (stable top-to-bottom fill).
 *
 * Each field is claimed by at most one key (a later key can't steal a field a prior key took),
 * and each key fills at most one field, so there are no double-fills. Unmatched keys/fields are
 * left out — the orchestrator surfaces unfilled fields in the dry-run preview.
 */
export function buildFieldMap(snapshot: ElementRef[], profile: CreatorProfile): FieldFill[] {
  // The fillable text fields in DOM order, with their normalized names and a claim flag.
  const fields = snapshot
    .filter(isFillableTextField)
    .map((el, domIndex) => ({
      el,
      domIndex,
      normName: normalizeLabel(el.name),
      claimed: false,
    }));

  // domIndex of the field each emitted fill targets, so we can re-sort to DOM order at the end.
  const fills: Array<FieldFill & { domIndex: number }> = [];

  for (const [key, rawValue] of Object.entries(profile.fields)) {
    // Skip blank values (empty OR whitespace-only): the form-fill should never type a
    // blank over a field, and a blank that filled would also claim it (see isBlankValue).
    if (isBlankValue(rawValue)) continue;
    const candidates = expandAliases(normalizeLabel(key));

    // First unclaimed field (DOM order) this key matches — but ONLY when no other concept
    // denotes that field more specifically. Requiring this key's best matching candidate to be
    // at least as long as the strongest known alias matching the field stops a short generic
    // alias from hijacking a compound field that means something else (location's `address` vs
    // an "Email Address" field; `name` vs a "Company Name" field), which would type the wrong
    // value into it.
    const target = fields.find((f) => {
      if (f.claimed) return false;
      const keyMatchLen = bestMatchLen(f.normName, candidates);
      if (keyMatchLen === 0) return false;
      return strongestAliasMatchLen(f.normName) <= keyMatchLen;
    });
    if (!target) continue; // no match → key left unfilled (surfaced in preview by the caller)

    target.claimed = true;
    fills.push({
      selector: target.el.selector!,
      value: rawValue,
      profileKey: key,
      fieldName: target.el.name,
      domIndex: target.domIndex,
    });
  }

  // Fill top-to-bottom (DOM order), then drop the internal domIndex from the public shape.
  return fills
    .sort((a, b) => a.domIndex - b.domIndex)
    .map(({ domIndex: _domIndex, ...fill }) => fill);
}
