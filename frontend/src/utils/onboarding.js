// First-run flags, kept per account and per onboarding version so a shared
// browser doesn't hide one account's onboarding from another.
const VERSION = "v1";

const key = (userId, name) => `oidoMusical_onboarding:${VERSION}:${name}:${userId}`;

export function hasSeen(userId, name) {
  try {
    return localStorage.getItem(key(userId, name)) === "1";
  } catch {
    return false;
  }
}

export function markSeen(userId, name) {
  try {
    localStorage.setItem(key(userId, name), "1");
  } catch {
    // Storage blocked (private mode): onboarding simply shows again next time.
  }
}
