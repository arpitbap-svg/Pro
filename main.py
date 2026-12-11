import asyncio
import os
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import AsyncIterator

import aiohttp
import edge_tts
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, StreamingResponse
from pydantic import BaseModel

# Configurable via Render Environment Variables
DEFAULT_FEMALE_HI = os.getenv("FEMALE_HI_VOICE", "hi-IN-SwaraNeural")
DEFAULT_FEMALE_EXPRESSIVE = os.getenv("FEMALE_EXPRESSIVE_VOICE", "en-IN-NeerjaExpressiveNeural")
DEFAULT_MALE_HI = os.getenv("MALE_HI_VOICE", "hi-IN-MadhurNeural")
DEFAULT_MALE_EN = os.getenv("MALE_EN_VOICE", "en-IN-PrabhatNeural")

SHARED_CONNECTOR: aiohttp.TCPConnector | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global SHARED_CONNECTOR
    SHARED_CONNECTOR = aiohttp.TCPConnector(
        limit=24,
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


app = FastAPI(title="Nova Expressive Human TTS", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Base mood offsets (pitch_hz, rate_pct, volume_pct)
BASE_MOOD_TUNING = {
    "natural":    {"female": (2, -5, 0),   "male": (-3, -5, 0)},
    "sweet":      {"female": (3, -8, -3),  "male": (-2, -7, -2)},
    "caring":     {"female": (2, -7, -3),  "male": (-3, -6, -2)},
    "flirty":     {"female": (4, -7, -2),  "male": (-1, -6, -1)},
    "excited":    {"female": (5, 3, 6),    "male": (1, 4, 6)},
    "happy":      {"female": (4, 1, 4),    "male": (0, 2, 4)},
    "playful":    {"female": (5, 2, 4),    "male": (1, 2, 4)},
    "calm":       {"female": (0, -10, -4), "male": (-5, -10, -4)},
    "empathetic": {"female": (-1, -10, -5),"male": (-5, -9, -4)},
    "serious":    {"female": (-2, -6, 2),  "male": (-6, -6, 2)},
    "angry":      {"female": (4, 5, 8),    "male": (-1, 5, 8)},
}

# Dynamic per-phrase Hindi/Hinglish/English emotion cues
SWEET_CUES = (
    "shona", "jaan", "baby", "sweetheart", "pyaar", "pyar", "love", "miss you",
    "miss kar", "sun na", "suno na", "meri jaan", "dil", "cutie", "meethi",
    "please", "plz", "arrey yaar", "acha suno", "accha suno", "khayal rakhna",
)
EXCITED_CUES = (
    "wah", "waah", "kamaal", "awesome", "amazing", "congrats", "superb",
    "sach mein", "sach me", "yay", "hurray", "shabaash", "mast", "zabardast",
    "ban gaya", "ready hai", "ho gaya", "mil gaya", "wow",
)
SOFT_DEEP_CUES = (
    "sorry", "maaf", "tension mat", "fikar mat", "udaas", "sad", "dhyan rakho",
    "bura laga", "pareshan mat", "koi baat nahi", "himmat", "thak gaye",
    "dard", "akela", "ro mat", "chinta mat", "main hoon na", "main hu na",
)
ANGRY_NAKHRA_CUES = (
    "gussa", "katti", "nakhra", "naraz", "hadd hai", "chup", "uff",
    "mat bolo", "bakwas", "chidh", "pagal ho", "zyada mat",
)
PLAYFUL_CUES = (
    "haha", "hehe", "lol", "mazaak", "buddhu", "pagal", "arre", "arrey", "ooh", "chalo na",
)

RE_CODE = re.compile(r"```[\s\S]*?```")
RE_URL = re.compile(r"https?://\S+")
RE_MD = re.compile(r"[*_#`~>|]+")
RE_WS = re.compile(r"\s+")
RE_SENTENCE = re.compile(r"(?<=[.!?।])\s+|\n+")


class TtsRequest(BaseModel):
    text: str
    gender: str = "female"
    voice: str = ""
    pitch: str = ""
    rate: str = ""
    emotion: str = "sweet"
    dynamic: bool = True
    format: str = ""
    noCache: bool = True


@dataclass
class ClausePlan:
    text: str
    pitch_hz: int
    rate_pct: int
    volume_pct: int
    mood_tag: str


def clean_text_for_speech(raw: str) -> str:
    text = RE_CODE.sub(" ", raw)
    text = RE_URL.sub(" ", text)
    text = RE_MD.sub(" ", text)
    # Keep ellipsis and natural punctuation for authentic pauses
    text = re.sub(r"\s+([,.!?।])", r"\1", text)
    text = RE_WS.sub(" ", text).strip()
    return text[:2000]


def has_devanagari(text: str) -> bool:
    return any("\u0900" <= ch <= "\u097f" for ch in text)


def resolve_voice(gender: str, voice: str, cleaned_text: str) -> str:
    v = (voice or "").strip()
    if v and v.lower() != "auto":
        return v
    is_devanagari = has_devanagari(cleaned_text)
    if (gender or "").strip().lower() == "male":
        return DEFAULT_MALE_HI if is_devanagari else DEFAULT_MALE_EN
    # For Devanagari Hindi -> Swara; for Roman Hinglish/English -> Neerja Expressive (super natural & emotional!)
    return DEFAULT_FEMALE_HI if is_devanagari else DEFAULT_FEMALE_EXPRESSIVE


def parse_int_offset(raw: str, fallback: int) -> int:
    m = re.search(r"([+-]?\d+)", raw or "")
    return int(m.group(1)) if m else fallback


def split_expressive_clauses(text: str) -> list[str]:
    """Splits text into natural human speaking clauses so each phrase gets its own dynamic pitch & speed."""
    raw_sentences = [s.strip() for s in RE_SENTENCE.split(text) if s.strip()]
    clauses: list[str] = []
    for sent in raw_sentences:
        # Split long sentences on commas / dashes so pitch rises & falls mid-sentence
        if len(sent) > 72 and ("," in sent or "—" in sent or "..." in sent):
            sub_parts = [p.strip() for p in re.split(r"(?<=,)\s+|(?<=\.\.\.)\s+|\s+—\s+", sent) if p.strip()]
            buf = ""
            for p in sub_parts:
                if not buf:
                    buf = p
                elif len(buf) + 1 + len(p) <= 78:
                    buf = f"{buf} {p}"
                else:
                    clauses.append(buf)
                    buf = p
            if buf:
                clauses.append(buf)
        else:
            clauses.append(sent)

    # Cap at 10 segments so Render stays fast and lightweight
    if len(clauses) > 10:
        merged = clauses[:9]
        merged.append(" ".join(clauses[9:]))
        return merged
    return clauses or [text]


def build_dynamic_clause_plans(
    text: str,
    gender: str,
    emotion: str,
    pitch_str: str,
    rate_str: str,
    dynamic: bool,
) -> list[ClausePlan]:
    g = "male" if (gender or "").strip().lower() == "male" else "female"
    base_p, base_r, base_v = BASE_MOOD_TUNING.get(
        (emotion or "sweet").strip().lower(),
        BASE_MOOD_TUNING["sweet"],
    )[g]
    user_p = parse_int_offset(pitch_str, base_p)
    user_r = parse_int_offset(rate_str, base_r)

    if not dynamic:
        return [
            ClausePlan(
                text=text,
                pitch_hz=max(-12, min(12, user_p)),
                rate_pct=max(-22, min(18, user_r)),
                volume_pct=base_v,
                mood_tag=emotion or "natural",
            )
        ]

    clauses = split_expressive_clauses(text)
    plans: list[ClausePlan] = []
    total = len(clauses)

    for idx, clause in enumerate(clauses):
        low = clause.lower()
        dp, dr, dv = 0, 0, 0
        tag = "warm"

        # 1. Phrase-level emotional shift (when to raise pitch vs soften/deepen pitch!)
        if any(c in low for c in ANGRY_NAKHRA_CUES):
            dp += 3; dr += 6; dv += 7; tag = "nakhra"
        elif any(c in low for c in SOFT_DEEP_CUES):
            dp -= 3; dr -= 6; dv -= 5; tag = "deep-caring"
        elif any(c in low for c in SWEET_CUES):
            dp += 1; dr -= 4; dv -= 3; tag = "sweet"
        elif any(c in low for c in EXCITED_CUES) or "!!" in clause:
            dp += 3; dr += 5; dv += 6; tag = "excited"
        elif any(c in low for c in PLAYFUL_CUES):
            dp += 2; dr += 3; dv += 3; tag = "playful"

        # 2. Punctuation intonation (questions rise, exclamations pop, trailing ellipses soften)
        if clause.endswith("?"):
            dp += 3
            dr += 1
            dv += 2
            tag = "question-up"
        elif clause.endswith("!"):
            dp += 2
            dr += 2
            dv += 4
            if tag == "warm":
                tag = "bright"
        elif clause.endswith("...") or clause.endswith(".."):
            dp -= 2
            dr -= 5
            dv -= 4
            tag = "soft-pause"
        else:
            # 3. Natural human cadence wave (prevents flat robotic monotony across multi-sentence speech!)
            if total >= 2:
                if idx == 0:
                    dp += 1  # welcoming opening lift
                elif idx == total - 1:
                    dp -= 1; dr -= 2  # warm, settled closing drop
                elif idx % 2 == 1:
                    dp += 1; dr += 1
                else:
                    dp -= 1; dr -= 1

        final_p = max(-12, min(12, user_p + dp))
        final_r = max(-22, min(18, user_r + dr))
        final_v = max(-15, min(15, base_v + dv))
        plans.append(ClausePlan(clause, final_p, final_r, final_v, tag))

    return plans


async def synthesize_clause_bytes(plan: ClausePlan, voice: str) -> bytes:
    comm = edge_tts.Communicate(
        text=plan.text,
        voice=voice,
        rate=f"{plan.rate_pct:+d}%",
        pitch=f"{plan.pitch_hz:+d}Hz",
        volume=f"{plan.volume_pct:+d}%",
        connector=SHARED_CONNECTOR,
    )
    buf = bytearray()
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            buf.extend(chunk["data"])
    return bytes(buf)


async def stream_expressive_audio(plans: list[ClausePlan], voice: str) -> AsyncIterator[bytes]:
    # Prefetch clauses 2..N in parallel while clause 1 streams its VERY first frames live!
    prefetch_tasks: list[asyncio.Task[bytes]] = [
        asyncio.create_task(synthesize_clause_bytes(plan, voice))
        for plan in plans[1:]
    ]
    try:
        first = plans[0]
        comm = edge_tts.Communicate(
            text=first.text,
            voice=voice,
            rate=f"{first.rate_pct:+d}%",
            pitch=f"{first.pitch_hz:+d}Hz",
            volume=f"{first.volume_pct:+d}%",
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
    return {"status": "ok", "engine": "nova-expressive-director-tts", "ram_mode": "zero-cache"}


@app.post("/api/tts")
async def post_tts(req: TtsRequest):
    cleaned = clean_text_for_speech(req.text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")
    voice = resolve_voice(req.gender, req.voice, cleaned)
    plans = build_dynamic_clause_plans(cleaned, req.gender, req.emotion, req.pitch, req.rate, req.dynamic)
    return StreamingResponse(
        stream_expressive_audio(plans, voice),
        media_type="audio/mpeg",
        headers={
            "X-Voice-Used": voice,
            "X-Clauses": str(len(plans)),
            "Cache-Control": "no-store, no-cache, must-revalidate",
        },
    )


@app.get("/api/tts/stream")
async def get_tts_stream(
    text: str = Query(..., min_length=1),
    gender: str = Query("female"),
    voice: str = Query("auto"),
    emotion: str = Query("sweet"),
    pitch: str = Query(""),
    rate: str = Query(""),
    dynamic: bool = Query(True),
):
    cleaned = clean_text_for_speech(text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")
    resolved_voice = resolve_voice(gender, voice, cleaned)
    plans = build_dynamic_clause_plans(cleaned, gender, emotion, pitch, rate, dynamic)
    return StreamingResponse(
        stream_expressive_audio(plans, resolved_voice),
        media_type="audio/mpeg",
        headers={
            "X-Voice-Used": resolved_voice,
            "X-Clauses": str(len(plans)),
            "Cache-Control": "no-store, no-cache, must-revalidate",
        },
    )


HTML_PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Nova Expressive Human TTS</title>
<style>
  :root { --bg:#081018; --card:#101b27; --border:#1f3347; --accent:#22d3ee; --pink:#f472b6; --text:#f1f5f9; --muted:#94a3b8; }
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
  textarea { min-height:115px; resize:vertical; margin-bottom:12px; }
  label { display:block; font-size:.82rem; color:var(--muted); margin:8px 0 4px; }
  .toggle-row { display:flex; align-items:center; justify-content:space-between; background:#0b141e; border:1px solid var(--border); border-radius:12px; padding:10px 12px; margin-bottom:12px; }
  .btn { flex:1; padding:12px 16px; border:none; border-radius:12px; font-weight:700; cursor:pointer; font-size:.95rem; }
  .btn-primary { background:var(--accent); color:#04121b; }
  .btn-ghost { background:#0b141e; color:var(--text); border:1px solid var(--border); }
  audio { width:100%; margin-top:12px; }
  .status { font-size:.85rem; color:var(--accent); margin-top:8px; min-height:1.2em; }
  .hint { font-size:.78rem; color:var(--pink); margin-bottom:10px; line-height:1.4; }
  .hist-item { border-top:1px solid var(--border); padding:12px 0; }
  .hist-text { font-size:.92rem; margin-bottom:8px; line-height:1.4; }
  .hist-meta { font-size:.75rem; color:var(--muted); margin-bottom:8px; }
  .mini { padding:7px 12px; font-size:.82rem; border-radius:9px; border:1px solid var(--border); background:#0b141e; color:var(--text); cursor:pointer; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Nova Expressive Human TTS</h1>
  <p class="sub">Dynamic Pitch Up/Down · Real Human Emotion Cadence · Zero-RAM Streaming</p>

  <div class="card">
    <div class="row">
      <button id="btnFemale" class="seg active" onclick="setGender('female')">Ladki / Female</button>
      <button id="btnMale" class="seg" onclick="setGender('male')">Ladka / Male</button>
    </div>

    <div class="row">
      <div style="flex:1;min-width:160px">
        <label>Voice</label>
        <select id="voice">
          <option value="en-IN-NeerjaExpressiveNeural">Neerja Expressive (Best Real Girl · Hinglish)</option>
          <option value="hi-IN-SwaraNeural">Swara (Hindi Girl)</option>
          <option value="auto">Auto (Hindi = Swara · Hinglish = Neerja Expressive)</option>
          <option value="hi-IN-MadhurNeural">Madhur (Hindi Boy)</option>
          <option value="en-IN-PrabhatNeural">Prabhat (English Boy)</option>
        </select>
      </div>
      <div style="flex:1;min-width:150px">
        <label>Base Emotion Mood</label>
        <select id="emotion" onchange="applyEmotionDefaults()">
          <option value="sweet" selected>Sweet &amp; Deep Caring</option>
          <option value="flirty">Warm &amp; Flirty</option>
          <option value="natural">Natural Conversational</option>
          <option value="excited">Excited &amp; Happy</option>
          <option value="empathetic">Soft &amp; Emotional</option>
          <option value="angry">Cute Nakhra / Gussa</option>
          <option value="serious">Deep &amp; Serious</option>
        </select>
      </div>
    </div>

    <div class="toggle-row">
      <div>
        <strong style="font-size:.88rem">Dynamic Human Pitch Director</strong>
        <div style="font-size:.75rem;color:#94a3b8">Sawal (?) aur khushi (!) par pitch upar, deep/caring baat par soft &amp; neeche</div>
      </div>
      <input id="dynamicMode" type="checkbox" checked style="width:20px;height:20px;accent-color:#22d3ee" />
    </div>

    <div class="row">
      <div style="flex:1">
        <label>Base Pitch: <span id="pitchVal">+3Hz</span></label>
        <input id="pitch" type="range" min="-10" max="10" value="3" oninput="syncSliders()" />
      </div>
      <div style="flex:1">
        <label>Base Speed: <span id="rateVal">-8%</span></label>
        <input id="rate" type="range" min="-20" max="18" value="-8" oninput="syncSliders()" />
      </div>
    </div>

    <div class="hint">Tip: "!" (excitement), "?" (rising question), "..." (soft emotional pause) aur "," use karne se awaaz bilkul asli insaan jaisi bolti hai!</div>

    <label>Text (Hindi / Hinglish / English)</label>
    <textarea id="txt">Arrey sun na Arpit! Tumne aaj khana khaya? Tension mat lo yaar, main hoon na tumhare saath... Chalo ab ek pyari si smile karo!</textarea>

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
  sweet:      { female:[3,-8],  male:[-2,-7] },
  flirty:     { female:[4,-7],  male:[-1,-6] },
  natural:    { female:[2,-5],  male:[-3,-5] },
  excited:    { female:[5,3],   male:[1,4]   },
  empathetic: { female:[-1,-10],male:[-5,-9] },
  angry:      { female:[4,5],   male:[-1,5]  },
  serious:    { female:[-2,-6], male:[-6,-6] }
};

function setGender(g) {
  gender = g;
  document.getElementById("btnFemale").classList.toggle("active", g === "female");
  document.getElementById("btnMale").classList.toggle("active", g === "male");
  document.getElementById("voice").value = g === "male" ? "hi-IN-MadhurNeural" : "en-IN-NeerjaExpressiveNeural";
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
    rate: (r >= 0 ? "+" : "") + r + "%",
    dynamic: document.getElementById("dynamicMode").checked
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
    dynamic: String(payload.dynamic !== false),
    _t: String(Date.now())
  });

  const player = document.getElementById("player");
  status.textContent = "Streaming dynamic emotional voice...";
  player.onplaying = () => {
    const ms = Math.round(performance.now() - t0);
    status.textContent = `Playing live in ${ms}ms · ${payload.voice} · Dynamic Pitch ON`;
  };
  player.onended = () => {
    player.removeAttribute("src");
    player.load();
  };
  player.onerror = () => {
    status.textContent = "Stream error — please retry.";
  };

  player.src = "/api/tts/stream?" + qs.toString();
  player.play().catch(e => { status.textContent = "Error: " + e.message; });

  if (!customPayload) saveHistory({ ...payload, time: new Date().toLocaleTimeString() });
}

async function downloadFresh() {
  const status = document.getElementById("status");
  const payload = currentPayload();
  if (!payload.text) return;
  status.textContent = "Preparing expressive MP3...";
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
    a.download = "nova_expressive_voice.mp3";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    status.textContent = "Expressive MP3 downloaded & RAM freed!";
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
      <div class="hist-meta">${it.voice} · ${it.emotion} · ${it.pitch} · ${it.rate} · ${it.time}</div>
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
