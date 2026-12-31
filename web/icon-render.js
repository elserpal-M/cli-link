export function renderIcons(root = document) {
  const placeholders = root.querySelectorAll("i[data-lucide]");
  if (!placeholders.length) return;
  // Lucide keeps data-lucide on its finished SVGs. Give its renderer only the
  // new placeholders so refreshes preserve existing icons and their DOM state.
  globalThis.lucide?.createIcons({ root: { querySelectorAll: () => placeholders } });
}
