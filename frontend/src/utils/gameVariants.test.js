import { describe, it, expect } from "vitest";
import {
  VARIANTS,
  SOLO_VARIANTS,
  variantById,
  decadeLabel,
  answerPrompt,
  guessText,
  answerPayload,
  previewSrc,
} from "./gameVariants";

describe("variantById", () => {
  it("finds a variant by id", () => {
    expect(variantById("decade").label).toBe("¿De qué década?");
  });

  it("falls back to the normal variant for unknown or missing ids", () => {
    expect(variantById("nope")).toBe(VARIANTS[0]);
    expect(variantById(undefined).id).toBe("normal");
  });
});

describe("SOLO_VARIANTS", () => {
  it("leaves out the rooms-only variants", () => {
    const ids = SOLO_VARIANTS.map((v) => v.id);
    expect(ids).toEqual(["normal", "intro", "artist", "decade"]);
    expect(ids).not.toContain("sudden_death");
    expect(ids).not.toContain("hum_it");
  });
});

describe("decadeLabel", () => {
  it("uses two digits before 2000 and four from 2000 on", () => {
    expect(decadeLabel(1970)).toBe("70s");
    expect(decadeLabel(1990)).toBe("90s");
    expect(decadeLabel(2000)).toBe("2000s");
    expect(decadeLabel(2020)).toBe("2020s");
  });
});

describe("answerPrompt", () => {
  it("asks the question that matches the variant", () => {
    expect(answerPrompt("artist")).toBe("¿Quién canta?");
    expect(answerPrompt("decade")).toBe("¿De qué década es?");
    expect(answerPrompt("normal")).toBe("¿Qué canción es?");
    expect(answerPrompt("intro")).toBe("¿Qué canción es?");
  });
});

describe("guessText", () => {
  it("describes each kind of guess", () => {
    expect(guessText({ decade: 1980 })).toBe("los 80s");
    expect(guessText({ title: "Song", artist: "Band" })).toBe("Song — Band");
    expect(guessText({ artist: "Band" })).toBe("Band");
  });

  it("returns null when there is nothing to show", () => {
    expect(guessText(null)).toBeNull();
    expect(guessText(undefined)).toBeNull();
    expect(guessText({})).toBeNull();
  });
});

describe("answerPayload", () => {
  it("sends the field the server expects for each variant", () => {
    expect(answerPayload("decade", 1990)).toEqual({ decade: 1990 });
    expect(answerPayload("artist", { id: 7, name: "X" })).toEqual({ artistId: 7 });
    expect(answerPayload("normal", { id: 42, title: "Y" })).toEqual({ trackId: 42 });
    expect(answerPayload("intro", { id: 43 })).toEqual({ trackId: 43 });
  });
});

describe("previewSrc", () => {
  it("prefixes API paths with the API URL", () => {
    expect(previewSrc("/game/intro-clip?k=abc")).toBe("http://localhost:8000/game/intro-clip?k=abc");
  });

  it("leaves absolute URLs and empty values untouched", () => {
    const deezer = "https://cdns-preview.dzcdn.net/stream/x.mp3";
    expect(previewSrc(deezer)).toBe(deezer);
    expect(previewSrc(null)).toBeNull();
    expect(previewSrc("")).toBe("");
  });
});
