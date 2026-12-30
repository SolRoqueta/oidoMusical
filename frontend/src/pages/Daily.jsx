import { useState, useEffect, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import AnswerInput from "../components/AnswerInput";
import PublishPrompt from "../components/PublishPrompt";
import { announceAchievements } from "../utils/achievements";
import { getAvatarEmoji } from "../utils/avatars";
import { copyToClipboard, canUseNativeShare } from "../utils/share";
import {
  getDailyToday,
  getDailyAudio,
  guessDaily,
  skipDaily,
  getDailyRanking,
  publishDailyResult,
  dailySquares,
  dailyScoreText,
} from "../utils/daily";

const SHARE_FEEDBACK_MS = 3000;

// The clip bar: the longest step is the full width, with a notch at each step.
function ClipBar({ steps, unlocked, progress }) {
  const max = steps[steps.length - 1];
  return (
    <div className="daily-bar" aria-hidden="true">
      <div className="daily-bar-unlocked" style={{ width: `${(unlocked / max) * 100}%` }} />
      <div className="daily-bar-played" style={{ width: `${(progress / max) * 100}%` }} />
      {steps.slice(0, -1).map((s) => (
        <span key={s} className="daily-bar-notch" style={{ left: `${(s / max) * 100}%` }} />
      ))}
    </div>
  );
}

function Attempts({ marks, max }) {
  return (
    <ol className="daily-attempts" aria-label="Intentos">
      {Array.from({ length: max }, (_, i) => (
        <li key={i} className={`daily-attempt ${marks[i] ? `daily-attempt-${marks[i]}` : ""}`}>
          {marks[i] === "x" ? "Incorrecta" : marks[i] === "s" ? "Salteada" : marks[i] === "o" ? "¡Correcta!" : ""}
        </li>
      ))}
    </ol>
  );
}

function Ranking({ ranking, error, onRetry }) {
  const headingRef = useRef(null);

  return (
    <>
      <p role="alert" className="sr-only">{error || ""}</p>
      {(ranking !== null || error) && (
        <section className="daily-ranking">
          <h3 ref={headingRef} tabIndex={-1}>Ranking de hoy entre amigos</h3>
          {error ? (
            <>
              <p className="status error" aria-hidden="true">{error}</p>
              <button
                type="button"
                className="btn-save"
                onClick={() => {
                  onRetry().then((ok) => {
                    if (ok) headingRef.current?.focus();
                  });
                }}
              >
                Reintentar
              </button>
            </>
          ) : ranking.length === 0 ? (
            <p className="daily-hint">Todavía ninguno de tus amigos terminó el desafío de hoy.</p>
          ) : (
            <ol className="daily-ranking-list">
              {ranking.map((r, i) => (
                <li key={r.user.id} className={`daily-ranking-row ${r.isMe ? "daily-ranking-me" : ""}`}>
                  <span className="daily-ranking-place">{r.solved ? `${i + 1}.º` : "—"}</span>
                  <Link to={r.isMe ? "/profile" : `/user/${r.user.id}`} className="daily-ranking-user">
                    <span aria-hidden="true">{getAvatarEmoji(r.user.avatar)}</span> {r.user.username}
                  </Link>
                  <span className="daily-ranking-squares">{dailySquares(r.marks)}</span>
                  <span className="daily-ranking-score">{dailyScoreText(r)}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </>
  );
}

function ShareResult({ text }) {
  const [feedback, setFeedback] = useState(null);
  const [showManual, setShowManual] = useState(false);
  const timer = useRef(null);
  const full = `${text}\n${window.location.origin}/daily`;

  useEffect(() => () => clearTimeout(timer.current), []);

  const handleShare = async () => {
    const data = { title: "Oído Musical", text: full };
    if (canUseNativeShare(data)) {
      try {
        await navigator.share(data);
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    try {
      await copyToClipboard(full);
      setShowManual(false);
      setFeedback("¡Resultado copiado!");
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setFeedback(null), SHARE_FEEDBACK_MS);
    } catch {
      setShowManual(true);
    }
  };

  return (
    <div className="daily-share">
      <p className="daily-share-text">{text}</p>
      <button type="button" className="btn-save" onClick={handleShare}>Compartir resultado</button>
      <p className={feedback ? "profile-success" : "sr-only"} role="status">{feedback || ""}</p>
      {showManual && (
        <textarea
          className="publish-comment"
          aria-label="Resultado para copiar"
          value={full}
          readOnly
          rows={2}
          onFocus={(e) => e.target.select()}
        />
      )}
    </div>
  );
}

export default function Daily() {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [progress, setProgress] = useState(0);
  const [ranking, setRanking] = useState(null);
  const [rankingError, setRankingError] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [publishState, setPublishState] = useState(null); // "published" | "dismissed"

  const audioRef = useRef(null);
  const clipRef = useRef({ key: null, url: null });
  const titleRef = useRef(null);
  const publishDoneRef = useRef(null);
  const resultRef = useRef(null);
  const retriedRef = useRef(false);
  const justFinishedRef = useRef(false); // the answer that ended it unmounts the input

  const stopAudio = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
    setProgress(0);
  }, []);

  const loadRanking = useCallback(() => {
    return getDailyRanking()
      .then((r) => {
        setRanking(r);
        setRankingError(null);
        return true;
      })
      .catch((err) => {
        setRankingError(err.message);
        return false;
      });
  }, []);

  const loadToday = useCallback(() => {
    return getDailyToday().then(setState).catch((err) => setError(err.message));
  }, []);

  const handleRetry = () => {
    if (retrying) return;
    retriedRef.current = true;
    setRetrying(true);
    setError(null);
    loadToday().finally(() => setRetrying(false));
  };

  useEffect(() => {
    if (state && retriedRef.current) {
      retriedRef.current = false;
      titleRef.current?.focus();
    }
  }, [state]);

  useEffect(() => {
    if (state?.finished && justFinishedRef.current) {
      justFinishedRef.current = false;
      resultRef.current?.focus();
    }
  }, [state]);

  useEffect(() => {
    if (publishState === "published") publishDoneRef.current?.focus();
    else if (publishState === "dismissed") resultRef.current?.focus();
  }, [publishState]);

  useEffect(() => {
    loadToday();
    loadRanking();
    return () => {
      audioRef.current?.pause();
      if (clipRef.current.url) URL.revokeObjectURL(clipRef.current.url);
    };
  }, [loadToday, loadRanking]);

  const clipKey = state ? `${state.day}-${state.finished ? "full" : state.attempts}` : null;
  const unlocked = state ? state.unlockedSeconds ?? state.steps[state.steps.length - 1] : 0;

  const handlePlay = async () => {
    if (playing) {
      stopAudio();
      return;
    }
    setError(null);
    if (clipRef.current.key !== clipKey) {
      setLoadingAudio(true);
      try {
        const blob = await getDailyAudio(state.day);
        if (clipRef.current.url) URL.revokeObjectURL(clipRef.current.url);
        clipRef.current = { key: clipKey, url: URL.createObjectURL(blob) };
      } catch (err) {
        setError(err.message);
        return;
      } finally {
        setLoadingAudio(false);
      }
    }
    if (!audioRef.current) audioRef.current = new Audio();
    const audio = audioRef.current;
    const limit = state.finished ? Infinity : unlocked;
    audio.src = clipRef.current.url;
    audio.ontimeupdate = () => {
      setProgress(Math.min(audio.currentTime, limit));
      if (audio.currentTime >= limit) stopAudio();
    };
    audio.onended = stopAudio;
    try {
      await audio.play();
      setPlaying(true);
    } catch {
      setError("No se pudo reproducir el audio. Probá de nuevo.");
    }
  };

  const applyAnswer = (next, message) => {
    stopAudio();
    if (next.finished) justFinishedRef.current = true;
    setState(next);
    setFeedback(message);
    announceAchievements(next.achievements);
    if (next.finished) loadRanking();
  };

  const handlePick = async (track) => {
    setBusy(true);
    setError(null);
    try {
      const next = await guessDaily(state.day, track.id);
      applyAnswer(
        next,
        next.correct
          ? null
          : `No era «${next.guess?.title}» de ${next.guess?.artist}.${next.finished ? "" : ` Ahora tenés ${next.unlockedSeconds}s.`}`
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSkip = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await skipDaily(state.day);
      applyAnswer(next, next.finished ? null : `Salteaste. Ahora tenés ${next.unlockedSeconds}s.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return (
      <div className="daily-page">
        <div className="daily-card">
          <p className={error ? "status error" : "sr-only"} role="alert">{error || ""}</p>
          {!error && <p className="status loading">Cargando el desafío...</p>}
          {(error || retrying) && (
            <button type="button" className="btn-save" onClick={handleRetry}>Reintentar</button>
          )}
        </div>
      </div>
    );
  }

  const nextStep = state.steps[Math.min(state.attempts + 1, state.steps.length - 1)];
  const lastAttempt = state.attempts >= state.steps.length - 1;
  const resultHeadline = state.solved ? `¡La sacaste en ${state.secondsUsed}s!` : "Esta vez no la sacaste";

  return (
    <div className="daily-page">
      <div className="daily-card">
        <Link to="/" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver
        </Link>
        <h1 className="daily-title" ref={titleRef} tabIndex={-1}>
          <span aria-hidden="true">🎵</span> Desafío del día #{state.number}
        </h1>
        <p className="daily-hint">
          Una canción para todos. Arrancás con 1 segundo; cada error o salteo te da más: 1s, 2s, 4s, 8s y 16s.
        </p>

        <ClipBar steps={state.steps} unlocked={unlocked} progress={progress} />
        <button
          type="button"
          className="btn btn-record daily-play"
          onClick={handlePlay}
          disabled={loadingAudio || busy}
        >
          {loadingAudio
            ? "Cargando..."
            : playing
              ? "⏹ Parar"
              : state.finished
                ? "▶ Escuchar la canción"
                : `▶ Escuchar ${unlocked}s`}
        </button>

        <Attempts marks={state.marks} max={state.steps.length} />

        <p className={feedback ? "daily-feedback" : "sr-only"} aria-hidden={feedback ? "true" : undefined}>{feedback || ""}</p>
        <p role="status" className="sr-only">
          {feedback || ""}
        </p>
        <p className={error ? "status error" : "sr-only"} role="alert">{error || ""}</p>

        {!state.finished && (
          <>
            <AnswerInput
              key={state.attempts}
              onPick={handlePick}
              humEnabled={false}
              busy={busy}
              busyText="Revisando tu respuesta..."
            />
            <button type="button" className="btn-publish-cancel daily-skip" onClick={handleSkip} disabled={busy}>
              {lastAttempt ? "Me rindo" : `Saltar (+${nextStep - unlocked}s)`}
            </button>
          </>
        )}

        {state.finished && (
          <div className="daily-result">
            <p className="game-result-headline" ref={resultRef} tabIndex={-1}>
              {resultHeadline}
            </p>
            {state.song && (
              <div className="post-song">
                {state.song.cover ? (
                  <img className="post-cover" src={state.song.cover} alt="" />
                ) : (
                  <span className="post-cover post-cover-empty" aria-hidden="true">🎵</span>
                )}
                <div className="post-song-info">
                  <span className="song-title">{state.song.title}</span>
                  <span className="song-artist">{state.song.artist}</span>
                </div>
              </div>
            )}
            <ShareResult text={state.share} />
            {!state.posted && !publishState && (
              <PublishPrompt
                question="¿Querés publicar tu resultado? Tus amigos no ven la canción hasta que jueguen."
                placeholder="¿Cómo te fue?"
                onPublish={(comment) => publishDailyResult(state.resultId, comment)}
                onDone={(published) => setPublishState(published ? "published" : "dismissed")}
              />
            )}
            {publishState === "published" && (
              <p className="publish-done" ref={publishDoneRef} tabIndex={-1}>Publicado para tus amigos</p>
            )}
            <p className="daily-hint">Mañana hay una canción nueva.</p>
          </div>
        )}

        <Ranking ranking={ranking} error={rankingError} onRetry={loadRanking} />
      </div>
    </div>
  );
}
