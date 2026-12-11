import os
import re
from collections import OrderedDict
from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
import edge_tts

app = FastAPI(title="Nova Neural TTS Studio")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configurable via Render Environment Variables (no hardcoding)
DEFAULT_FEMALE_HI = os.getenv("FEMALE_HI_VOICE", "hi-IN-SwaraNeural")
DEFAULT_FEMALE_EN = os.getenv("FEMALE_EN_VOICE", "en-IN-NeerjaNeural")
DEFAULT_MALE_HI = os.getenv("MALE_HI_VOICE", "hi-IN-MadhurNeural")
DEFAULT_MALE_EN = os.getenv("MALE_EN_VOICE", "en-IN-PrabhatNeural")

# Fast in-memory LRU cache (zero disk junk files)
AUDIO_CACHE: OrderedDict[str, bytes] = OrderedDict()
MAX_CACHE_ITEMS = 60

EMOTION_TUNING = {
    "natural": {"female": ("+2Hz", "-4%"), "male": ("-3Hz", "-5%")},
    "sweet":   {"female": ("+4Hz", "-6%"), "male": ("-2Hz", "-6%")},
    "excited": {"female": ("+5Hz", "+3%"), "male": ("+1Hz", "+4%")},
    "calm":    {"female": ("+0Hz", "-10%"), "male": ("-5Hz", "-10%")},
    "serious": {"female": ("-2Hz", "-5%"), "male": ("-6Hz", "-6%")},
}

HINGLISH_MARKERS = {
    "hai", "hain", "ho", "hoon", "hu", "kya", "kaise", "main", "mein", "mera",
    "meri", "tum", "aap", "kar", "karo", "nahi", "haan", "bhai", "yaar", "bilkul",
    "theek", "namaste", "achha", "accha", "batao", "kholo", "chalo", "bahut",
}


class TtsRequest(BaseModel):
    text: str
    gender: str = "female"
    voice: str = ""
    pitch: str = ""
    rate: str = ""
    emotion: str = "natural"


def clean_text_for_speech(raw: str) -> str:
    text = re.sub(r"```[\s\S]*?```", " ", raw)
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"[*_#`~>|]+", " ", text)
    text = re.sub(r"\s*([,!?।])\s*", r"\1 ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:2000]


def is_hindi_or_hinglish(text: str) -> bool:
    if any("\u0900" <= ch <= "\u097f" for ch in text):
        return True
    words = set(re.findall(r"[a-z]+", text.lower()))
    return len(words & HINGLISH_MARKERS) >= 1


def resolve_voice(req: TtsRequest, cleaned_text: str) -> str:
    if req.voice and req.voice.strip().lower() not in ("", "auto"):
        return req.voice.strip()
    hindi = is_hindi_or_hinglish(cleaned_text)
    if req.gender.strip().lower() == "male":
        return DEFAULT_MALE_HI if hindi else DEFAULT_MALE_EN
    return DEFAULT_FEMALE_HI if hindi else DEFAULT_FEMALE_EN


def resolve_prosody(req: TtsRequest) -> tuple[str, str]:
    g = "male" if req.gender.strip().lower() == "male" else "female"
    emo = EMOTION_TUNING.get(req.emotion.strip().lower(), EMOTION_TUNING["natural"])
    default_pitch, default_rate = emo[g]
    pitch = req.pitch.strip() or default_pitch
    rate = req.rate.strip() or default_rate
    if not pitch.endswith("Hz"):
        pitch = f"{'+' if not pitch.startswith(('+', '-')) else ''}{pitch}Hz"
    if not rate.endswith("%"):
        rate = f"{'+' if not rate.startswith(('+', '-')) else ''}{rate}%"
    return pitch, rate


@app.get("/ping")
def ping():
    return {"status": "ok", "engine": "nova-edge-neural-tts", "cached": len(AUDIO_CACHE)}


@app.post("/api/tts")
async def generate_tts(req: TtsRequest):
    cleaned = clean_text_for_speech(req.text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")

    voice = resolve_voice(req, cleaned)
    pitch, rate = resolve_prosody(req)
    cache_key = f"{voice}|{pitch}|{rate}|{cleaned}"

    if cache_key in AUDIO_CACHE:
        AUDIO_CACHE.move_to_end(cache_key)
        return Response(content=AUDIO_CACHE[cache_key], media_type="audio/mpeg")

    try:
        comm = edge_tts.Communicate(text=cleaned, voice=voice, rate=rate, pitch=pitch)
        buf = bytearray()
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                buf.extend(chunk["data"])
        audio_bytes = bytes(buf)
        if len(audio_bytes) < 256:
            raise HTTPException(status_code=502, detail="Empty audio received.")

        AUDIO_CACHE[cache_key] = audio_bytes
        if len(AUDIO_CACHE) > MAX_CACHE_ITEMS:
            AUDIO_CACHE.popitem(last=False)

        return Response(
            content=audio_bytes,
            media_type="audio/mpeg",
            headers={"X-Voice-Used": voice, "Cache-Control": "no-store"},
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"TTS failed: {exc}")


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
  <p class="sub">Free, unlimited, expressive Hindi &amp; English voices — RAM streaming (zero junk files)</p>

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
    <textarea id="txt">Namaste Arpit! Ab meri voice bilkul natural, smooth aur emotion ke saath bol rahi hai na?</textarea>

    <div class="row">
      <button class="btn btn-primary" onclick="generateAndPlay()">Generate &amp; Play Audio</button>
      <button class="btn btn-ghost" onclick="downloadCurrent()">Download MP3</button>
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
let lastBlobUrl = null;
const PRESETS = {
  natural: { female:[2,-4], male:[-3,-5] },
  sweet:   { female:[4,-6], male:[-2,-6] },
  excited: { female:[5,3],  male:[1,4]  },
  calm:    { female:[0,-10],male:[-5,-10]},
  serious: { female:[-2,-5],male:[-6,-6] }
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

async function fetchAudio(payload) {
  const res = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(await res.text());
  const voiceUsed = res.headers.get("X-Voice-Used") || payload.voice;
  const blob = await res.blob();
  return { blob, voiceUsed };
}

async function generateAndPlay(customPayload = null) {
  const status = document.getElementById("status");
  const text = customPayload ? customPayload.text : document.getElementById("txt").value.trim();
  if (!text) return;
  const p = Number(document.getElementById("pitch").value);
  const r = Number(document.getElementById("rate").value);
  const payload = customPayload || {
    text,
    gender,
    voice: document.getElementById("voice").value,
    emotion: document.getElementById("emotion").value,
    pitch: (p >= 0 ? "+" : "") + p + "Hz",
    rate: (r >= 0 ? "+" : "") + r + "%"
  };
  status.textContent = "Generating expressive neural audio...";
  try {
    const t0 = performance.now();
    const { blob, voiceUsed } = await fetchAudio(payload);
    if (lastBlobUrl) URL.revokeObjectURL(lastBlobUrl);
    lastBlobUrl = URL.createObjectURL(blob);
    const player = document.getElementById("player");
    player.src = lastBlobUrl;
    await player.play();
    const ms = Math.round(performance.now() - t0);
    status.textContent = `Ready in ${ms}ms · ${voiceUsed} (${Math.round(blob.size/1024)}KB)`;
    if (!customPayload) saveHistory({ ...payload, voiceUsed, time: new Date().toLocaleTimeString() });
  } catch (e) {
    status.textContent = "Error: " + e.message;
  }
}

function downloadCurrent() {
  if (!lastBlobUrl) return generateAndPlay();
  const a = document.createElement("a");
  a.href = lastBlobUrl;
  a.download = "nova_voice.mp3";
  a.click();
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
      <div class="hist-meta">${it.voiceUsed} · ${it.gender} · ${it.pitch} · ${it.rate} · ${it.time}</div>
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