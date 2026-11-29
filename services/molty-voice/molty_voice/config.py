"""~/.config/molty-voice/config.json (mode 0600): relay, device, the voice token, endpoints."""

from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

DEFAULT_VOICE = "expresso/ex03-ex01_happy_001_channel1_334s.wav"
# Voices in Kyutai's kyutai/tts-voices repo that the box has cached (the console offers these).
DEFAULT_VOICES = [
    DEFAULT_VOICE,
    "expresso/ex04-ex02_happy_001_channel1_118s.wav",
    "expresso/ex03-ex01_calm_001_channel2_1081s.wav",
    "unmute-prod-website/default_voice.wav",
]

# The provider's voices (developers.openai.com realtime guide; marin and cedar are its recommended ones).
REALTIME_VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"]


def default_path() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "molty-voice" / "config.json"


@dataclass
class Config:
    relay: str = ""
    device_id: str = ""
    token: str = ""
    name: str = "voice box"
    stt_url: str = "ws://127.0.0.1:8090/api/asr-streaming"
    tts_url: str = "ws://127.0.0.1:8089/api/tts_streaming"
    api_key: str = "public_token"
    default_voice: str = DEFAULT_VOICE
    voices: list[str] = field(default_factory=lambda: list(DEFAULT_VOICES))
    stt: bool = True
    tts: bool = True
    # Seconds of silence at most pushed after the marker to flush the STT model's delay.
    stt_flush_s: float = 6.0
    # Semantic end of turn (Unmute's pause rule): smoothed prs[2] above this, after >= 1
    # word, sends stt.turn_end so Molty stops listening. <= 0 turns it off.
    turn_end: float = 0.6
    # ...ignoring the first N model steps (80 ms each) of a listen, where prs[2] is unreliable (Unmute: 12).
    turn_end_skip_steps: int = 12
    # ...and when the last word does not end a sentence (no . ? !, e.g. "…2 meters from"), the
    # pause must last this many seconds of model steps above the threshold first (a word
    # arriving meanwhile restarts it). 0 = Unmute's rule (end at the first paused step).
    turn_end_hold_s: float = 1.2
    # STT language anchor (molty_voice/kyutai.py stream_head): this English line, spoken once by the
    # box's own TTS (default voice), goes before every listen so stt-1b-en_fr's transcript stays in
    # English instead of locking into another script (Persian / Chinese spellings of English).
    # "" turns it off (the 1 s silence prefix stays).
    stt_prompt: str = "Okay, so here is what I think."
    # TTS: drop the near-silent lead of each stream's first frame (<= 80 ms) so the voice starts sooner.
    trim_lead: bool = True
    # Molty's reflex (molty_voice/reflex.py): a small emotion classifier on the CPU over the human's
    # words, offered to the relay (voice.hello reflex) when on and its model loads.
    reflex: bool = False
    reflex_model: str = "SamLowe/roberta-base-go_emotions-onnx"
    reflex_threads: int = 4
    # First words (molty_voice/opener.py): a very small model on Ollama starts Molty's reply, offered
    # to the relay (voice.hello opener) when on and the model answers. The owner's `first_words` picks it.
    opener: bool = False
    opener_url: str = "http://127.0.0.1:11434"
    opener_model: str = "gemma3:4b"
    # The engine behind this box: "kyutai" (the local GPU stack above) or "realtime" (a realtime
    # speech-to-speech model reached with the owner's own key: Molty's conversational front,
    # molty_voice/realtime.py; no GPU, none of the kyutai settings are used).
    engine: str = "kyutai"
    # The owner's provider key. Prefer the environment (MOLTY_REALTIME_KEY, else OPENAI_API_KEY) or
    # put it here: this file is 0600. Never logged, never printed, never sent to the relay.
    realtime_key: str = ""
    realtime_url: str = "wss://api.openai.com/v1/realtime"
    realtime_model: str = "gpt-realtime-2.1-mini"
    realtime_voice: str = "marin"
    realtime_voices: list[str] = field(default_factory=lambda: list(REALTIME_VOICES))
    # Transcript of what the person said (the agent's utterance). The realtime model hears the audio
    # itself; this is a separate transcription model the provider runs on the same turn.
    realtime_transcribe: str = "gpt-4o-mini-transcribe"
    # The front's opener ("Mm,"): rendered once per voice and played while the turn's line is made (sooner first sound).
    realtime_opener: bool = True
    # Plain chit-chat questions ("how is it going?", "what's up?": a word list) go to the talker without the classifier.
    realtime_prefilter: bool = True
    # The talker starts at each turn's end, held until the turn is decided (kept for chit-chat, cancelled unheard
    # otherwise): chit-chat sounds about as soon as a composed line does.
    realtime_speculate: bool = True
    # The fixed lines ("Mm-hm?", "Sorry, say that again?", "Yep, it's <name>.") rendered once per voice, kept next to
    # the config and played from there: no request, no wait.
    realtime_clips: bool = True
    # Word sync: a line's audio is held until it is all here, then its words are aligned once and it goes on with
    # final cues. Past this long after its first audio a line still coming is aligned as it comes (the forced
    # aligner; without it, span by span on the envelope): a composed line or a talker reply (realtime_hold_ms;
    # at about 7x real time 800 ms holds a 5.6 s line whole; a composed line's first sound is the opener anyway),
    # an agent's answer read aloud (realtime_hold_answer_ms: the person has waited for it already). 0: never held whole.
    realtime_hold_ms: int = 800
    realtime_hold_answer_ms: int = 2000
    # How a held line's words are placed on its audio: "ctc", forced alignment by a small speech model on the CPU
    # (molty_voice/ctc.py; needs `pip install 'molty-voice[align]'`, ~100 MB with its model), or "energy", from the
    # audio's envelope (cues.py). Without the model, or when it fails on a line, the envelope; the log says which.
    realtime_align: str = "ctc"
    # The 2.x models reason; their reasoning tokens count against a response's cap (live, the decision's 24 went
    # on reasoning and it said nothing). "": never sent.
    realtime_reasoning: str = "minimal"
    # End of the person's turn: "semantic" (semantic_vad, by meaning; eagerness low | medium | high | auto)
    # or "server" (server_vad, by silence: realtime_silence_ms).
    realtime_turn: str = "semantic"
    realtime_eagerness: str = "high"
    realtime_silence_ms: int = 500
    realtime_max_output_tokens: int = 800
    # Cost guards (the key is the owner's): a session closes after this long without anything
    # happening, after this long in all, and no session opens once today's minutes are used (0 = no cap).
    realtime_idle_s: float = 45.0
    realtime_max_session_s: float = 600.0
    realtime_daily_minutes: float = 30.0
    # Molty's skills folder (a checkout's skills/): the talker starts what their cards offer it, with their own
    # scripts (MIND.md 4: the person's chart, `node skills/molty-astro/scripts/astro.mjs`). "": the checkout this
    # package runs from, if it is one.
    skills: str = ""
    # A folder: every realtime session's events go there, one JSONL each (molty_voice/record.py; `run --record`).
    realtime_record: str = ""

    def __repr__(self) -> str:  # never show the token or the key
        d = asdict(self)
        d["token"] = "<set>" if self.token else ""
        d["realtime_key"] = "<set>" if self.realtime_key else ""
        return f"Config({d})"

    def front_key(self) -> str:
        """The realtime key: the config's, else the environment's (never written back to the file)."""
        return self.realtime_key or os.environ.get("MOLTY_REALTIME_KEY", "") or os.environ.get("OPENAI_API_KEY", "")


def load(path: Path | None = None) -> Config:
    p = path or default_path()
    if not p.exists():
        return Config()
    raw = json.loads(p.read_text())
    known = {k: v for k, v in raw.items() if k in Config.__dataclass_fields__}
    return Config(**known)


def save(cfg: Config, path: Path | None = None) -> Path:
    """Writes the config readable by its owner only (0600, directory 0700)."""
    p = path or default_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(p.parent, 0o700)
    tmp = p.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(asdict(cfg), f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
    return p
