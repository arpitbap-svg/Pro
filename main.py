import asyncio
import os
import re
from contextlib import asynccontextmanager
from typing import AsyncIterator

import aiohttp
import edge_tts
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, StreamingResponse
from pydantic import BaseModel

# Configurable via Render Environment Variables
DEFAULT_FEMALE_HI = os.getenv("FEMALE_HI_VOICE", "hi-IN-SwaraNeural")
DEFAULT_FEMALE_EN = os.getenv("FEMALE_EN_VOICE", "en-IN-NeerjaNeural")
DEFAULT_MALE_HI = os.getenv("MALE_HI_VOICE", "hi-IN-MadhurNeural")
DEFAULT_MALE_EN = os.getenv("MALE_EN_VOICE", "en-IN-PrabhatNeural")

SHARED_CONNECTOR: aiohttp.TCPConnector | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global SHARED_CONNECTOR
    # Persistent TCP/TLS pool + 10-min DNS cache = much faster Edge TTS requests
    SHARED_CONNECTOR = aiohttp.TCPConnector(
        limit=20,
        ttl_dns_cache=600,
        keepalive_timeout=60,
        enable_cleanup_closed=True,
    )
    try:
        yield
    finally:
        if SHARED_CONNECTOR is not None:
            await SHARED_CONNECTOR.close()
            SHARED_CONNECTOR = None


app = FastAPI(title="Nova Neural TTS Studio (Fast)", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

EMOTION_TUNING = {
    "natural":    {"female": ("+2Hz", "-4%"),  "male": ("-3Hz", "-5%")},
    "sweet":      {"female": ("+4Hz", "-6%"),  "male": ("-2Hz", "-6%")},
    "caring":     {"female": ("+3Hz", "-5%"),  "male": ("-3Hz", "-5%")},
    "flirty":     {"female": ("+4Hz", "-5%"),  "male": ("-1Hz", "-5%")},
    "excited":    {"female": ("+5Hz", "+3%"),  "male": ("+1Hz", "+4%")},
    "happy":      {"female": ("+4Hz", "+1%"),  "male": ("+0Hz", "+2%")},
    "playful":    {"female": ("+5Hz", "+2%"),  "male": ("+1Hz", "+2%")},
    "calm":       {"female": ("+0Hz", "-10%"), "male": ("-5Hz", "-10%")},
    "empathetic": {"female": ("+0Hz", "-8%"),  "male": ("-5Hz", "-8%")},
    "serious":    {"female": ("-2Hz", "-5%"),  "male": ("-6Hz", "-6%")},
    "angry":      {"female": ("+4Hz", "+5%"),  "male": ("-1Hz", "+4%")},
}

HINGLISH_MARKERS = {
    "hai", "hain", "ho", "hoon", "hu", "kya", "kaise", "main", "mein", "mera",
    "meri", "tum", "aap", "kar", "karo", "nahi", "haan", "bhai", "yaar", "bilkul",
    "theek", "namaste", "achha", "accha", "batao", "kholo", "chalo", "bahut",
}

RE_CODE = re.compile(r"```[\s\S]*?```")
RE_URL = re.compile(r"https?://\S+")
RE_MD = re.compile(r"[*_#`~>|]+")
RE_PUNCT = re.compile(r"\s*([,!?।])\s*")
RE_WS = re.compile(r"\s+")
RE_WORDS = re.compile(r"[a-z]+")
RE_SENTENCE_SPLIT = re.compile(r"(?<=[.!?।])\s+")


class TtsRequest(BaseModel):
    text: str
    gender: str = "female"
    voice: str = ""
    pitch: str = ""
    rate: str = ""
    emotion: str = "natural"
    format: str = ""
    noCache: bool = True


def clean_text_for_speech(raw: str) -> str:
    text = RE_CODE.sub(" ", raw)
    text = RE_URL.sub(" ", text)
    text = RE_MD.sub(" ", text)
    text = RE_PUNCT.sub(r"\1 ", text)
    text = RE_WS.sub(" ", text).strip()
    return text[:2000]


def is_hindi_or_hinglish(text: str) -> bool:
    if any("\u0900" <= ch <= "\u097f" for ch in text):
        return True
    return any(w in HINGLISH_MARKERS for w in RE_WORDS.findall(text.lower()))


def resolve_voice(gender: str, voice: str, cleaned_text: str) -> str:
    v = (voice or "").strip()
    if v and v.lower() != "auto":
        return v
    hindi = is_hindi_or_hinglish(cleaned_text)
    if (gender or "").strip().lower() == "male":
        return DEFAULT_MALE_HI if hindi else DEFAULT_MALE_EN
    return DEFAULT_FEMALE_HI if hindi else DEFAULT_FEMALE_EN


def resolve_prosody(gender: str, emotion: str, pitch: str, rate: str) -> tuple[str, str]:
    g = "male" if (gender or "").strip().lower() == "male" else "female"
    emo = EMOTION_TUNING.get((emotion or "").strip().lower(), EMOTION_TUNING["natural"])
    default_pitch, default_rate = emo[g]
    p = (pitch or "").strip() or default_pitch
    r = (rate or "").strip() or default_rate
    if not p.endswith("Hz"):
        p = f"{'+' if not p.startswith(('+', '-')) else ''}{p}Hz"
    if not r.endswith("%"):
        r = f"{'+' if not r.startswith(('+', '-')) else ''}{r}%"
    return p, r


def split_fast_chunks(text: str) -> list[str]:
    """Keep short text in 1 call; split longer multi-sentence text so chunk 1 starts immediately."""
    if len(text) <= 180:
        return [text]
    raw_parts = [p.strip() for p in RE_SENTENCE_SPLIT.split(text) if p.strip()]
    if len(raw_parts) <= 1:
        return [text]
    chunks: list[str] = []
    cur = ""
    for part in raw_parts:
        limit = 140 if not chunks else 260
        if not cur:
            cur = part
        elif len(cur) + 1 + len(part) <= limit:
            cur = f"{cur} {part}"
        else:
            chunks.append(cur)
            cur = part
    if cur:
        chunks.append(cur)
    return chunks[:8]


async def synthesize_chunk_bytes(text: str, voice: str, rate: str, pitch: str) -> bytes:
    comm = edge_tts.Communicate(
        text=text,
        voice=voice,
        rate=rate,
        pitch=pitch,
        connector=SHARED_CONNECTOR,
    )
    buf = bytearray()
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            buf.extend(chunk["data"])
    return bytes(buf)


async def stream_fast_audio(text: str, voice: str, rate: str, pitch: str) -> AsyncIterator[bytes]:
    chunks = split_fast_chunks(text)

    # Start prefetching chunk 2+ in parallel while chunk 1 streams its very first frames live!
    prefetch_tasks: list[asyncio.Task[bytes]] = [
        asyncio.create_task(synthesize_chunk_bytes(part, voice, rate, pitch))
        for part in chunks[1:]
    ]

    try:
        comm = edge_tts.Communicate(
            text=chunks[0],
            voice=voice,
            rate=rate,
            pitch=pitch,
            connector=SHARED_CONNECTOR,
        )
        async for item in comm.stream():
            if item["type"] == "audio":
                yield item["data"]

        for task in prefetch_tasks:
            data = await task
            if data:
                yield data
    finally:
        for task in prefetch_tasks:
            if not task.done():
                task.cancel()


@app.get("/ping")
def ping():
    return {"status": "ok", "engine": "nova-fast-stream-tts", "ram_mode": "zero-cache"}


@app.post("/api/tts")
async def post_tts(req: TtsRequest):
    cleaned = clean_text_for_speech(req.text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")
    voice = resolve_voice(req.gender, req.voice, cleaned)
    pitch, rate = resolve_prosody(req.gender, req.emotion, req.pitch, req.rate)
    return StreamingResponse(
        stream_fast_audio(cleaned, voice, rate, pitch),
        media_type="audio/mpeg",
        headers={
            "X-Voice-Used": voice,
            "Cache-Control": "no-store, no-cache, must-revalidate",
        },
    )


@app.get("/api/tts/stream")
async def get_tts_stream(
    text: str = Query(..., min_length=1),
    gender: str = Query("female"),
    voice: str = Query("auto"),
    emotion: str = Query("natural"),
    pitch: str = Query(""),
    rate: str = Query(""),
):
    cleaned = clean_text_for_speech(text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")
    resolved_voice = resolve_voice(gender, voice, cleaned)
    resolved_pitch, resolved_rate = resolve_prosody(gender, emotion, pitch, rate)
    return StreamingResponse(
        stream_fast_audio(cleaned, resolved_voice, resolved_rate, resolved_pitch),
        media_type="audio/mpeg",
        headers={
            "X-Voice-Used": resolved_voice,
            "Cache-Control": "no-store, no-cache, must-revalidate",
        },
    )


HTML_PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Nova Neural TTS Studio</title>
<style>
  :root { --bg:#081018; --card:#101b27; --border:#1f3347; --accent:#22d3ee; --text:#f1f5f9; --muted:#94a3b8; }
  * { box-sizing:border-box; font-family:system-ui,-apple-system,sans-serif; }
  body { margin:0; background:var(--bg); color:var(--text); padding:20px 14px 48px; }
  .wrap { max-width:680px; margin:0 auto; }
  h1 { font-size:1.35rem; margin:0 0 4px; color:var(--accent); }
  p.sub { margin:0 0 18px; color:var(--muted); font-size:.9rem; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:16px; padding:16px; margin-bottom:16px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:12px; }
  .seg { flex:1; min-width:120px; padding:10px; border-radius:12px; border:1px solid var(--border); background:#0b141e; color:var(--text); cursor:pointer; font-weight:600; }
  .seg.active { border-color:var(--accent); background:#112a3a; color:var(--accent); }
  select, textarea, input[type=range] { width:100%; background:#0b141e; color:var(--text); border:1px solid var(--border); border-radius:12px; padding:10px; font-size:.95rem; }
  textarea { min-height:110px; resize:vertical; margin-bottom:12px; }
  label { display:block; font-size:.82rem; color:var(--muted); margin:8px 0 4px; }
  .btn { flex:1; padding:12px 16px; border:none; border-radius:12px; font-weight:700; cursor:pointer; font-size:.95rem; }
  .btn-primary { background:var(--accent); color:#04121b; }
  .btn-ghost { background:#0b141e; color:var(--text); border:1px solid var(--border); }
  audio { width:100%; margin-top:12px; }
  .status { font-size:.85rem; color:var(--accent); margin-top:8px; min-height:1.2em; }
  .hist-item { border-top:1px solid var(--border); padding:12px 0; }
  .hist-text { font-size:.92rem; margin-bottom:8px; line-height:1.4; }
  .hist-meta { font-size:.75rem; color:var(--muted); margin-bottom:8px; }
  .mini { padding:7px 12px; font-size:.82rem; border-radius:9px; border:1px solid var(--border); background:#0b141e; color:var(--text); cursor:pointer; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Nova Neural TTS Studio</h1>
  <p class="sub">Ultra-Fast Live Streaming · Expressive Emotions · Zero-RAM Cache</p>

  <div class="card">
    <div class="row">
      <button id="btnFemale" class="seg active" onclick="setGender('female')">Ladki / Female</button>
      <button id="btnMale" class="seg" onclick="setGender('male')">Ladka / Male</button>
    </div>

    <div class="row">
      <div style="flex:1;min-width:150px">
        <label>Voice</label>
        <select id="voice">
          <option value="auto">Auto (Hindi / English)</option>
          <option value="hi-IN-SwaraNeural">Swara (Hindi Female)</option>
          <option value="en-IN-NeerjaNeural">Neerja (English Female)</option>
          <option value="hi-IN-MadhurNeural">Madhur (Hindi Male)</option>
          <option value="en-IN-PrabhatNeural">Prabhat (English Male)</option>
        </select>
      </div>
      <div style="flex:1;min-width:150px">
        <label>Emotion Style</label>
        <select id="emotion" onchange="applyEmotionDefaults()">
          <option value="natural">Natural Expressive</option>
          <option value="sweet">Sweet &amp; Caring</option>
          <option value="excited">Excited &amp; Energetic</option>
          <option value="calm">Calm &amp; Soft</option>
          <option value="serious">Deep &amp; Confident</option>
        </select>
      </div>
    </div>

    <div class="row">
      <div style="flex:1">
        <label>Pitch: <span id="pitchVal">+2Hz</span></label>
        <input id="pitch" type="range" min="-10" max="10" value="2" oninput="syncSliders()" />
      </div>
      <div style="flex:1">
        <label>Speed / Rate: <span id="rateVal">-4%</span></label>
        <input id="rate" type="range" min="-25" max="25" value="-4" oninput="syncSliders()" />
      </div>
    </div>

    <label>Text (Hindi / Hinglish / English)</label>
    <textarea id="txt">Namaste Arpit! Ab meri voice bilkul fast, smooth aur emotion ke saath bol rahi hai na?</textarea>

    <div class="row">
      <button class="btn btn-primary" onclick="generateAndPlay()">Instant Stream &amp; Play</button>
      <button class="btn btn-ghost" onclick="downloadFresh()">Download MP3</button>
      <button class="btn btn-ghost" style="flex:0 0 auto" onclick="copyText(document.getElementById('txt').value)">Copy</button>
    </div>
    <div id="status" class="status"></div>
    <audio id="player" controls></audio>
  </div>

  <div class="card">
    <div class="row" style="align-items:center;justify-content:space-between;margin-bottom:6px">
      <strong>History Log</strong>
      <button class="mini" onclick="clearHistory()">Clear</button>
    </div>
    <div id="history"></div>
  </div>
</div>

<script>
let gender = "female";
const PRESETS = {
  natural: { female:[2,-4],  male:[-3,-5] },
  sweet:   { female:[4,-6],  male:[-2,-6] },
  excited: { female:[5,3],   male:[1,4]   },
  calm:    { female:[0,-10], male:[-5,-10]},
  serious: { female:[-2,-5], male:[-6,-6] }
};

function setGender(g) {
  gender = g;
  document.getElementById("btnFemale").classList.toggle("active", g === "female");
  document.getElementById("btnMale").classList.toggle("active", g === "male");
  applyEmotionDefaults();
}

function applyEmotionDefaults() {
  const emo = document.getElementById("emotion").value;
  const [p, r] = PRESETS[emo][gender];
  document.getElementById("pitch").value = p;
  document.getElementById("rate").value = r;
  syncSliders();
}

function syncSliders() {
  const p = Number(document.getElementById("pitch").value);
  const r = Number(document.getElementById("rate").value);
  document.getElementById("pitchVal").textContent = (p >= 0 ? "+" : "") + p + "Hz";
  document.getElementById("rateVal").textContent = (r >= 0 ? "+" : "") + r + "%";
}

function currentPayload() {
  const p = Number(document.getElementById("pitch").value);
  const r = Number(document.getElementById("rate").value);
  return {
    text: document.getElementById("txt").value.trim(),
    gender,
    voice: document.getElementById("voice").value,
    emotion: document.getElementById("emotion").value,
    pitch: (p >= 0 ? "+" : "") + p + "Hz",
    rate: (r >= 0 ? "+" : "") + r + "%"
  };
}

function generateAndPlay(customPayload = null) {
  const status = document.getElementById("status");
  const payload = customPayload || currentPayload();
  if (!payload.text) return;

  const t0 = performance.now();
  const qs = new URLSearchParams({
    text: payload.text,
    gender: payload.gender,
    voice: payload.voice,
    emotion: payload.emotion,
    pitch: payload.pitch,
    rate: payload.rate,
    _t: String(Date.now())
  });

  const player = document.getElementById("player");
  status.textContent = "Starting instant live stream...";
  player.onplaying = () => {
    const ms = Math.round(performance.now() - t0);
    status.textContent = `Playing live in ${ms}ms · ${payload.voice} · RAM auto-free`;
  };
  player.onended = () => {
    player.removeAttribute("src");
    player.load();
  };
  player.onerror = () => {
    status.textContent = "Stream error — please retry.";
  };

  // Direct progressive stream: starts speaking on the VERY first audio chunk!
  player.src = "/api/tts/stream?" + qs.toString();
  player.play().catch(e => { status.textContent = "Error: " + e.message; });

  if (!customPayload) saveHistory({ ...payload, time: new Date().toLocaleTimeString() });
}

async function downloadFresh() {
  const status = document.getElementById("status");
  const payload = currentPayload();
  if (!payload.text) return;
  status.textContent = "Preparing MP3 download...";
  try {
    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nova_voice.mp3";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    status.textContent = "MP3 downloaded & RAM freed!";
  } catch (e) {
    status.textContent = "Error: " + e.message;
  }
}

function copyText(t) {
  navigator.clipboard.writeText(t);
  document.getElementById("status").textContent = "Copied!";
}

function getHistory() { return JSON.parse(localStorage.getItem("nova_tts_hist") || "[]"); }
function saveHistory(item) {
  const list = [item, ...getHistory()];
  localStorage.setItem("nova_tts_hist", JSON.stringify(list));
  renderHistory();
}
function clearHistory() { localStorage.removeItem("nova_tts_hist"); renderHistory(); }

function renderHistory() {
  const el = document.getElementById("history");
  const list = getHistory();
  if (!list.length) { el.innerHTML = '<div style="color:#94a3b8;font-size:.85rem">Abhi koi history nahi hai.</div>'; return; }
  el.innerHTML = list.map((it, i) => `
    <div class="hist-item">
      <div class="hist-meta">${it.voice} · ${it.gender} · ${it.pitch} · ${it.rate} · ${it.time}</div>
      <div class="hist-text">${it.text.replace(/</g,"&lt;")}</div>
      <div class="row" style="margin:0">
        <button class="mini" onclick='playHist(${i})'>Play</button>
        <button class="mini" onclick='copyHist(${i})'>One-Tap Copy</button>
      </div>
    </div>
  `).join("");
}
function playHist(i) { generateAndPlay(getHistory()[i]); }
function copyHist(i) { copyText(getHistory()[i].text); }
renderHistory();
</script>
</body>
</html>"""


@app.get("/", response_class=HTMLResponse)
def home():
    return HTML_PAGE
