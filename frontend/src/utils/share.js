// Some browsers leave clipboard.writeText pending (e.g. waiting on a permission prompt).
const CLIPBOARD_TIMEOUT_MS = 1500;

export function copyToClipboard(text) {
  if (!navigator.clipboard?.writeText) return Promise.reject(new Error("no clipboard"));
  return Promise.race([
    navigator.clipboard.writeText(text),
    new Promise((_, reject) => setTimeout(() => reject(new Error("clipboard timeout")), CLIPBOARD_TIMEOUT_MS)),
  ]);
}

// Native share sheet only on touch devices (phones/tablets); desktops copy the link.
export function canUseNativeShare(data) {
  if (typeof navigator.share !== "function") return false;
  if (!window.matchMedia?.("(pointer: coarse)").matches) return false;
  return typeof navigator.canShare !== "function" || navigator.canShare(data);
}
