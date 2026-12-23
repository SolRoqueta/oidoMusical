// Remembers which protected page a logged-out visitor wanted (e.g. an invite link)
// so the login page can send them back there once they sign in.
const KEY = "oidoMusical_postLoginRedirect";

function isSafePath(path) {
  // Only same-app paths: "/x", never "//host" or "/\host".
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\");
}

export function savePostLoginRedirect(path) {
  if (!isSafePath(path) || path === "/" || path.startsWith("/login")) return;
  try {
    sessionStorage.setItem(KEY, path);
  } catch {
    // Storage unavailable (private mode): the user just lands on the home page.
  }
}

export function peekPostLoginRedirect() {
  try {
    const path = sessionStorage.getItem(KEY);
    return isSafePath(path) ? path : null;
  } catch {
    return null;
  }
}

export function consumePostLoginRedirect() {
  const path = peekPostLoginRedirect();
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
  return path || "/";
}
