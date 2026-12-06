"""`molty-sim front`: the voice front end to end, without the device and (by default) without a key.

  WAV (16 kHz) -> sim device --WS /v1/device--> relay (wrangler dev --local) <--WS /v1/voice-- molty-voice
                                                     ^                          (engine realtime, this machine)
  scripted agent --REST say (inner voice)------------+                                  |
                                                                       fake realtime provider (default)
                                                                       or the real one (--live)

The person shakes Molty and says the WAV; the front ends the turn and answers; when it hands the turn
to the agent, the scripted agent answers after --agent-ms through REST say (the inner voice); Molty
listens again hands-free and the conversation ends when nobody speaks. Prints each turn's activity line
(the relay's own timings) and what the sim device measured on its side.

--live: the bridge talks to the real provider with the key from THIS process's environment
(MOLTY_REALTIME_KEY or OPENAI_API_KEY): it reaches only the bridge child process, never a file.

--record DIR (with --script): the bridge writes every provider session to DIR (molty-voice --record), and the run
adds the script (script.yaml) and, with the fake provider, its word truth (truth.json). --replay DIR: the same
script against those sessions played back (molty_voice/replay.py) instead of a provider, with the same checks,
plus `replay`: every request the box made had a recorded answer and every recorded answer was asked for.
--box-fake (with --script): the bridge's own `molty-voice run --fake` (no key in its environment at all), the code
the real-Molty run uses; the sim's agent still answers, and sync is timed on pauses (no fake log to read).
--drive (with --script): `molty-voice run --fake --drive`, exactly as on the real Molty: the box feeds the person's
turns, its fake agent (the sim's agent token) opens the conversation and answers, the sim device's mic is silent and
nobody shakes it. Then the device's log as the firmware writes it (device-log.txt) and `molty-voice report` on both.
--drive --as-live: the same drive in the box's live mode (`run --drive --live-ok`, no --fake, a key in its
environment), its "real provider" the sim's fake at --realtime-url: the live path's plumbing, at no cost.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import time
from pathlib import Path

import numpy as np

from . import stack
from .agent import EventPump, Rest
from .device import CAPS_146, SimDevice, new_device_id
from .voice import Clip, Mic, read_wav, resample

ANSWER = "Your next meeting is the team standup at ten, and you have a dentist appointment at three."


def speech_end_s(pcm: np.ndarray, rate: int = 16000) -> float:
    """Where the voice in the clip ends: the last 20 ms window louder than -40 dBFS."""
    w = rate // 50
    n = len(pcm) // w
    if n == 0:
        return 0.0
    rms = np.sqrt(np.mean(pcm[: n * w].reshape(n, w).astype(np.float64) ** 2, axis=1))
    loud = np.nonzero(rms > 0.01)[0]
    return float((loud[-1] + 1) * w / rate) if loud.size else 0.0


def synthetic_question(rate: int = 16000) -> np.ndarray:
    """A stand-in for a spoken question (the fake provider only measures energy): 1.6 s of a voiced buzz, syllable shaped."""
    t = np.arange(int(1.6 * rate)) / rate
    env = 0.5 + 0.5 * np.sin(2 * np.pi * 4 * t)
    x = 0.25 * env * np.sign(np.sin(2 * np.pi * 140 * t)) * (0.6 + 0.4 * np.sin(2 * np.pi * 3 * t))
    return np.concatenate([np.zeros(int(0.3 * rate)), x, np.zeros(int(0.2 * rate))]).astype(np.float32)


def load_clip(path: str | None) -> Clip:
    if not path:
        return Clip(pcm=synthetic_question(), text="(synthetic question)")
    x, rate = read_wav(Path(path))
    return Clip(pcm=resample(x, rate, 16000) if rate != 16000 else x, text=Path(path).name)


async def front_run(wavs: list[str], live: bool, out: Path, agent_ms: int, answer: str, fake_first_audio_ms: int, script_path: str | None = None,
                    model: str | None = None, transcribe: str | None = None, old_device: bool = False, truth: str = "pauses",
                    align: str | None = None, voice: str | None = None, speed: float = 7.0, record: str | None = None,
                    replay: str | None = None, box_fake: bool = False, drive: bool = False, as_live: bool = False, engine: str = "realtime",
                    drive_wav: str | None = None, box_args: list[str] | None = None, ack: str = "chirp") -> int:
    from . import front_script

    script_path = script_path or (str(Path(replay) / "script.yaml") if replay else None)
    if (record or replay or box_fake or drive) and not script_path:
        raise SystemExit("--record, --replay, --box-fake and --drive go with --script (a replay finds it in its folder)")
    if engine == "haru" and not drive:
        raise SystemExit("--engine haru goes with --drive (the box plays the person into Haru; no fake provider)")
    script = front_script.load(script_path) if script_path else None
    for t, w in zip(script.turns if script else [], wavs):
        t.wav = w  # --live: the recordings, one per turn in order
    out.mkdir(parents=True, exist_ok=True)
    procs: list[stack.Proc] = []
    voice_cfg = out / "voice.json"
    fake = None
    dev_task = None
    mirror = stack.RawMirror()  # the worktree's skill cards and catalog, never GitHub's
    try:
        p, relay_http = await stack.relay(out / "wrangler", out / "relay.log", mirror=mirror.url)
        procs.append(p)
        device_id = new_device_id()
        fw = (stack.ROOT / "VERSION").read_text().strip()
        dev = SimDevice(relay_http.replace("http", "ws", 1), device_id, fw=fw, filler_ms=2500, ack_setting=ack,
                        caps=[c for c in CAPS_146 if c != "say_text"] if old_device else None, creature=script.creature if script else None,
                        packages=_installed(script.packages) if script and script.packages is not None else None)
        dev_task = asyncio.create_task(dev.run())
        await asyncio.wait_for(dev.welcomed.wait(), 20)
        rest = Rest(relay_http, device_id)
        rest.token = await rest.pair(dev.link_code, script.agent if script else "front e2e agent")
        await asyncio.to_thread(stack.pair_bridge, voice_cfg, relay_http, device_id, dev.link_code, out / "bridge.log")

        env: dict[str, str] = {}
        args = ["run", "--engine", engine, "--name", "front e2e", *(["--realtime-model", model] if model else []),
                *(["--realtime-transcribe", transcribe] if transcribe else []), *(["--realtime-align", align] if align else []), *(box_args or [])]
        if record:
            args += ["--record", str(Path(record).resolve())]
        if drive:  # the box's fake agent is the sim's agent; the front is on before the drive opens its listen
            args += ["--drive", "--record", str((out / "record").resolve()), "--script", str(Path(script_path).resolve()),
                     "--fake-voice", voice if voice == "say" else "bursts", *(["--live-ok"] if as_live else []),
                     *(["--wav", str(Path(drive_wav).resolve())] if drive_wav else [])]
            (out / "fake-agent.json").write_text(json.dumps({"device_id": device_id, "token": rest.token}))
            dev.mic_for = lambda job: Mic(None)  # Molty's mic: silence (the box ignores it anyway)
            await rest.voice_set(dev.owner_key, front="on")
        if live:
            if not (os.environ.get("MOLTY_REALTIME_KEY") or os.environ.get("OPENAI_API_KEY")):
                raise SystemExit("--live needs MOLTY_REALTIME_KEY (or OPENAI_API_KEY) in this command's environment")
        elif engine == "haru":  # the box's own provider: Haru on this machine (no fake, no key, no cost)
            pass
        elif (box_fake or drive) and not as_live:
            args += ["--fake"] + ([] if drive else ["--script", str(Path(script_path).resolve()), "--fake-voice", voice if voice == "say" else "bursts"])
            env = {"MOLTY_REALTIME_KEY": "", "OPENAI_API_KEY": ""}
        elif replay:  # (a drive is never live here: --live and --drive is the real-Molty run's job)
            from molty_voice.replay import ReplayRealtime

            sessions = sorted(Path(replay).glob("session-*.jsonl"))
            if not sessions:
                raise SystemExit(f"--replay: no session-*.jsonl in {replay}")
            fake = await ReplayRealtime(sessions).__aenter__()
            known = Path(replay) / "truth.json"
            fake.log = json.loads(known.read_text()) if known.exists() else []
            args += ["--realtime-url", fake.url]
            env = {"MOLTY_REALTIME_KEY": "fake-local-key", "OPENAI_API_KEY": ""}
        else:
            from molty_voice.fake_realtime import FakeRealtime

            speak = None
            if voice == "say":  # real speech with known word starts: macOS's synthesizer (molty_voice/say.py)
                from molty_voice.say import available, speak
                if not available():
                    raise SystemExit("--voice say needs macOS and swiftc")
            fake = await FakeRealtime(first_audio_ms=fake_first_audio_ms, transcript="what is on my calendar today?", bursts=True, voice=speak, speed=speed,
                                      script=front_script.fake_script(script) if script else None).__aenter__()
            args += ["--realtime-url", fake.url]
            env = {"MOLTY_REALTIME_KEY": "fake-local-key", "OPENAI_API_KEY": ""}
        bridge = stack.Proc("molty-voice", stack.bridge_cmd(voice_cfg, *args), out / "bridge.log", env=env)
        procs.append(bridge)
        await stack.wait_until(lambda: "connected to the relay" in bridge.text(), 240 if engine == "haru" else 30, "the bridge to connect", bridge)  # (haru: the model loads first)
        vs = await rest.voice_set(dev.owner_key, front="on")
        print(f"relay {relay_http}, sim device {device_id}, voice front: {json.dumps(vs.get('front'))}", flush=True)
        if not (vs.get("front") or {}).get("serving"):
            raise RuntimeError(f"the front is not serving: {vs.get('front')}")

        if drive:
            return await _driven(dev, rest, out, bridge)
        if script and script.skills:  # the fake agent names its skills once, as the molty skill says (front {skills})
            status, res = await rest.call("POST", f"/v1/devices/{device_id}/cmd", {"name": "front", "args": {"skills": script.skills}})
            print(f"agent: front {{skills: {script.skills}}}: {json.dumps(res.get('result') or res)}", flush=True)
        if script:
            # synthetic bursts cannot be aligned (no words in them): their timing is shown, never checked
            rc = await _scripted(script, dev, rest, device_id, out, fake, model, truth, timed=fake is None or voice == "say")
            if record:
                Path(record).mkdir(parents=True, exist_ok=True)
                shutil.copy(script_path, Path(record) / "script.yaml")
                if fake is not None:
                    (Path(record) / "truth.json").write_text(json.dumps([e for e in fake.log if e.get("ev") == "words"]))
                print(f"recorded: {len(list(Path(record).glob('session-*.jsonl')))} session(s) in {record}")
            return rc
        clips = [load_clip(w) for w in (wavs or [None])]
        heard_at: dict[str, float] = {}
        order = iter(clips)

        def mic_for(job: str) -> Mic:
            c = next(order, None)
            if c is not None:
                heard_at[job] = speech_end_s(c.pcm)
            return Mic(c)

        dev.mic_for = mic_for
        pump = EventPump(rest)
        pump.start()
        answers: list[dict] = []

        async def agent() -> None:
            while True:
                got = await pump.next(60)
                if got is None:
                    return
                at, e = got
                if e.get("type") != "utterance":
                    continue
                d = e["data"]
                f = d.get("front") or {}
                print(f"  utterance {d.get('text')!r} (front said {f.get('said')!r}, waiting={f.get('waiting')})", flush=True)
                if not f.get("waiting"):
                    continue  # the front handled it: the agent stays quiet
                await asyncio.sleep(agent_ms / 1000)
                status, res = await rest.call("POST", f"/v1/devices/{device_id}/cmd", {"name": "say", "args": {"text": answer, "in_reply_to": d["turn_id"]}})
                answers.append({"at": time.monotonic(), "status": status, "job": (res.get("result") or {}).get("job")})

        agent_task = asyncio.create_task(agent())
        t0 = time.monotonic()
        await dev.shake()
        # the conversation is over when the relay logs front.end
        ended = None
        for _ in range(240):
            await asyncio.sleep(0.5)
            entries = await activity(rest, dev.owner_key)
            ended = next((e for e in entries if e.get("ev") == "front.end"), None)
            if ended:
                break
        agent_task.cancel()
        await pump.stop()
        entries = await activity(rest, dev.owner_key)
        print(f"\nconversation ended: {json.dumps((ended or {}).get('data'))} after {time.monotonic() - t0:.1f} s", flush=True)
        print("\nrelay, per turn (activity log):")
        for e in entries:
            if e.get("kind") == "trace" and e.get("ev") == "front":
                print("  " + e["data"]["line"])
                print("    ms after the person stopped: " + json.dumps({k: v for k, v in e["data"].items() if k not in ("line", "waiting")}))
        for e in entries:
            if e.get("kind") == "voice_box" and e.get("ev") == "front.session" and e["data"].get("state") == "closed":
                print(f"  box session closed ({e['data'].get('reason')}): {e['data'].get('s')} s, usage {json.dumps(e['data'].get('usage'))}")
        print("\ndevice side (the sim's clock):")
        for rec in {id(r): r for r in dev.listens.values()}.values():
            job = rec.local or rec.job
            if job not in heard_at or not rec.mic_open_at:
                continue
            stopped = rec.mic_open_at + heard_at[job] - (rec.trim_ms or 0) / 1000
            says = sorted((s for s in dev.says.values() if s.play_start and s.play_start > stopped), key=lambda s: s.play_start)
            line = f"  listen {job[-8:]}: listen_stop {((rec.stop_at or 0) - stopped) * 1000:.0f} ms after the voice ended"
            if says:
                line += f"; Molty's first sound {(says[0].play_start - stopped) * 1000:.0f} ms after it ({says[0].text!r})"
            if len(says) > 1:
                line += f"; the agent's answer {(says[1].play_start - stopped) * 1000:.0f} ms ({says[1].text[:40]!r}…)"
            print(line)
        if fake is not None:
            s = fake.sessions
            print(f"\nfake provider: {len(s)} session(s); appended {sum(x['appended'] for x in s) / 24000:.1f} s of 24 kHz audio; "
                  f"{sum(len(x['creates']) for x in s)} explicit responses; all closed: {all(x['closed'] for x in s)}")
        print(f"\nlogs: {out}")
        return 0 if ended else 1
    finally:
        if dev_task:
            dev_task.cancel()
        for pr in reversed(procs):
            pr.stop()
        if fake is not None:
            await fake.__aexit__(None, None, None)
        mirror.stop()
        voice_cfg.unlink(missing_ok=True)  # the voice token
        (out / "fake-agent.json").unlink(missing_ok=True)  # --drive: the agent token
        shutil.rmtree(out / "wrangler", ignore_errors=True)


async def _scripted(script, dev: SimDevice, rest: Rest, device_id: str, out: Path, fake, model: str | None = None, truth: str = "pauses",
                    timed: bool = True) -> int:
    """The script's turns on the sim device's mic, the fake agent answering every utterance, then the checks."""
    from . import front_script

    clips = [front_script.clip(t, i) for i, t in enumerate(script.turns)]
    given: list = []  # (listen record, clip) per listen, in order

    def mic_for(job: str) -> Mic:
        # the person speaks a turn only into a listen that hears it: a listen that ended before the clip's speech
        # began (it yielded to an answer, Molty was not done) gives the same turn to the next one, never loses it
        i = len([1 for rec, c in given if c is not None and not (rec is not None and rec.end_mic_s is not None and c.speech and rec.end_mic_s < c.speech[0][0])])
        c = clips[i] if i < len(clips) else None
        given.append((dev.listens.get(job) or next((r for r in dev.listens.values() if r.job == job), None), c))
        return Mic(c)

    dev.mic_for = mic_for
    pump = EventPump(rest)
    pump.start()
    lines: list[asyncio.Task] = []
    n = [0]  # utterances so far
    heard: list[dict] = []  # every utterance the agent got (its front: the exchange so far)

    async def line(after_s: float, say: str, turn_id: str) -> None:
        await asyncio.sleep(after_s)
        try:
            r = await rest.talk(say, in_reply_to=turn_id)
            print(f"  agent: {say[:60]!r} for {turn_id[-6:]}: {json.dumps({k: r.get(k) for k in ('status', 'spoken', 'how', 'said') if k in r})}", flush=True)
        except Exception as e:  # noqa: BLE001 - an error is part of the record
            print(f"  agent: {say[:60]!r} for {turn_id[-6:]}: {e}", flush=True)

    async def agent() -> None:
        while True:
            got = await pump.next(120)
            if got is None:
                return
            e = got[1]
            if e.get("type") != "utterance":
                continue
            d = e["data"]
            f = d.get("front") or {}
            heard.append(d)
            print(f"  utterance {d.get('text')!r} (front said {f.get('said')!r}, waiting={f.get('waiting')})", flush=True)
            # the fake provider's transcript is the script's; live, the k-th utterance is the k-th turn
            t = next((t for t in script.turns if t.heard == d.get("text")), None) or (script.turns[n[0]] if n[0] < len(script.turns) else None)
            n[0] += 1
            for after_s, say in (t.agent if t else []):
                lines.append(asyncio.create_task(line(after_s, say, d["turn_id"])))

    agent_task = asyncio.create_task(agent())
    t0 = time.monotonic()
    await dev.shake()
    ended = None
    for _ in range(240):  # 2 minutes at most: a run that hangs fails (all_turns), it never waits forever
        await asyncio.sleep(0.5)
        entries = await activity(rest, dev.owner_key)
        ended = next((e for e in entries if e.get("ev") == "front.end"), None)
        if ended and all(x.done() for x in lines):
            break
    await asyncio.sleep(3)  # whatever a late line still sets off (a session, a say)
    agent_task.cancel()
    await pump.stop()
    entries = await activity(rest, dev.owner_key)
    ended = next((e for e in entries if e.get("ev") == "front.end"), None)
    logs = [p for p in (out / "molty-voice.log", out / "bridge.log") if p.exists()]
    rows, bad = front_script.check(script, entries, fake.log if fake is not None else None, ended, logs[0].read_text(errors="replace") if logs else None,
                                   _cards(script))
    shown = sum(1 for _, name, a in dev.scenes if name == "scene.play")
    want = sum(1 for t in script.turns if t.shows)
    if shown != want:
        bad.append(f"shows: the sim device got {shown} scene.play, the script shows {want}")
    print(f"\nscript {script.name}: conversation ended {json.dumps((ended or {}).get('data'))} after {time.monotonic() - t0:.1f} s\n")
    print(front_script.table(rows))
    from . import sync

    lines, sbad, every = sync.report(dev.says, fake.log if fake is not None else None, truth)
    print("\nsync, text against voice (each word's reveal on the glass minus its sound):")
    print("\n".join(lines) or "  no say with cues")
    print(f"  all: {every['words']} words timed, mean {every['mean_ms']} ms, worst {every['worst_ms']} ms, late at most "
          f"{every['late_worst_ms']} ms, {every['within']}% within {sync.TARGET_MS} ms" if every.get("words")
          else f"  all: no word could be timed ({'the fake logged no word starts' if fake is not None else 'no pause onset matched the text'})")
    dry = [(r.underruns, r.underrun_s) for r in dev.says.values() if r.samples]
    print(f"  the speaker ran dry {sum(n for n, _ in dry)} times, {sum(x for _, x in dry) * 1000:.0f} ms in all, over {len(dry)} says")
    # the thinker sees what the talker said: each utterance's exchange holds Molty's line for the turn before
    for k in range(1, len(heard)):
        before = (heard[k - 1].get("front") or {}).get("said")
        if before and not any(x.get("who") == "molty" and x.get("text") == before.strip() for x in (heard[k].get("front") or {}).get("exchange") or []):
            bad.append(f"exchange: the agent's utterance for {heard[k].get('text')!r} did not carry Molty's line before it ({before[:40]!r})")
    if timed:
        bad += sbad
    elif sbad:
        print(f"  ({len(sbad)} timing misses not checked: the fake's synthetic bursts cannot be aligned; --voice say times real speech)")
    for m in getattr(fake, "misses", []) + getattr(fake, "unplayed", []):
        bad.append(f"replay: {m}")
    (out / "sync.json").write_text(json.dumps([{"text": r.text, "play_start": r.play_start, "cues": r.cues,
                                                "frames": [{k: f[k] for k in ("at", "n", "offset", "play_at", "cues")} for f in r.frames]}
                                               for r in dev.says.values() if r.cues_on], indent=0))
    says = out / "says"  # each say's audio, words, cues and truth: the aligners' bench on live voice (molty-sim align-bench)
    says.mkdir(exist_ok=True)
    for k, r in enumerate(r for r in dev.says.values() if r.cues_on and r.samples):
        (says / f"{k:02d}.pcm").write_bytes(r.audio().tobytes())
        (says / f"{k:02d}.json").write_text(json.dumps({"text": r.text, "cues": {w: s for w, s, _ in sorted(r.cues, key=lambda c: c[2])},
                                                        "truth": r.truth, "how": truth if fake is None else "exact"}))
    print("\nchecks: " + ("all passed" if not bad else f"{len(bad)} failed"))
    for b in bad:
        print("  FAIL " + b)
    blog = logs[0].read_text(errors="replace") if logs else ""
    used = re.findall(r"realtime: session open \(([^,]+),", blog)
    cost = sum(float(x) for x in re.findall(r"session closed .*?about \$([0-9.]+)", blog))
    print(f"model: {', '.join(sorted(set(used))) or model or 'the box default'}; the run's provider cost (the box's estimate): ${cost:.4f}"
          + (" (replayed)" if hasattr(fake, "misses") else " (fake provider)" if fake is not None else ""))
    (out / "activity.json").write_text(json.dumps(entries, indent=1))
    print(f"\nlogs: {out}")
    return 1 if bad else 0


async def _driven(dev: SimDevice, rest: Rest, out: Path, bridge: stack.Proc) -> int:
    """The box drives the conversation (the sim device's mic silent, nobody shakes it) and exits at its end; then the
    device's log as the firmware writes it, and the report on both."""
    from molty_voice.report import report

    await stack.wait_until(lambda: not bridge.alive(), 420, "the drive to end")
    log = out / "device-log.txt"
    log.write_text(dev.fw_log())
    (out / "activity.json").write_text(json.dumps(await activity(rest, dev.owner_key), indent=1))
    text, ok = report(out / "record", log)
    print(text)
    print(f"\nlogs: {out}\nreport: molty-voice report {out / 'record'} {log}")
    return 0 if ok else 1


def _index() -> dict:
    return json.loads((stack.ROOT / "packages" / "index.json").read_text())


def _installed(ids: list[str]) -> dict[str, str]:
    """The packages on the sim device at the catalog's versions (the worktree's packages/index.json)."""
    index = _index()
    return {i: index[i]["version"] for i in ids}


def _cards(script) -> str:
    """The talker cards the relay gives the box, from this worktree: Molty's, its packages' skills', the agent's."""
    index = _index()
    names = ["molty", *(sk for p in script.packages or [] for sk in index.get(p, {}).get("skills", [])), *script.skills]
    return "\n\n".join(f.read_text() for n in dict.fromkeys(names) if (f := stack.ROOT / "skills" / n / "TALKER.md").exists())


async def activity(rest: Rest, owner_key: str) -> list[dict]:
    from .agent import http

    _, outj = await http("GET", f"{rest.base}/v1/devices/{rest.device}/activity?limit=500", headers={"X-Molty-Owner-Key": owner_key})
    return ((outj.get("result") or {}).get("entries")) or []
