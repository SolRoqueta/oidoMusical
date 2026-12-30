import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { Routes, Route, Navigate, NavLink, useLocation } from "react-router-dom";
import { useAuth } from "./context/useAuth";
import ProtectedRoute from "./components/ProtectedRoute";
import Login from "./pages/Login";
import Home from "./pages/Home";
import NotificationBell from "./components/NotificationBell";
import AchievementToasts from "./components/AchievementToasts";
import RouteErrorBoundary from "./components/RouteErrorBoundary";
import { getAvatarEmoji } from "./utils/avatars";
import { stopGameAudio } from "./utils/gameAudio";
import "./App.css";

// Login and Home are the landing pages; the rest load when first opened.
const Admin = lazy(() => import("./pages/Admin"));
const UserDetail = lazy(() => import("./pages/UserDetail"));
const Profile = lazy(() => import("./pages/Profile"));
const Game = lazy(() => import("./pages/Game"));
const SoloGame = lazy(() => import("./pages/SoloGame"));
const GameRooms = lazy(() => import("./pages/GameRooms"));
const Friends = lazy(() => import("./pages/Friends"));
const PublicProfile = lazy(() => import("./pages/PublicProfile"));
const Invite = lazy(() => import("./pages/Invite"));
const RoomInvite = lazy(() => import("./pages/RoomInvite"));
const Daily = lazy(() => import("./pages/Daily"));
const League = lazy(() => import("./pages/League"));
const Tournament = lazy(() => import("./pages/Tournament"));

// Fetch the other pages once the browser is idle, so navigating later does not
// wait on the network (react-router keeps the old page up while one loads).
const PAGE_IMPORTS = [
  () => import("./pages/GameRooms"),
  () => import("./pages/SoloGame"),
  () => import("./pages/Game"),
  () => import("./pages/Friends"),
  () => import("./pages/Profile"),
  () => import("./pages/Daily"),
  () => import("./pages/League"),
  () => import("./pages/PublicProfile"),
  () => import("./pages/Tournament"),
];
function prefetchPages() {
  const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 2000));
  idle(() => PAGE_IMPORTS.forEach((load) => load().catch(() => {})));
}

const APP_NAME = "Oído Musical";

// Page titles by route, checked in order (first match wins). "/" uses just the app name.
const PAGE_TITLES = [
  [/^\/login\/?$/, "Iniciar sesión"],
  [/^\/admin(\/|$)/, "Administración"],
  [/^\/profile\/?$/, "Mi perfil"],
  [/^\/game\/solo\/?$/, "Modo solitario"],
  [/^\/game\/?$/, "Juego"],
  [/^\/game\/[^/]+/, "Sala"],
  [/^\/daily\/?$/, "Desafío del día"],
  [/^\/league\/?$/, "Liga semanal"],
  [/^\/tournaments\/[^/]+/, "Torneo"],
  [/^\/friends\/?$/, "Amigos"],
  [/^\/user\/[^/]+/, "Perfil"],
  [/^\/invite\/[^/]+/, "Invitación"],
  [/^\/room-invite\/[^/]+/, "Invitación a sala"],
];

function getPageTitle(pathname) {
  const match = PAGE_TITLES.find(([re]) => re.test(pathname));
  return match ? `${match[1]} · ${APP_NAME}` : APP_NAME;
}

// Same rule as the inline script in index.html: saved choice, else the system preference.
function getInitialDark() {
  try {
    const saved = localStorage.getItem("oidoMusical_theme");
    if (saved === "dark" || saved === "light") return saved === "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function App() {
  const [dark, setDark] = useState(getInitialDark);
  const { user, logout } = useAuth();
  const location = useLocation();
  const mainRef = useRef(null);
  const prevPathRef = useRef(location.pathname);
  // Redirects that run on load (e.g. "/" to "/login") must not grab the focus before the user did anything.
  const interactedRef = useRef(false);
  // What had the focus when the user last clicked or pressed a key (e.g. the link that navigated).
  const focusBeforeNavRef = useRef(null);

  const loggedIn = Boolean(user);
  useEffect(() => {
    if (loggedIn) prefetchPages();
  }, [loggedIn]);

  // Stop game audio when navigating away from /game/:roomId
  useEffect(() => {
    if (!location.pathname.startsWith("/game/")) {
      stopGameAudio();
    }
  }, [location.pathname]);

  useEffect(() => {
    document.title = getPageTitle(location.pathname);
  }, [location.pathname]);

  useEffect(() => {
    const mark = () => {
      interactedRef.current = true;
    };
    const record = () => {
      interactedRef.current = true;
      focusBeforeNavRef.current = document.activeElement;
    };
    document.addEventListener("pointerdown", mark, { capture: true });
    document.addEventListener("click", record, { capture: true });
    document.addEventListener("keydown", record, { capture: true });
    // Clicks and keys inside an iframe (Google's sign-in button) don't reach the document, but blur the window.
    window.addEventListener("blur", mark);
    return () => {
      document.removeEventListener("pointerdown", mark, { capture: true });
      document.removeEventListener("click", record, { capture: true });
      document.removeEventListener("keydown", record, { capture: true });
      window.removeEventListener("blur", mark);
    };
  }, []);

  // On a new page (pathname only: not search/hash changes nor the first render), move the focus
  // to <main> so keyboard and screen reader users start at the new content instead of on a link
  // that no longer exists. <main> always exists, also while a lazy page is still loading. Skipped
  // when the new page already put the focus on something of its own (not the element that had it
  // before navigating, e.g. a link that survives a /user/1 -> /user/2 change and may unmount later).
  useEffect(() => {
    if (prevPathRef.current === location.pathname) return;
    prevPathRef.current = location.pathname;
    if (!interactedRef.current) return;
    const main = mainRef.current;
    const active = document.activeElement;
    const before = focusBeforeNavRef.current;
    focusBeforeNavRef.current = null;
    if (!main || (active && active !== main && active !== before && main.contains(active))) return;
    main.focus({ preventScroll: true });
  }, [location.pathname]);

  const skipToContent = (e) => {
    e.preventDefault();
    mainRef.current?.focus();
  };

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    // Same colors as the inline script in index.html: the start of each theme's --bg.
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#1a1525" : "#faf0ff");
  }, [dark]);

  // Persist only an explicit choice, so users who never toggle keep following the system theme.
  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    try {
      localStorage.setItem("oidoMusical_theme", next ? "dark" : "light");
    } catch {
      // Storage unavailable (private mode): the choice lasts for this visit only.
    }
  };

  return (
    <>
      <a href="#contenido" className="skip-link" onClick={skipToContent}>Saltar al contenido</a>
      <nav className="navbar" aria-label="Principal">
        <div className="navbar-inner">
          {user ? (
            <div className="navbar-user">
              <NavLink to="/profile" className={() => "navbar-user-link"} title="Mi perfil" aria-label={`Mi perfil (${user.username})`}>
                <span className="navbar-avatar" aria-hidden="true">{getAvatarEmoji(user.avatar)}</span>
                <span>{user.username}</span>
              </NavLink>
              <NavLink to="/" end className={() => "btn-home"} title="Inicio" aria-label="Inicio">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                  <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>
                </svg>
              </NavLink>
              <NavLink to="/game" className={() => "btn-game"} title="Juego Musical" aria-label="Juego Musical">
                <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 12h4m-2-2v4m6.5-1.5h.01M18 11h.01" />
                  <rect x="2" y="6" width="20" height="12" rx="4" />
                </svg>
              </NavLink>
              {user.role !== "admin" && (
                <NavLink to="/friends" className={() => "btn-friends"} title="Amigos" aria-label="Amigos">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                    <path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>
                  </svg>
                </NavLink>
              )}
              {user.role !== "admin" && <NotificationBell />}
              <button type="button" className="btn-logout" onClick={logout} title="Cerrar sesión" aria-label="Cerrar sesión">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                  <path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5-5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z"/>
                </svg>
              </button>
            </div>
          ) : (
            <span className="navbar-title">Oído Musical</span>
          )}
          <button
            type="button"
            className="theme-switch"
            role="switch"
            aria-checked={dark}
            aria-label="Modo oscuro"
            onClick={toggleTheme}
            title={dark ? "Modo claro" : "Modo oscuro"}
          >
            <span className={`theme-switch-track ${dark ? "dark" : ""}`}>
              <span className="theme-switch-icon sun" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                  <circle cx="12" cy="12" r="5" />
                  <path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </span>
              <span className="theme-switch-icon moon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                  <path d="M21 12.79A9 9 0 1111.21 3a7 7 0 009.79 9.79z" />
                </svg>
              </span>
              <span className="theme-switch-thumb" />
            </span>
          </button>
        </div>
      </nav>
      {user && <AchievementToasts />}
      <main id="contenido" ref={mainRef} tabIndex={-1}>
      <RouteErrorBoundary pathname={location.pathname}>
      <Suspense fallback={<p className="route-loading" role="status">Cargando…</p>}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          path="/"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? (
                <Navigate to="/admin" replace />
              ) : (
                <Home />
              )}
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <Admin /> : <Navigate to="/" replace />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/user/:userId"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <UserDetail /> : <Navigate to="/" replace />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/profile"
          element={
            <ProtectedRoute>
              <Profile />
            </ProtectedRoute>
          }
        />
        <Route
          path="/game"
          element={
            <ProtectedRoute>
              <GameRooms />
            </ProtectedRoute>
          }
        />
        <Route
          path="/game/solo"
          element={
            <ProtectedRoute>
              <SoloGame />
            </ProtectedRoute>
          }
        />
        <Route
          path="/game/:roomId"
          element={
            <ProtectedRoute>
              <Game />
            </ProtectedRoute>
          }
        />
        <Route
          path="/daily"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <Navigate to="/admin" replace /> : <Daily />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/league"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <Navigate to="/admin" replace /> : <League />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/tournaments/:tournamentId"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <Navigate to="/admin" replace /> : <Tournament />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/friends"
          element={
            <ProtectedRoute>
              {user?.role === "admin" ? <Navigate to="/admin" replace /> : <Friends />}
            </ProtectedRoute>
          }
        />
        <Route
          path="/user/:userId"
          element={
            <ProtectedRoute>
              <PublicProfile />
            </ProtectedRoute>
          }
        />
        <Route
          path="/invite/:token"
          element={
            <ProtectedRoute>
              <Invite />
            </ProtectedRoute>
          }
        />
        <Route
          path="/room-invite/:token"
          element={
            <ProtectedRoute>
              <RoomInvite />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
      </RouteErrorBoundary>
      </main>
    </>
  );
}

export default App;
