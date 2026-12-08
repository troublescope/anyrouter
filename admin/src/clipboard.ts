export async function copyText(text: string, fallbackInput?: HTMLInputElement): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to selecting the read-only input below.
  }
  if (fallbackInput) {
    fallbackInput.focus();
    fallbackInput.select();
    if (document.execCommand?.("copy")) {
      return true;
    }
  }
  return false;
}
