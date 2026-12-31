import { apiRequest } from "./api";

// Resolves to [] on failure: the history panel just stays hidden.
export function getHistory() {
  return apiRequest("/history", {}, "No se pudo cargar tu historial").catch(() => []);
}

// Saving to history is a side effect of opening a link: never block the user on it.
export async function addToHistory(song) {
  try {
    await apiRequest("/history", { method: "POST", body: JSON.stringify(song) });
    return true;
  } catch {
    return false;
  }
}

// Resolves to false on failure (the caller doesn't handle errors yet).
export async function clearHistory() {
  try {
    await apiRequest("/history", { method: "DELETE" }, "No se pudo limpiar el historial");
    return true;
  } catch {
    return false;
  }
}
