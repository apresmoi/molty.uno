#!/usr/bin/env python3
"""Molty events, one line each (utterance, utterance.partial, draft.used / draft.dropped, shake, tap, button, answer, ...).

watch.py               forever, from now on (run it under a monitor / in the background)
watch.py --once [N]    your unread events (waiting up to N s, default 0), then exit
Thin wrapper over molty.mjs watch (uses the shared guarded transport in lib/client.mjs).
"""
import os, sys

script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "molty.mjs")
os.execvp("node", ["node", script, "watch", *sys.argv[1:]])
