import asyncio
import gc
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import edge_tts
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, Response
from pydantic import BaseModel
from starlette.background import BackgroundTask

app = FastAPI(title="Nova Neural TTS Studio")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Emotion-Director", "X-Phrase-Count", "X-Voice-Used"],
)

ENV_GEMINI_KEY = os.getenv("GEMINI_API_KEY", "").strip()
SETTINGS_FILE = Path("/tmp/nova_tts_web_settings.json")
GEMINI_MODELS = ("gemini-2.5-flash-lite", "gemini-2.0-flash-lite")

# Exact 24ms MPEG-2 Layer-III 24kHz 48kbps mono silence frame
SILENT_MP3_FRAME_24MS = b"\xff\xf3\x64\xc0" + (b"\x00" * 140)

FEMALE_VOICES = {
    "hi-IN-SwaraNeural",
    "en-IN-NeerjaExpressiveNeural",
    "en-IN-NeerjaNeural",
}
MALE_VOICES = {
    "hi-IN-MadhurNeural",
    "en-IN-PrabhatNeural",
}

WEB_STATE: Dict[str, Any] = {
    "gemini_api_key": "",
    "ai_director_enabled": True,
}


def load_web_state() -> None:
    try:
        if SETTINGS_FILE.exists():
            data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
            WEB_STATE["gemini_api_key"] = str(data.get("gemini_api_key", "")).strip()
            WEB_STATE["ai_director_enabled"] = bool(data.get("ai_director_enabled", True))
    except Exception:
        pass


def save_web_state() -> None:
    try:
        SETTINGS_FILE.write_text(
            json.dumps(
                {
                    "gemini_api_key": WEB_STATE["gemini_api_key"],
                    "ai_director_enabled": WEB_STATE["ai_director_enabled"],
                }
            ),
            encoding="utf-8",
        )
    except Exception:
        pass


load_web_state()


def mask_key(k: str) -> str:
    k = (k or "").strip()
    if not k:
        return ""
    if len(k) <= 8:
        return "••••••"
    return f"{k[:4]}••••••{k[-4:]}"


def get_active_gemini_key() -> Tuple[str, str]:
    web_key = str(WEB_STATE.get("gemini_api_key", "")).strip()
    if len(web_key) >= 12:
        return web_key, "gemini-web-settings"
    if len(ENV_GEMINI_KEY) >= 12:
        return ENV_GEMINI_KEY, "gemini-env"
    return "", "heuristic"


class TtsRequest(BaseModel):
    text: str
    gender: str = "female"
    voice: str = ""
    pitch: str = "+2Hz"
    rate: str = "-4%"
    emotion: str = "sweet"
    aiDirector: bool = True
    noCache: bool = True


class WebSettingsPayload(BaseModel):
    geminiApiKey: Optional[str] = None
    aiDirectorEnabled: Optional[bool] = None
    clearKey: bool = False


class TestKeyPayload(BaseModel):
    geminiApiKey: str = ""


def parse_signed_int(raw: str, default: int, lo: int, hi: int) -> int:
    m = re.search(r"[+-]?\d+", str(raw or ""))
    val = int(m.group(0)) if m else default
    return max(lo, min(hi, val))


def fmt_pitch(hz: int) -> str:
    hz = max(-14, min(14, int(hz)))
    return f"+{hz}Hz" if hz >= 0 else f"{hz}Hz"


def fmt_pct(pct: int, lo: int = -25, hi: int = 25) -> str:
    pct = max(lo, min(hi, int(pct)))
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


def strip_id3(data: bytes) -> bytes:
    if len(data) >= 10 and data[:3] == b"ID3":
        size = (
            ((data[6] & 0x7F) << 21)
            | ((data[7] & 0x7F) << 14)
            | ((data[8] & 0x7F) << 7)
            | (data[9] & 0x7F)
        )
        offset = 10 + size
        if 10 <= offset < len(data):
            return data[offset:]
    return data


def silence_mp3(pause_ms: int) -> bytes:
    ms = max(0, min(650, int(pause_ms)))
    if ms < 30:
        return b""
    frames = max(1, round(ms / 24.0))
    return SILENT_MP3_FRAME_24MS * frames


def is_hindi_or_hinglish(text: str) -> bool:
    if any("\u0900" <= ch <= "\u097f" for ch in text):
        return True
    low = f" {text.lower()} "
    cues = (
        " namaste ", " arrey ", " arre ", " yaar ", " bhai ", " suno ", " meri ", " mera ",
        " hai ", " hain ", " hoon ", " hu ", " nahi ", " kya ", " kaise ", " kaisi ",
        " achha ", " accha ", " bilkul ", " bahut ", " pyaar ", " jaan ", " tum ", " aap ",
        " bol ", " rahi ", " raha ", " karo ", " kar ", " tha ", " thi ", " ab ", " saath ",
    )
    return sum(1 for c in cues if c in low) >= 1


def resolve_voice(gender: str, requested: str, text: str) -> str:
    g = (gender or "female").strip().lower()
    req = (requested or "").strip()
    if g == "male":
        if req in MALE_VOICES:
            return req
        return "hi-IN-MadhurNeural" if is_hindi_or_hinglish(text) else "en-IN-PrabhatNeural"
    if req in FEMALE_VOICES:
        return req
    return "hi-IN-SwaraNeural" if is_hindi_or_hinglish(text) else "en-IN-NeerjaExpressiveNeural"


def clean_speech_text(raw: str) -> str:
    s = re.sub(r"[*_`~#>\[\]]+", " ", raw or "")
    s = re.sub(r"\s+", " ", s).strip()
    return s[:1600]


def heuristic_director(
    text: str, gender: str, emotion: str, base_pitch: int, base_rate: int
) -> List[Dict[str, Any]]:
    parts = [p.strip() for p in re.findall(r"[^.!?।\n]+[.!?।]*", text) if p.strip()]
    if not parts:
        parts = [text]
    expanded: List[str] = []
    for p in parts:
        if len(p) >= 65 and ", " in p:
            sub = [x.strip() for x in re.split(r"(?<=,)\s+", p) if x.strip()]
            for x in sub:
                if expanded and len(x) < 16:
                    expanded[-1] = f"{expanded[-1]} {x}"
                else:
                    expanded.append(x)
        else:
            expanded.append(p)
    bounded: List[str] = []
    for p in expanded:
        if len(bounded) < 5:
            bounded.append(p)
        else:
            bounded[-1] = f"{bounded[-1]} {p}"

    emo_map = {
        "sweet": (2, -3, 0),
        "happy": (4, 2, 3),
        "excited": (6, 5, 5),
        "flirty": (3, -4, -1),
        "playful": (4, 2, 3),
        "angry": (3, 6, 6),
        "sad": (-3, -7, -4),
        "calm": (-1, -4, -2),
        "serious": (-2, -2, 0),
    }
    ep, er, ev = emo_map.get((emotion or "sweet").lower(), (2, -3, 0))
    total = len(bounded)
    plan: List[Dict[str, Any]] = []
    for i, phrase in enumerate(bounded):
        low = phrase.lower()
        p_delta, r_delta, v_delta = ep, er, ev
        if phrase.endswith("?"):
            p_delta += 3
            r_delta -= 2
            v_delta += 2
        elif phrase.endswith("!"):
            p_delta += 3
            r_delta += 2
            v_delta += 3
        elif any(w in low for w in ("jaan", "pyaar", "miss", "sorry", "thak", "dard", "chinta")):
            p_delta -= 2
            r_delta -= 5
            v_delta -= 3
        elif i == total - 1 and total >= 2:
            p_delta -= 1
            r_delta -= 3
        pause = 0 if i == total - 1 else (160 if phrase.endswith(",") else 260)
        plan.append(
            {
                "text": phrase,
                "pitch_hz": max(-12, min(12, base_pitch + p_delta)),
                "rate_pct": max(-22, min(18, base_rate + r_delta)),
                "volume_pct": max(-8, min(10, v_delta)),
                "pause_ms": pause,
            }
        )
    return plan


async def gemini_emotion_director(
    text: str,
    gender: str,
    emotion: str,
    base_pitch: int,
    base_rate: int,
    api_key: str,
) -> Optional[List[Dict[str, Any]]]:
    """
    Uses Gemini TEXT API ONLY to suggest per-phrase pitch, speed, volume, and breath pauses.
    NEVER generates audio from Gemini.
    """
    prompt = (
        "You are an expert Indian Hindi/Hinglish/English voice acting director for Microsoft Edge Neural TTS.\n"
        f"Speaker gender: {gender}. Requested mood: {emotion}. "
        f"Base pitch: {base_pitch}Hz, base rate: {base_rate}%.\n"
        "Split the exact input text below into 1 to 5 natural spoken phrases WITHOUT adding, removing, or changing any words.\n"
        "For EACH phrase, decide natural human emotion modulation:\n"
        "- Lift pitch (+2 to +7 Hz) on greetings, questions, excitement, playful teasing.\n"
        "- Soften pitch (-3 to +1 Hz) and slow rate (-6 to -14%) on warm, emotional, caring, intimate, or empathetic lines.\n"
        "- Drop pitch slightly on final closing phrase for natural Indian human cadence.\n"
        "- Add realistic breathing pause_ms (120 to 420) after non-final phrases, and 0 on the final phrase.\n"
        'Return ONLY a valid JSON array: [{"text":"...","pitch_hz":2,"rate_pct":-4,"volume_pct":0,"pause_ms":220}]\n'
        f"INPUT TEXT:\n{text}"
    )

    body = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.35,
            "maxOutputTokens": 450,
            "responseMimeType": "application/json",
        },
    }

    async with httpx.AsyncClient(timeout=6.5) as client:
        for model in GEMINI_MODELS:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            try:
                resp = await client.post(
                    url,
                    headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
                    json=body,
                )
                if resp.status_code != 200:
                    continue
                data = resp.json()
                raw_text = (
                    data.get("candidates", [{}])[0]
                    .get("content", {})
                    .get("parts", [{}])[0]
                    .get("text", "")
                    .strip()
                )
                if raw_text.startswith("```"):
                    raw_text = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_text, flags=re.S)
                parsed = json.loads(raw_text)
                if isinstance(parsed, dict):
                    parsed = parsed.get("phrases") or parsed.get("segments") or []
                if not isinstance(parsed, list) or not parsed:
                    continue
                cleaned_plan: List[Dict[str, Any]] = []
                for idx, item in enumerate(parsed[:6]):
                    seg_text = clean_speech_text(str(item.get("text", "")))
                    if not seg_text:
                        continue
                    cleaned_plan.append(
                        {
                            "text": seg_text,
                            "pitch_hz": max(-12, min(12, int(round(float(item.get("pitch_hz", base_pitch)))))),
                            "rate_pct": max(-22, min(18, int(round(float(item.get("rate_pct", base_rate)))))),
                            "volume_pct": max(-8, min(10, int(round(float(item.get("volume_pct", 0)))))),
                            "pause_ms": 0 if idx == len(parsed[:6]) - 1 else max(0, min(520, int(round(float(item.get("pause_ms", 200)))))),
                        }
                    )
                if cleaned_plan:
                    cleaned_plan[-1]["pause_ms"] = 0
                    return cleaned_plan
            except Exception:
                continue
    return None


async def synthesize_phrase_edge(phrase: Dict[str, Any], voice: str) -> bytes:
    comm = edge_tts.Communicate(
        text=phrase["text"],
        voice=voice,
        rate=fmt_pct(phrase["rate_pct"], -25, 25),
        pitch=fmt_pitch(phrase["pitch_hz"]),
        volume=fmt_pct(phrase.get("volume_pct", 0), -15, 15),
    )
    buf = bytearray()
    async for chunk in comm.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            buf.extend(chunk["data"])
    out = bytes(buf)
    del buf
    return out


def cleanup_ram() -> None:
    gc.collect()


@app.get("/ping")
async def ping():
    active_key, source = get_active_gemini_key()
    return {
        "ok": True,
        "service": "Nova Neural TTS Studio",
        "hasGeminiKey": bool(active_key),
        "directorSource": source,
        "aiDirectorEnabled": bool(WEB_STATE["ai_director_enabled"]),
        "audioEngine": "edge-tts-free",
    }


@app.get("/api/web-settings")
async def get_web_settings():
    active_key, source = get_active_gemini_key()
    return {
        "hasKey": bool(active_key),
        "maskedKey": mask_key(active_key),
        "source": source,
        "aiDirectorEnabled": bool(WEB_STATE["ai_director_enabled"]),
    }


@app.post("/api/web-settings")
async def update_web_settings(payload: WebSettingsPayload):
    if payload.clearKey:
        WEB_STATE["gemini_api_key"] = ""
    elif payload.geminiApiKey is not None:
        clean = payload.geminiApiKey.strip()
        if len(clean) < 12:
            return JSONResponse(status_code=400, content={"ok": False, "error": "Valid Gemini API key paste karein (AIza...)"})
        WEB_STATE["gemini_api_key"] = clean[:160]

    if payload.aiDirectorEnabled is not None:
        WEB_STATE["ai_director_enabled"] = bool(payload.aiDirectorEnabled)

    save_web_state()
    active_key, source = get_active_gemini_key()
    return {
        "ok": True,
        "hasKey": bool(active_key),
        "maskedKey": mask_key(active_key),
        "source": source,
        "aiDirectorEnabled": bool(WEB_STATE["ai_director_enabled"]),
    }


@app.post("/api/test-gemini")
async def test_gemini_key(payload: TestKeyPayload):
    typed = (payload.geminiApiKey or "").strip()
    active_key, source = (typed, "typed") if len(typed) >= 12 else get_active_gemini_key()
    if not active_key:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "Koi Gemini API key saved nahi hai. Pehle website Settings me key paste karein."},
        )
    async with httpx.AsyncClient(timeout=7.0) as client:
        last_err = "Invalid key or quota exceeded"
        for model in GEMINI_MODELS:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            try:
                resp = await client.post(
                    url,
                    headers={"Content-Type": "application/json", "x-goog-api-key": active_key},
                    json={
                        "contents": [{"role": "user", "parts": [{"text": 'Reply ONLY JSON: {"status":"ok"}'}]}],
                        "generationConfig": {"maxOutputTokens": 24, "responseMimeType": "application/json"},
                    },
                )
                if resp.status_code == 200:
                    if len(typed) >= 12:
                        WEB_STATE["gemini_api_key"] = typed[:160]
                        save_web_state()
                    return {"ok": True, "model": model, "source": source}
                err_json = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
                last_err = err_json.get("error", {}).get("message", f"HTTP {resp.status_code}")
            except Exception as e:
                last_err = str(e)
    return JSONResponse(status_code=400, content={"ok": False, "error": last_err[:180]})


@app.post("/api/tts")
async def generate_tts(req: TtsRequest):
    clean_text = clean_speech_text(req.text)
    if not clean_text:
        raise HTTPException(status_code=400, detail="Text is empty")

    voice = resolve_voice(req.gender, req.voice, clean_text)
    default_pitch = -3 if req.gender.lower() == "male" else 2
    default_rate = -5 if req.gender.lower() == "male" else -4
    base_pitch = parse_signed_int(req.pitch, default_pitch, -14, 14)
    base_rate = parse_signed_int(req.rate, default_rate, -25, 25)

    active_key, key_source = get_active_gemini_key()
    director_used = "heuristic"
    plan: Optional[List[Dict[str, Any]]] = None

    if req.aiDirector and WEB_STATE["ai_director_enabled"] and active_key:
        plan = await gemini_emotion_director(
            text=clean_text,
            gender=req.gender,
            emotion=req.emotion,
            base_pitch=base_pitch,
            base_rate=base_rate,
            api_key=active_key,
        )
        if plan:
            director_used = key_source

    if not plan:
        plan = heuristic_director(clean_text, req.gender, req.emotion, base_pitch, base_rate)

    try:
        chunks = await asyncio.gather(*(synthesize_phrase_edge(p, voice) for p in plan))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Edge TTS failed: {e}")

    stitched = bytearray()
    for idx, mp3 in enumerate(chunks):
        if not mp3:
            continue
        stitched.extend(mp3 if idx == 0 else strip_id3(mp3))
        if idx < len(plan) - 1:
            stitched.extend(silence_mp3(plan[idx].get("pause_ms", 0)))

    audio_bytes = bytes(stitched)
    phrase_count = len(plan)
    del chunks, stitched, plan

    if len(audio_bytes) < 256:
        raise HTTPException(status_code=502, detail="Generated audio was empty")

    return Response(
        content=audio_bytes,
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "X-Emotion-Director": director_used,
            "X-Phrase-Count": str(phrase_count),
            "X-Voice-Used": voice,
        },
        background=BackgroundTask(cleanup_ram),
    )


HTML_PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Nova Neural TTS Studio</title>
<style>
  :root {
    --bg:#060c14; --card:#0d1623; --border:#1e304a;
    --cyan:#33dcff; --green:#34d399; --red:#ff5c7a; --text:#f1f5f9; --muted:#94a3b8;
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); padding:16px; }
  .wrap { max-width:620px; margin:0 auto; }
  .topbar { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:12px; }
  h1 { margin:0; font-size:24px; color:var(--cyan); }
  .sub { margin:6px 0 0; font-size:13px; color:var(--muted); line-height:1.4; }
  .settings-btn { background:var(--card); border:1px solid var(--border); color:var(--cyan); border-radius:12px; padding:10px 14px; font-weight:700; font-size:13px; cursor:pointer; white-space:nowrap; }
  .settings-btn.active { border-color:var(--cyan); background:rgba(51,220,255,.12); }
  .badge { display:inline-flex; align-items:center; gap:6px; font-size:12px; padding:6px 11px; border-radius:999px; border:1px solid var(--border); background:var(--card); color:var(--muted); margin-bottom:12px; }
  .badge.ok { border-color:rgba(52,211,153,.55); color:var(--green); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:18px; padding:16px; margin-bottom:14px; }
  .hidden { display:none; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px; }
  .seg-btn { padding:12px; border-radius:12px; border:1px solid var(--border); background:var(--bg); color:var(--text); font-weight:700; cursor:pointer; }
  .seg-btn.active { border-color:var(--cyan); color:var(--cyan); background:rgba(51,220,255,.12); }
  label { display:block; font-size:12px; color:var(--muted); margin-bottom:6px; font-weight:600; }
  select, textarea, input[type="password"], input[type="text"] {
    width:100%; background:var(--bg); border:1px solid var(--border); color:var(--text);
    border-radius:12px; padding:11px 12px; font-size:14px; outline:none;
  }
  select:focus, textarea:focus, input:focus { border-color:var(--cyan); }
  input[type="range"] { width:100%; accent-color:var(--cyan); }
  textarea { min-height:110px; resize:vertical; line-height:1.45; }
  .row { display:flex; gap:8px; margin-top:12px; flex-wrap:wrap; }
  .btn { flex:1; min-width:105px; padding:13px 14px; border-radius:12px; border:1px solid var(--border); background:var(--bg); color:var(--text); font-weight:700; font-size:14px; cursor:pointer; }
  .btn.primary { background:var(--cyan); color:#041019; border-color:var(--cyan); }
  .btn.green { border-color:var(--green); color:var(--green); }
  .btn.danger { border-color:var(--red); color:var(--red); flex:0 0 auto; }
  .btn:disabled { opacity:.55; cursor:not-allowed; }
  .status { margin-top:10px; font-size:13px; color:var(--cyan); min-height:18px; }
  audio { width:100%; margin-top:10px; border-radius:999px; }
  .key-wrap { display:flex; gap:8px; align-items:center; }
  .toggle-row { display:flex; align-items:center; justify-content:space-between; margin-top:12px; padding-top:10px; border-top:1px solid var(--border); font-size:13px; }
  .hist-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
  .hist-item { border-top:1px solid var(--border); padding-top:10px; margin-top:10px; }
  .hist-meta { font-size:12px; color:var(--muted); margin-bottom:4px; }
  .mini-btn { padding:7px 12px; border-radius:10px; border:1px solid var(--border); background:var(--bg); color:var(--text); font-size:12px; font-weight:600; cursor:pointer; margin-right:6px; margin-top:6px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div>
      <h1>Nova Neural TTS Studio</h1>
      <p class="sub">Free Edge Neural audio · Web Gemini Emotion Director (No Gemini Audio) · Instant RAM cleanup</p>
    </div>
    <button id="settingsBtn" class="settings-btn" onclick="toggleSettings()">⚙️ Settings</button>
  </div>

  <div id="directorBadge" class="badge">Checking Web Emotion Director…</div>

  <!-- Website Server Settings Card -->
  <div id="settingsCard" class="card hidden">
    <label for="geminiKeyInput">Server Gemini API Key (Sirf Emotion/Pitch/Pause Director — Web + App dono ke liye active)</label>
    <div id="savedKeyHint" style="font-size:12px;color:var(--green);margin-bottom:8px;"></div>
    <div class="key-wrap">
      <input id="geminiKeyInput" type="password" placeholder="AIza... Gemini API key yahan paste karein" autocomplete="off" />
      <button class="mini-btn" style="margin:0;padding:11px 12px;" onclick="toggleKeyMask()" id="maskBtn">Show</button>
    </div>
    <div class="row">
      <button class="btn primary" onclick="saveServerKey()">Save on Server</button>
      <button class="btn green" onclick="testServerKey()" id="testKeyBtn">Test Key</button>
      <button class="btn danger" onclick="clearServerKey()">Clear</button>
    </div>
    <div class="toggle-row">
      <span>AI Emotion Director (Pitch, Speed &amp; Breath Control)</span>
      <input id="aiDirectorToggle" type="checkbox" checked onchange="toggleDirector()" style="width:18px;height:18px;accent-color:var(--cyan);" />
    </div>
    <div id="settingsStatus" class="status" style="margin-top:8px;"></div>
  </div>

  <!-- Main Studio Card -->
  <div class="card">
    <div class="grid2">
      <button id="btnFemale" class="seg-btn active" onclick="setGender('female')">Ladki / Female</button>
      <button id="btnMale" class="seg-btn" onclick="setGender('male')">Ladka / Male</button>
    </div>

    <div class="grid2">
      <div>
        <label for="voiceSelect">Voice</label>
        <select id="voiceSelect"></select>
      </div>
      <div>
        <label for="emotionSelect">Emotion Style</label>
        <select id="emotionSelect">
          <option value="sweet">Sweet &amp; Caring</option>
          <option value="happy">Happy &amp; Cheerful</option>
          <option value="flirty">Soft &amp; Flirty</option>
          <option value="excited">Excited &amp; Energetic</option>
          <option value="playful">Playful / Nakhra</option>
          <option value="sad">Emotional &amp; Soft</option>
          <option value="angry">Cute Gussa / Strict</option>
          <option value="calm">Calm &amp; Relaxed</option>
        </select>
      </div>
    </div>

    <div class="grid2">
      <div>
        <label>Pitch: <span id="pitchVal">+2Hz</span></label>
        <input id="pitchSlider" type="range" min="-12" max="12" value="2" oninput="updateSliders()" />
      </div>
      <div>
        <label>Speed / Rate: <span id="rateVal">-4%</span></label>
        <input id="rateSlider" type="range" min="-20" max="20" value="-4" oninput="updateSliders()" />
      </div>
    </div>

    <label for="ttsText">Text (Hindi / Hinglish / English)</label>
    <textarea id="ttsText">Arrey Arpit! Aaj bahut thak gaye ho kya? Koi baat nahi, ab meri voice bilkul natural aur full emotion ke saath bol rahi hai na?</textarea>

    <div class="row">
      <button id="genBtn" class="btn primary" onclick="generateAudio(false)">Generate &amp; Play Audio</button>
      <button id="dlBtn" class="btn" onclick="generateAudio(true)">Download MP3</button>
      <button class="btn" style="flex:0 0 auto;min-width:74px;" onclick="copyText()">Copy</button>
    </div>

    <div id="statusLine" class="status"></div>
    <audio id="player" controls></audio>
  </div>

  <!-- History Log -->
  <div class="card">
    <div class="hist-head">
      <strong>History Log</strong>
      <button class="mini-btn" style="margin:0;" onclick="clearHistory()">Clear</button>
    </div>
    <div id="historyList" style="font-size:13px;color:var(--muted);">No audio generated yet.</div>
  </div>
</div>

<script>
const VOICES = {
  female: [
    { id: "hi-IN-SwaraNeural", label: "Swara (Hindi Female)" },
    { id: "en-IN-NeerjaExpressiveNeural", label: "Neerja Expressive (Indian English)" },
    { id: "en-IN-NeerjaNeural", label: "Neerja (Indian English)" }
  ],
  male: [
    { id: "hi-IN-MadhurNeural", label: "Madhur (Hindi Male)" },
    { id: "en-IN-PrabhatNeural", label: "Prabhat (Indian English Male)" }
  ]
};

let currentGender = "female";
let activeBlobUrl = null;
let historyItems = JSON.parse(localStorage.getItem("nova_tts_history") || "[]");

function applyServerSettingsUi(s) {
  const badge = document.getElementById("directorBadge");
  const hint = document.getElementById("savedKeyHint");
  document.getElementById("aiDirectorToggle").checked = !!s.aiDirectorEnabled;
  if (s.hasKey) {
    hint.textContent = `Saved Server Key: ${s.maskedKey} (${s.source})`;
  } else {
    hint.textContent = "";
  }
  if (!s.aiDirectorEnabled) {
    badge.className = "badge";
    badge.textContent = "AI Emotion Director: OFF (Manual Sliders)";
  } else if (s.hasKey) {
    badge.className = "badge ok";
    badge.textContent = `✓ Gemini Emotion Director Active (${s.maskedKey}) · Web + App Ready`;
  } else {
    badge.className = "badge";
    badge.textContent = "Smart Local Prosody Active · Gemini Key ⚙️ Settings me add karein";
  }
}

async function fetchServerSettings() {
  try {
    const r = await fetch("/api/web-settings");
    const d = await r.json();
    applyServerSettingsUi(d);
  } catch (_) {}
}

function toggleSettings() {
  const card = document.getElementById("settingsCard");
  const btn = document.getElementById("settingsBtn");
  card.classList.toggle("hidden");
  btn.classList.toggle("active", !card.classList.contains("hidden"));
}

function toggleKeyMask() {
  const inp = document.getElementById("geminiKeyInput");
  const btn = document.getElementById("maskBtn");
  if (inp.type === "password") { inp.type = "text"; btn.textContent = "Hide"; }
  else { inp.type = "password"; btn.textContent = "Show"; }
}

async function saveServerKey() {
  const val = document.getElementById("geminiKeyInput").value.trim();
  const st = document.getElementById("settingsStatus");
  try {
    const res = await fetch("/api/web-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ geminiApiKey: val, aiDirectorEnabled: document.getElementById("aiDirectorToggle").checked })
    });
    const d = await res.json();
    if (!res.ok || !d.ok) {
      st.style.color = "var(--red)";
      st.textContent = "✗ " + (d.error || "Save failed");
      return;
    }
    document.getElementById("geminiKeyInput").value = "";
    st.style.color = "var(--green)";
    st.textContent = "✓ Key server par save ho gayi! Ab Web aur App dono me Gemini Emotion Director chalega.";
    applyServerSettingsUi(d);
  } catch (e) {
    st.style.color = "var(--red)";
    st.textContent = "✗ Error: " + e.message;
  }
}

async function clearServerKey() {
  const st = document.getElementById("settingsStatus");
  try {
    const res = await fetch("/api/web-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clearKey: true })
    });
    const d = await res.json();
    document.getElementById("geminiKeyInput").value = "";
    st.style.color = "var(--muted)";
    st.textContent = "Server se web Gemini API key clear kar di gayi.";
    applyServerSettingsUi(d);
  } catch (e) {
    st.style.color = "var(--red)";
    st.textContent = "✗ Error: " + e.message;
  }
}

async function toggleDirector() {
  const checked = document.getElementById("aiDirectorToggle").checked;
  try {
    const res = await fetch("/api/web-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ aiDirectorEnabled: checked })
    });
    const d = await res.json();
    applyServerSettingsUi(d);
  } catch (_) {}
}

async function testServerKey() {
  const btn = document.getElementById("testKeyBtn");
  const st = document.getElementById("settingsStatus");
  const typed = document.getElementById("geminiKeyInput").value.trim();
  btn.disabled = true;
  st.style.color = "var(--cyan)";
  st.textContent = "Gemini Emotion Director test ho raha hai…";
  try {
    const res = await fetch("/api/test-gemini", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ geminiApiKey: typed })
    });
    const d = await res.json();
    if (res.ok && d.ok) {
      document.getElementById("geminiKeyInput").value = "";
      st.style.color = "var(--green)";
      st.textContent = `✓ Connected & Active! Model: ${d.model} (Sirf Emotion Director · Zero Gemini Audio)`;
      fetchServerSettings();
    } else {
      st.style.color = "var(--red)";
      st.textContent = "✗ " + (d.error || "Key test failed");
    }
  } catch (e) {
    st.style.color = "var(--red)";
    st.textContent = "✗ Network error: " + e.message;
  } finally {
    btn.disabled = false;
  }
}

function setGender(g) {
  currentGender = g;
  document.getElementById("btnFemale").classList.toggle("active", g === "female");
  document.getElementById("btnMale").classList.toggle("active", g === "male");
  const sel = document.getElementById("voiceSelect");
  sel.innerHTML = VOICES[g].map(v => `<option value="${v.id}">${v.label}</option>`).join("");
  document.getElementById("pitchSlider").value = g === "male" ? -3 : 2;
  document.getElementById("rateSlider").value = g === "male" ? -5 : -4;
  updateSliders();
}

function updateSliders() {
  const p = Number(document.getElementById("pitchSlider").value);
  const r = Number(document.getElementById("rateSlider").value);
  document.getElementById("pitchVal").textContent = (p >= 0 ? "+" : "") + p + "Hz";
  document.getElementById("rateVal").textContent = (r >= 0 ? "+" : "") + r + "%";
}

function copyText(t) {
  const text = t !== undefined ? t : document.getElementById("ttsText").value;
  navigator.clipboard.writeText(text);
  document.getElementById("statusLine").textContent = "✓ Text copied!";
}

function renderHistory() {
  const el = document.getElementById("historyList");
  if (!historyItems.length) { el.textContent = "No audio generated yet."; return; }
  el.innerHTML = historyItems.slice(0, 12).map((h, i) => `
    <div class="hist-item">
      <div class="hist-meta">${h.voice} · ${h.gender} · ${h.pitch} · ${h.rate} · ${h.director} · ${h.time}</div>
      <div style="color:var(--text);margin-bottom:4px;">${h.text.replace(/</g,"&lt;")}</div>
      <button class="mini-btn" onclick="replayHistory(${i})">Play</button>
      <button class="mini-btn" onclick="copyText(historyItems[${i}].text)">One-Tap Copy</button>
    </div>
  `).join("");
}

function replayHistory(i) {
  const h = historyItems[i];
  if (!h) return;
  document.getElementById("ttsText").value = h.text;
  generateAudio(false);
}

function clearHistory() {
  historyItems = [];
  localStorage.removeItem("nova_tts_history");
  renderHistory();
}

async function generateAudio(downloadOnly) {
  const text = document.getElementById("ttsText").value.trim();
  if (!text) return;
  const genBtn = document.getElementById("genBtn");
  const dlBtn = document.getElementById("dlBtn");
  const status = document.getElementById("statusLine");
  genBtn.disabled = true; dlBtn.disabled = true;
  status.textContent = "Generating emotional voice…";
  const t0 = performance.now();

  const voice = document.getElementById("voiceSelect").value;
  const emotion = document.getElementById("emotionSelect").value;
  const pitch = document.getElementById("pitchVal").textContent;
  const rate = document.getElementById("rateVal").textContent;

  try {
    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text, gender: currentGender, voice, pitch, rate, emotion,
        aiDirector: document.getElementById("aiDirectorToggle").checked,
        noCache: true
      })
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const director = res.headers.get("X-Emotion-Director") || "heuristic";
    const phrases = res.headers.get("X-Phrase-Count") || "1";
    const usedVoice = res.headers.get("X-Voice-Used") || voice;
    const blob = await res.blob();
    const ms = Math.round(performance.now() - t0);
    const kb = Math.round(blob.size / 1024);

    if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = URL.createObjectURL(blob);

    if (downloadOnly) {
      const a = document.createElement("a");
      a.href = activeBlobUrl;
      a.download = `nova_voice_${Date.now()}.mp3`;
      a.click();
    } else {
      const player = document.getElementById("player");
      player.src = activeBlobUrl;
      player.play().catch(() => {});
    }

    const dirLabel = director.startsWith("gemini") ? `Gemini Director (${phrases} phrases)` : `Smart Prosody (${phrases} phrases)`;
    status.textContent = `Ready in ${ms}ms · ${dirLabel} · ${usedVoice} (${kb}KB)`;

    historyItems.unshift({
      text, voice: usedVoice, gender: currentGender, pitch, rate,
      director: dirLabel, time: new Date().toLocaleTimeString()
    });
    historyItems = historyItems.slice(0, 20);
    localStorage.setItem("nova_tts_history", JSON.stringify(historyItems));
    renderHistory();
  } catch (e) {
    status.textContent = "Error: " + e.message;
  } finally {
    genBtn.disabled = false; dlBtn.disabled = false;
  }
}

window.addEventListener("DOMContentLoaded", () => {
  setGender("female");
  renderHistory();
  fetchServerSettings();
});
</script>
</body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
async def index():
    return HTMLResponse(content=HTML_PAGE)
