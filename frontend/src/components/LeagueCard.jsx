import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { getLeague, countdownText, pointsText } from "../utils/league";

// Home entry point to the Liga semanal (#85): the user's place this week.
export default function LeagueCard() {
  const [league, setLeague] = useState(null);

  useEffect(() => {
    getLeague().then(setLeague).catch(() => {});
  }, []);

  const status = !league
    ? "Sumá puntos jugando y competí con tus amigos cada semana"
    : league.table.length < 2
      ? "Sumá amigos para competir en la liga de la semana"
      : `Vas ${league.me.place}.º con ${pointsText(league.me.points)} · cierra en ${countdownText(league.closesAt)}`;

  return (
    <Link to="/league" className="daily-home-card">
      <span className="daily-home-icon" aria-hidden="true">🎶</span>
      <span className="daily-home-text">
        <span className="daily-home-title">Liga semanal</span>
        <span className="daily-home-status">{status}</span>
      </span>
      <span className="daily-home-cta">Ver tabla</span>
    </Link>
  );
}
