import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AnswerInput from "./AnswerInput";
import { TOO_SHORT_TEXT } from "../utils/recording";

const TRACKS = [
  { id: 1, title: "Bohemian Rhapsody", artist: "Queen", cover: "c1.jpg" },
  { id: 2, title: "Bohemian Like You", artist: "The Dandy Warhols", cover: "c2.jpg" },
];

function searchResponse(results) {
  return { ok: true, status: 200, json: () => Promise.resolve({ results }) };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

describe("AnswerInput: typed answer", () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(searchResponse(TRACKS));
    vi.stubGlobal("fetch", fetchMock);
  });

  it("focuses the box and doesn't search for fewer than 2 characters", async () => {
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    const input = screen.getByRole("combobox", { name: "Nombre de la canción" });
    expect(input).toHaveFocus();
    await user.type(input, "b");
    await new Promise((r) => setTimeout(r, 400));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("debounces typing into a single authenticated search", async () => {
    localStorage.setItem("oidoMusical_token", "tok");
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    await user.type(screen.getByRole("combobox"), "bohe mian");
    expect(await screen.findAllByRole("option")).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/game/search?q=bohe%20mian");
    expect(opts.headers).toEqual({ Authorization: "Bearer tok" });
    expect(screen.getByRole("combobox")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("status")).toHaveTextContent("2 canciones encontradas");
  });

  it("searches artists for the artist variant", async () => {
    fetchMock.mockResolvedValue(searchResponse([{ id: 9, name: "Queen", picture: "p.jpg" }]));
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<AnswerInput onPick={onPick} kind="artist" />);
    await user.type(screen.getByRole("combobox", { name: "Nombre del artista" }), "que");
    await user.click(await screen.findByRole("option", { name: "Queen" }));
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8000/game/search?q=que&kind=artist");
    expect(onPick).toHaveBeenCalledWith({ id: 9, name: "Queen", picture: "p.jpg" });
  });

  it("picks a suggestion with the keyboard (ArrowDown/ArrowUp wrap, Enter picks)", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<AnswerInput onPick={onPick} />);
    const input = screen.getByRole("combobox");
    await user.type(input, "bohemian");
    const options = await screen.findAllByRole("option");
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await user.keyboard("{ArrowDown}");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(scroll.mock.contexts.at(-1)).toBe(options[0]); // keeps the active one visible
    expect(input).toHaveAttribute("aria-activedescendant", options[0].id);
    await user.keyboard("{ArrowDown}{ArrowDown}"); // wraps back to the first
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowUp}"); // wraps to the last
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    expect(onPick).toHaveBeenCalledWith(TRACKS[1]);
  });

  it("Enter without an active suggestion picks nothing", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<AnswerInput onPick={onPick} />);
    await user.type(screen.getByRole("combobox"), "bohemian");
    await screen.findAllByRole("option");
    await user.keyboard("{Enter}");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("Escape closes the list first, then clears the text", async () => {
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    const input = screen.getByRole("combobox");
    await user.type(input, "bohemian");
    await screen.findAllByRole("option");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(input).toHaveValue("bohemian");
    expect(input).toHaveAttribute("aria-expanded", "false");
    await user.keyboard("{Escape}");
    expect(input).toHaveValue("");
  });

  it("shows an error when the search fails", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) });
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    await user.type(screen.getByRole("combobox"), "bohemian");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No se pudo buscar. Probá de nuevo."));
    expect(screen.getByRole("combobox")).toHaveAccessibleDescription("No se pudo buscar. Probá de nuevo.");
  });

  it("says so when nothing matches", async () => {
    fetchMock.mockResolvedValue(searchResponse([]));
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    await user.type(screen.getByRole("combobox"), "zzzz");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("No encontramos canciones con ese nombre"));
  });

  it("ignores a slow, stale response that arrives after a newer one", async () => {
    const first = deferred();
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => Promise.resolve(searchResponse([TRACKS[1]])));
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} />);
    const input = screen.getByRole("combobox");
    await user.type(input, "boh");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await user.type(input, "emian like");
    expect(await screen.findByRole("option", { name: /Bohemian Like You/ })).toBeInTheDocument();
    first.resolve(searchResponse([TRACKS[0]]));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /Bohemian Rhapsody/ })).not.toBeInTheDocument();
  });

  it("does not pick while busy", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const { rerender } = render(<AnswerInput onPick={onPick} />);
    await user.type(screen.getByRole("combobox"), "bohemian");
    await screen.findAllByRole("option");
    rerender(<AnswerInput onPick={onPick} busy busyText="Comprobando…" />);
    expect(screen.getByRole("combobox")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Comprobando…");
    expect(screen.getAllByRole("option")[0]).toBeDisabled();
    expect(onPick).not.toHaveBeenCalled();
  });
});

// Fake MediaRecorder: stop() emits one chunk of data, then fires onstop.
class FakeRecorder {
  static instances = [];
  static isTypeSupported = (t) => t === "audio/webm";
  constructor(stream, opts) {
    this.stream = stream;
    this.mimeType = opts?.mimeType || "";
    this.state = "inactive";
    FakeRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["hum"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

describe("AnswerInput: hummed answer", () => {
  let now;
  let track;
  let getUserMedia;

  beforeEach(() => {
    FakeRecorder.instances = [];
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    track = { stop: vi.fn() };
    getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    delete navigator.mediaDevices;
  });

  it("records and sends the hum with a matching file name", async () => {
    const user = userEvent.setup();
    const onHum = vi.fn();
    const onRecordingChange = vi.fn();
    render(<AnswerInput onPick={vi.fn()} onHum={onHum} humEnabled onRecordingChange={onRecordingChange} />);
    await user.click(screen.getByRole("button", { name: /Tararear/ }));
    const stopBtn = await screen.findByRole("button", { name: "Listo, enviar tarareo (detener grabación)" });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(onRecordingChange).toHaveBeenLastCalledWith(true);
    // The text box is locked while recording
    expect(screen.getByRole("combobox")).toBeDisabled();
    now += 5000;
    await user.click(stopBtn);
    expect(onHum).toHaveBeenCalledTimes(1);
    const [blob, filename] = onHum.mock.calls[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBeGreaterThan(0);
    expect(filename).toBe("tarareo.webm");
    expect(onRecordingChange).toHaveBeenLastCalledWith(false);
    expect(track.stop).toHaveBeenCalled(); // mic released
  });

  it("rejects recordings that are too short", async () => {
    const user = userEvent.setup();
    const onHum = vi.fn();
    render(<AnswerInput onPick={vi.fn()} onHum={onHum} humEnabled />);
    await user.click(screen.getByRole("button", { name: /Tararear/ }));
    now += 1000;
    await user.click(await screen.findByRole("button", { name: /Listo, enviar tarareo/ }));
    expect(onHum).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert").some((el) => el.textContent === TOO_SHORT_TEXT)).toBe(true);
  });

  it("explains a denied microphone", async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} onHum={vi.fn()} humEnabled />);
    await user.click(screen.getByRole("button", { name: /Tararear/ }));
    expect(
      await screen.findByText("No se pudo acceder al micrófono. Revisá los permisos del navegador.", { selector: "p" })
    ).toBeInTheDocument();
    expect(FakeRecorder.instances).toHaveLength(0);
  });

  it("says when the browser can't record", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    const user = userEvent.setup();
    render(<AnswerInput onPick={vi.fn()} onHum={vi.fn()} humEnabled humOnly />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument(); // humOnly: no text box
    await user.click(screen.getByRole("button", { name: /Tararear/ }));
    expect(await screen.findByText("Tu navegador no soporta la grabación de audio.", { selector: "p" })).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("releases the mic and drops the recording when unmounted mid-recording", async () => {
    const user = userEvent.setup();
    const onHum = vi.fn();
    const { unmount } = render(<AnswerInput onPick={vi.fn()} onHum={onHum} humEnabled />);
    await user.click(screen.getByRole("button", { name: /Tararear/ }));
    await screen.findByRole("button", { name: /Listo, enviar tarareo/ });
    now += 5000;
    unmount();
    expect(FakeRecorder.instances[0].state).toBe("inactive");
    expect(track.stop).toHaveBeenCalled();
    expect(onHum).not.toHaveBeenCalled();
  });
});
