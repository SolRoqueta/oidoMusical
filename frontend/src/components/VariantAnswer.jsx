import AnswerInput from "./AnswerInput";
import { DECADES, decadeLabel } from "../utils/gameVariants";

// Answer box for the game variant (#80): decade buttons, artist search, or the
// usual song search / hum. onPick gets the decade (a number) or the suggestion.
export default function VariantAnswer({ variant, onPick, onHum, humEnabled, busy, busyText }) {
  if (variant === "decade") {
    return (
      <div className="answer-box">
        <div className="variant-decades" role="group" aria-label="Década">
          {DECADES.map((d) => (
            // aria-disabled (not disabled) so the pressed decade keeps the focus while it's checked
            <button
              key={d}
              type="button"
              className="btn variant-decade-btn"
              onClick={() => { if (!busy) onPick(d); }}
              aria-disabled={busy ? "true" : undefined}
            >
              {decadeLabel(d)}
            </button>
          ))}
        </div>
        <div role="status" className={busy ? undefined : "sr-only"}>
          {busy && <p className="answer-hint answer-busy">{busyText}</p>}
        </div>
      </div>
    );
  }
  return (
    <AnswerInput
      onPick={onPick}
      onHum={onHum}
      humEnabled={humEnabled}
      busy={busy}
      busyText={busyText}
      kind={variant === "artist" ? "artist" : "track"}
    />
  );
}
