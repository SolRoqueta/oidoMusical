// Seconds left, as text next to a countdown bar: the bar alone isn't enough for
// screen readers or a quick glance. role="timer" isn't announced on every tick.
export default function ThinkTimer({ percent, paused = false, totalMs = 30000 }) {
  const seconds = Math.max(Math.ceil((percent / 100) * (totalMs / 1000)), 0);
  return (
    <p className={`game-timer-text${seconds <= 5 && !paused ? " urgent" : ""}`} role="timer" aria-live="off">
      {paused ? `Reloj en pausa · ${seconds} s` : `${seconds} s para responder`}
    </p>
  );
}
