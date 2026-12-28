// Keep in sync with VALID_AVATARS in backend/auth.py. Music-only: no animals.
export const AVATARS = [
  { id: "default", emoji: "🎶", label: "Notas musicales" },
  { id: "music", emoji: "🎵", label: "Nota musical" },
  { id: "headphones", emoji: "🎧", label: "Auriculares" },
  { id: "guitar", emoji: "🎸", label: "Guitarra" },
  { id: "piano", emoji: "🎹", label: "Piano" },
  { id: "drum", emoji: "🥁", label: "Batería" },
  { id: "microphone", emoji: "🎤", label: "Micrófono" },
  { id: "saxophone", emoji: "🎷", label: "Saxofón" },
  { id: "trumpet", emoji: "🎺", label: "Trompeta" },
  { id: "violin", emoji: "🎻", label: "Violín" },
  { id: "score", emoji: "🎼", label: "Partitura" },
  { id: "radio", emoji: "📻", label: "Radio" },
  { id: "accordion", emoji: "🪗", label: "Acordeón" },
];

const DEFAULT_AVATAR_EMOJI = AVATARS[0].emoji;

export function getAvatarEmoji(avatarId) {
  return AVATARS.find((a) => a.id === avatarId)?.emoji || DEFAULT_AVATAR_EMOJI;
}
