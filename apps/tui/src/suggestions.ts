/** Autocomplete state of a text prompt: every known value and which of the matches is highlighted. */
export interface Suggestions {
  /** null while they are still on their way from the BBS. */
  options: string[] | null;
  highlighted: number;
  offset?: number;
}

/** Options containing what was typed, those that start with it first. */
export function matching(options: string[], typed: string): string[] {
  const needle = typed.trim().toLowerCase();
  const found = options.filter((o) => o.toLowerCase().includes(needle));
  return found.sort((a, b) => Number(b.toLowerCase().startsWith(needle)) - Number(a.toLowerCase().startsWith(needle)));
}

export function moveHighlight(suggestions: Suggestions, typed: string, delta: number): void {
  const count = matching(suggestions.options ?? [], typed).length;
  suggestions.highlighted = Math.max(0, Math.min(count - 1, suggestions.highlighted + delta));
}

/** What enter or tab should take: an exact name as typed, else the highlighted match, else the text itself. */
export function completion(suggestions: Suggestions | undefined, typed: string): string {
  const matches = matching(suggestions?.options ?? [], typed);
  const exact = matches.find((m) => m.toLowerCase() === typed.trim().toLowerCase());
  return exact ?? matches[suggestions?.highlighted ?? 0] ?? typed;
}
