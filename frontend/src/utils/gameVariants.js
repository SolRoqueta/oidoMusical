// Game variants (#80). The server validates answers and enforces the round
// length; `rule` is the line added to the lobby rules.
export const VARIANTS = [
  {
    id: "normal",
    emoji: "🎵",
    label: "Normal",
    description: "Adiviná la canción con 30 segundos de música.",
  },
  {
    id: "intro",
    emoji: "🎺",
    label: "Solo la intro",
    description: "Suenan solo los primeros 3 segundos.",
    rule: "Solo la intro: suenan los primeros 3 segundos y después hay silencio. Tenés 15 segundos para apretar PARAR.",
  },
  {
    id: "artist",
    emoji: "🎤",
    label: "¿Quién canta?",
    description: "Adiviná el artista, no la canción.",
    rule: "¿Quién canta?: tenés que adivinar el artista. Escribí su nombre y elegilo entre las sugerencias (no se puede tararear).",
  },
  {
    id: "decade",
    emoji: "📻",
    label: "¿De qué década?",
    description: "Adiviná de qué década es la canción.",
    rule: "¿De qué década?: elegí la década en que salió la canción, de los 70 a los 2020 (no se puede tararear).",
  },
  {
    id: "sudden_death",
    emoji: "🥁",
    label: "Muerte súbita",
    description: "El que falla queda afuera. Gana el último en pie.",
    rule: "Muerte súbita: si te equivocás, se te acaba el tiempo o te rendís, quedás afuera de la partida y mirás al resto. Gana el último en pie.",
    roomsOnly: true,
  },
  {
    id: "hum_it",
    emoji: "🎙️",
    label: "Tarareala vos",
    description: "Uno tararea la canción y los demás adivinan.",
    roomsOnly: true,
    needsHum: true,
  },
];

export const SOLO_VARIANTS = VARIANTS.filter((v) => !v.roomsOnly);

export function variantById(id) {
  return VARIANTS.find((v) => v.id === id) || VARIANTS[0];
}

export const DECADES = [1970, 1980, 1990, 2000, 2010, 2020];

export function decadeLabel(decade) {
  return decade >= 2000 ? `${decade}s` : `${String(decade).slice(2)}s`;
}

// Question shown to the player who stopped
export function answerPrompt(variant) {
  if (variant === "artist") return "¿Quién canta?";
  if (variant === "decade") return "¿De qué década es?";
  return "¿Qué canción es?";
}

// What a player answered: { title, artist } (a song), { artist } or { decade }
export function guessText(guess) {
  if (!guess) return null;
  if (guess.decade) return `los ${decadeLabel(guess.decade)}`;
  if (guess.title) return `${guess.title} — ${guess.artist}`;
  return guess.artist || null;
}

// The answer a typed/picked suggestion sends, per variant
export function answerPayload(variant, pick) {
  if (variant === "decade") return { decade: pick };
  if (variant === "artist") return { artistId: pick.id };
  return { trackId: pick.id };
}

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

// What an <audio> loads for a round's previewUrl. Before the reveal, "Solo la
// intro" gets a path of the API (/game/intro-clip?k=...) that serves only its
// first seconds (#136); the rest are Deezer URLs.
export function previewSrc(url) {
  return url && url.startsWith("/") ? `${API_URL}${url}` : url;
}
