// Cutting and cleaning of text that ends up in a run's output.

const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

// Color codes go first: Playwright puts them inside the values it compares,
// which would hide a secret value from the engine's scrubbing.
export function plain(text: string): string {
  return text.replace(ansi, "");
}

// Cuts text to at most limit characters, at whitespace, so that no token is
// split: the engine scrubs a secret value only where it appears whole. A
// secret that itself holds spaces or newlines can still be split.
export function cut(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  let end = limit;
  while (end > 0 && !/\s/.test(text[end])) {
    end--;
  }
  return `${text.slice(0, end)}\n[message truncated]`;
}
