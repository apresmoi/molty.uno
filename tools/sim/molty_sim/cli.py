"""molty-sim run | check | measure | show | reflex-bench | reflex-turns | front | align-bench: see tools/sim/README.md."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
from pathlib import Path

from . import report, scenario
from .run import SIM_DIR, Options, run

DEFAULT_SCENARIO = SIM_DIR / "scenarios" / "default.yaml"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="molty-sim", description="Simulated Molty: measure the conversation loop end to end.")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="run a scenario end to end (default: the default suite against a local wrangler dev)")
    r.add_argument("scenario", nargs="?", default=str(DEFAULT_SCENARIO))
    r.add_argument("--only", help="comma-separated turn ids")
    r.add_argument("--box", default=os.environ.get("MOLTY_SIM_BOX", "voicebox"), help="ssh host of the voice box (tunnel + alignment; env MOLTY_SIM_BOX)")
    r.add_argument("--no-tunnel", action="store_true", help="the Kyutai ports are already reachable on --tts-port/--stt-port")
    r.add_argument("--tts-port", type=int, default=18089)
    r.add_argument("--stt-port", type=int, default=18090)
    r.add_argument("--relay", help="a DEPLOYED relay origin instead of a local wrangler dev (needs --allow-remote)")
    r.add_argument("--allow-remote", action="store_true", help="yes, use the deployed relay (with the sim's own molty-sim… device)")
    r.add_argument("--no-bridge", action="store_true", help="don't start a molty-voice for the sim device (one is already paired + running)")
    r.add_argument("--engine", choices=["kyutai", "laptop"], default="kyutai",
                   help="the bridge's engine: kyutai (the box's STT/TTS through the tunnel) or laptop (Apple's STT and Pocket TTS on this Mac: no box, no tunnel, --align none)")
    r.add_argument("--turn-end", type=float, help="bridge: end-of-turn threshold (molty-voice --turn-end)")
    r.add_argument("--turn-end-hold", type=float, help="bridge: mid-sentence hold seconds (molty-voice --turn-end-hold)")
    r.add_argument("--turn-end-skip", type=int, help="bridge: steps ignored at a listen's start (molty-voice --turn-end-skip)")
    r.add_argument("--agent", choices=["scripted", "llm", "facts"], default="scripted",
                   help="facts: the scripted agent with the scenario's fact sheet and seeded think times (molty_sim/facts.py)")
    r.add_argument("--agent-gap-ms", type=int, default=0, help="fixed agent think time added before each reply (default 0)")
    r.add_argument("--filler-ms", type=int, default=2500, help="the sim device's auto filler setting: 0 = off, 400..5000 (default 2500); -1 = not reported (older firmware)")
    r.add_argument("--llm-url", default=os.environ.get("MOLTY_SIM_LLM_URL", "http://127.0.0.1:11434"), help="OpenAI-compatible base URL for --agent llm (env MOLTY_SIM_LLM_URL)")
    r.add_argument("--llm-model", default=os.environ.get("MOLTY_SIM_LLM_MODEL", "llama3.2:3b"))
    r.add_argument("--align", choices=["mms", "none"], default="mms", help="say-cue ground truth: forced alignment on the box, or skip")
    r.add_argument("--align-python", default=os.environ.get("MOLTY_SIM_ALIGN_PYTHON", "python3"), help="python with torchaudio on the box (env MOLTY_SIM_ALIGN_PYTHON)")
    r.add_argument("--no-audio", action="store_true", help="don't keep WAVs in the run directory")
    r.add_argument("--drafter", choices=["careful", "naive"], default="careful", help="shake scenarios: careful = no (re)draft once a turn-around word (but, not, actually, …) was heard; naive = always re-base on the latest partial")
    r.add_argument("--seed", type=int, default=1, help="think times and tap moments; repeat r uses seed + r")
    r.add_argument("--reps", type=int, default=1, help="play the conversation this many times on one stack")
    r.add_argument("--quick", action="store_true", help="facts agent: a quick phrase before it thinks (the skill's advice)")
    r.add_argument("--first-words", action="store_true", help="the owner's first words on (the sim bridge's --opener); the facts agent keeps them")
    r.add_argument("--opener-url", default=os.environ.get("MOLTY_SIM_OPENER_URL", "http://127.0.0.1:11434"), help="Ollama for first words, from this machine (env MOLTY_SIM_OPENER_URL)")
    r.add_argument("--judge", default=os.environ.get("MOLTY_SIM_JUDGE"), help="judge command: reads the prompt on stdin, prints JSON (env MOLTY_SIM_JUDGE)")
    r.add_argument("--judge-votes", type=int, default=3)
    r.add_argument("--arm", default="", help="a name for this arm in the report")
    r.add_argument("--cloud", action="store_true", help="Workers AI speaks instead of the box: the local relay gets a remote AI binding on the owner's Cloudflare account (no bridge, nothing deployed)")
    r.add_argument("--runs-dir", help="where the run directory goes (default tools/sim/runs)")
    r.add_argument("-v", "--verbose", action="store_true")

    s = sub.add_parser("check", help="parse a scenario and print its turns (no network)")
    s.add_argument("scenario", nargs="?", default=str(DEFAULT_SCENARIO))

    sub.add_parser("measure", help="offline numbers for the turn-trace fixes: shake noise trim, Wi-Fi stall resend, mic gain (no box, no relay)")

    rb = sub.add_parser("reflex-bench", help="Molty's reflex engines on labelled partials: accuracy, latency, cost (scenarios/reflex.yaml)")
    rb.add_argument("--set", default=None, help="labelled set (default scenarios/reflex.yaml)")
    rb.add_argument("--engines", default="local,jev,openai,keywords", help="comma-separated: local,jev,openai,keywords")
    rb.add_argument("--box", default=os.environ.get("MOLTY_SIM_BOX", "voicebox"), help="ssh host of the voice box, for local (env MOLTY_SIM_BOX)")
    rb.add_argument("--misses", action="store_true", help="also list each engine's wrong picks")
    rb.add_argument("--json", help="write the scores here too")
    rb.add_argument("--liveliness", choices=["calm", "normal", "lively"], default="normal", help="the relay's gate (core/reflex.ts REFLEX_LIVELINESS)")

    rt = sub.add_parser("reflex-turns", help="Molty's reflex over whole spoken turns: fires per turn, time to first reaction, false fires (scenarios/reflex-turns.yaml)")
    rt.add_argument("configs", nargs="+", help="label=engine[:liveliness][@relay_dir], e.g. after=jev:lively")
    rt.add_argument("--set", default=None, help="turns (default scenarios/reflex-turns.yaml)")
    rt.add_argument("--detail", action="store_true", help="also list each turn's reactions")
    rt.add_argument("--json", help="write every turn's decisions here too")

    sh = sub.add_parser("show", help="print the summary table of a finished run")
    sh.add_argument("run_dir")

    ab = sub.add_parser("align-bench", help="the word aligners (envelope, forced) on speech with known word starts: accuracy and time per line")
    ab.add_argument("--rebuild", action="store_true", help="render the synthetic truth again (macOS's synthesizer)")
    ab.add_argument("--runs-dir", help="where the rig's kept says are (default tools/sim/runs)")
    fr = sub.add_parser("front", help="the voice front end to end: a WAV into a local relay, a local molty-voice (realtime engine) and a fake provider (or --live)")
    fr.add_argument("--wav", action="append", default=[], help="16 kHz (or any rate) mono PCM16 WAV the person says; repeat for later turns (default: a synthetic clip)")
    fr.add_argument("--live", action="store_true", help="the real provider, with the key from this command's environment (MOLTY_REALTIME_KEY or OPENAI_API_KEY)")
    fr.add_argument("--agent-ms", type=int, default=1500, help="the scripted agent's think time before its answer (default 1500)")
    fr.add_argument("--answer", default=None, help="what the agent answers when the front hands it the turn")
    fr.add_argument("--fake-first-audio-ms", type=int, default=300, help="the fake provider's time to its first audio (default 300)")
    fr.add_argument("--runs-dir", help="where the logs go (default tools/sim/runs)")
    fr.add_argument("--truth", choices=["pauses", "words"], default="pauses",
                    help="--live sync truth: the sound after each pause, or every word from whisper-1's word timestamps (the key from the environment; under a cent a run)")
    fr.add_argument("--old-device", action="store_true", help="the sim device without the say_text cap (older firmware: a say's text once)")
    fr.add_argument("--model", help="the box's realtime model for this run (molty-voice --realtime-model), to A/B models on one script")
    fr.add_argument("--transcribe", help="the box's input transcription model for this run (molty-voice --realtime-transcribe)")
    fr.add_argument("--align", choices=["ctc", "energy"], help="how the box places a line's words on its voice (molty-voice --realtime-align; default the box's: ctc when installed)")
    fr.add_argument("--voice", choices=["bursts", "say"], default="bursts", help="the fake provider's speech: word-long bursts, or real speech from macOS's synthesizer (each word's start from its own marks: forced alignment's truth through the whole rig)")
    fr.add_argument("--fake-speed", type=float, default=7.0, help="how many times faster than it plays the fake provider makes audio (default 7, as live; 2: every line outlasts its hold budget)")
    fr.add_argument("--script", help="a scripted conversation (tools/sim/scenarios/front-*.yaml): the person's turns, the front's and the agent's behaviour, then the checks")
    fr.add_argument("--record", metavar="DIR", help="with --script: keep every provider session (molty-voice --record), the script and the fake's word truth in DIR, to --replay it")
    fr.add_argument("--drive", action="store_true", help="with --script: the box drives the whole conversation itself (molty-voice run --fake --drive, as on the real Molty), then `molty-voice report`")
    fr.add_argument("--as-live", action="store_true", help="with --drive: the box in its live mode (--live-ok, no --fake), its provider the sim's fake: the live path, no cost")
    fr.add_argument("--box-fake", action="store_true", help="with --script: the bridge runs its own fake provider (molty-voice run --fake, no key), as on the real Molty")
    fr.add_argument("--replay", metavar="DIR", help="a --record DIR played back as the provider, its script with it, and the same checks (plus: nothing asked that was not recorded)")
    fr.add_argument("--engine", choices=["realtime", "haru"], default="realtime", help="with --drive: the box's engine; haru: Haru-4B, Kyutai STT and a local model on this machine's GPU (no fake, no key)")
    fr.add_argument("--drive-wav", metavar="DIR", help="with --drive: the person's turns as DIR/t1.wav, t2.wav, ... (molty-voice run --wav)")
    fr.add_argument("--ack", choices=["chirp", "thinking", "off"], default="chirp", help="the sim device's turn acknowledgement setting (thinking: no chirp; default chirp)")
    fr.add_argument("--box-arg", action="append", default=[], help="with --drive: one more argument for the box's `molty-voice run` (repeat it), e.g. --box-arg=--haru-voice=/path/voice.wav")

    a = p.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if getattr(a, "verbose", False) else logging.WARNING, format="%(asctime)s %(name)s %(message)s")

    if a.cmd == "check":
        sc = scenario.load(a.scenario)
        for t in sc.turns:
            src = t.markup and t.markup.pauses or t.wav or (f"silence {t.silence_s}s" if t.kind == "silence" else "")
            print(f"{t.index + 1:2d}. {t.id:22s} {t.kind:7s} expect {t.expect:9s} listen_ms {t.listen_ms!s:5s} {t.text[:50]!r} {src}"
                  + (f" [{t.label} -> {t.truth}]" if t.label else "") + (f" tap {t.tap}" if t.tap else ""))
            if sc.shake and (t.draft or t.react):
                print(f"    draft {t.draft} react {t.react} fits {t.answer}")
        if sc.shake:
            print(f"shake turns, arms {sc.arms}")
        return 0
    if a.cmd == "align-bench":
        from . import align_bench

        return align_bench.main(a.rebuild, Path(a.runs_dir) if a.runs_dir else None)
    if a.cmd == "reflex-bench":
        from . import reflex_bench

        return reflex_bench.main([e.strip() for e in a.engines.split(",") if e.strip()], a.set or str(reflex_bench.DEFAULT_SET), a.box, a.misses, a.json, a.liveliness)
    if a.cmd == "reflex-turns":
        from . import reflex_turns

        return reflex_turns.main(a.configs, a.set or str(reflex_turns.DEFAULT_SET), a.detail, a.json)
    if a.cmd == "measure":
        from .measure import measure

        print(json.dumps(measure(), indent=2))
        return 0
    if a.cmd == "front":
        import time as _time

        from .front import ANSWER, front_run
        from .run import SIM_DIR as _SIM

        out = (Path(a.runs_dir) if a.runs_dir else _SIM / "runs") / f"front-{_time.strftime('%Y%m%d-%H%M%S')}"
        return asyncio.run(front_run(a.wav, a.live, out, a.agent_ms, a.answer or ANSWER, a.fake_first_audio_ms, a.script, a.model, a.transcribe, a.old_device, a.truth, a.align, a.voice, a.fake_speed,
                                     a.record, a.replay, a.box_fake, a.drive, a.as_live, a.engine, a.drive_wav, a.box_arg, ack=a.ack))
    if a.cmd == "show":
        d = json.loads((Path(a.run_dir) / "report.json").read_text())
        print(report.shake_table(d["turns"], d["summary"]) if d["turns"] and "arm" in d["turns"][0] else report.table(d["turns"], d["summary"]))
        return 0

    tuning = []
    for flag, v in (("--turn-end", a.turn_end), ("--turn-end-hold", a.turn_end_hold), ("--turn-end-skip", a.turn_end_skip)):
        if v is not None:
            tuning += [flag, str(v)]
    if a.engine == "laptop":  # nothing on the box: the bridge's ears and mouth are this Mac's, the cue truth (MMS) is skipped
        tuning += ["--engine", "laptop"]
        a.no_tunnel, a.align = True, "none"
    o = Options(scenario=scenario.load(a.scenario), box=a.box, tunnel=not a.no_tunnel, tts_port=a.tts_port, stt_port=a.stt_port,
                relay=a.relay, allow_remote=a.allow_remote, bridge=not a.no_bridge and not a.cloud, tuning=tuning, agent=a.agent,
                agent_gap_ms=a.agent_gap_ms, filler_ms=None if a.filler_ms < 0 else a.filler_ms, llm_url=a.llm_url, llm_model=a.llm_model, align=a.align, align_python=a.align_python,
                keep_audio=not a.no_audio, only=a.only.split(",") if a.only else None, drafter=a.drafter,
                seed=a.seed, reps=a.reps, quick=a.quick, first_words=a.first_words, opener_url=a.opener_url, judge=a.judge,
                judge_votes=a.judge_votes, arm=a.arm, cloud=a.cloud, **({"runs_dir": Path(a.runs_dir)} if a.runs_dir else {}))
    try:
        asyncio.run(run(o))
    except KeyboardInterrupt:
        return 130
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"sim run failed: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    return 0
