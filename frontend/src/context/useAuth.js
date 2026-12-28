import { createContext, useContext } from "react";

// Kept apart from AuthContext.jsx (the provider component) so that file only
// exports components, as React Fast Refresh needs.
export const AuthContext = createContext(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
