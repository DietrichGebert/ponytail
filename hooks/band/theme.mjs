// The board's three theme choices. Kept out of board.ts so the first-run
// default is testable without a browser or a TypeScript build (#1570).
// Each function carries its own list: board.ts embeds their source in the page.
export function initialTheme(saved) {
  const themes = ['dark', 'light', 'system']
  return themes.includes(saved) ? saved : 'system'
}

export function nextTheme(choice) {
  const themes = ['dark', 'light', 'system']
  return themes[(themes.indexOf(choice) + 1) % themes.length]
}
