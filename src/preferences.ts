/** Validation shared by CLI overrides and the user's Codex configuration. */
export const PREFERENCE_PATTERNS = {
  model: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/,
  effort: /^[a-z]{1,20}$/,
};
