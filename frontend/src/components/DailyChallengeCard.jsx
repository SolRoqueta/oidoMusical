import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { getDailyToday, dailySquares } from "../utils/daily";

// Home entry point to the Desafío del día (#78): how today's went, or an invitation to play.
export default function DailyChallengeCard() {
  const [today, setToday] = useState(null);

  useEffect(() => {
    getDailyToday().then(setToday).catch(() => {});
  }, []);

  const status = !today
    ? "Una canción por día, la misma para todos. ¿Cuántos segundos necesitás?"
    : today.finished
      ? `Ya jugaste el #${today.number}: ${dailySquares(today.marks)} ${today.solved ? `(${today.secondsUsed}s)` : ""}`
      : today.attempts > 0
        ? `Seguí con el #${today.number}: vas por ${today.unlockedSeconds}s`
        : `El #${today.number} te está esperando`;

  return (
    <Link to="/daily" className="daily-home-card">
      <span className="daily-home-icon" aria-hidden="true">🎵</span>
      <span className="daily-home-text">
        <span className="daily-home-title">Desafío del día</span>
        <span className="daily-home-status">{status}</span>
      </span>
      <span className="daily-home-cta">{today?.finished ? "Ver ranking" : "Jugar"}</span>
    </Link>
  );
}
