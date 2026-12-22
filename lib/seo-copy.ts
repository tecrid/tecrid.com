export const LEARN_TITLE_MAX = 60;
export const LEARN_DESCRIPTION_MAX = 155;

const DASH_PATTERN = /[\u2013\u2014]/g;

export function sanitizeSeoCopy(value: string) {
  return value.replace(DASH_PATTERN, ", ").replace(/\s+,/g, ",").replace(/\s+/g, " ").trim();
}

export function clampSeoCopy(value: string, max: number) {
  const cleaned = sanitizeSeoCopy(value);
  if (cleaned.length <= max) return cleaned;
  const budget = Math.max(1, max - 3);
  const sliced = cleaned.slice(0, budget);
  const cut = sliced.lastIndexOf(" ");
  const clipped = (cut >= Math.floor(max * 0.6) ? sliced.slice(0, cut) : sliced).trim();
  return `${clipped}...`.slice(0, max);
}

export function learnTitle(value: string) {
  return clampSeoCopy(value, LEARN_TITLE_MAX);
}

export function learnDescription(value: string) {
  return clampSeoCopy(value, LEARN_DESCRIPTION_MAX);
}
