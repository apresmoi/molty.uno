import { useEffect, useRef, useState } from "react";
import {
  PANEL,
  mountMoltyScreen,
  runProgram,
  warmMoltyScreen,
  type MoltyScreenHandle,
  type Program,
  type ProgramRun,
} from "../../services/molty-screen";
import { CAT, CAT_STILL, SCENES_URL } from "../../features/molty/content";
import type { RevealKind } from "../../features/device/reveal";
import { afterHeroUp, afterTitle, catSetsOff, heroCue, heroPrepared, heroStandsIn } from "../../features/home/opening";
import { Device } from "../Device";
import styles from "./MoltyScreen.module.css";

/** A Molty device on the page: the round screen runs the firmware's own renderer (the cat, as
 *  the device draws it), in its bezel and glass (Device). It fills the square its parent gives
 *  it. The pointer is the finger on the glass: a tap ripples the water and the cat comes to the
 *  front, a tap on a question's answer or a scene's spot does what it does on the device.
 *
 *  The device is one thing: its screen comes with it. A picture that is ready when the device
 *  starts to turn in rides the turning face from the first frame; one that is not shows once
 *  the device stands (dark first, the renderer's picture as soon as it draws).
 *  Without JavaScript, with reduced motion, or if the renderer cannot load, a still of the cat
 *  stands in. `data-screen` says which: "off" (the device is away), "dark", "live", "still".
 *  `enter`: the cat is not there at first: it walks in from beyond the window's right edge,
 *  across the page, through the rim, and sits (once; outside the glass a clear canvas carries
 *  the same renderer's picture of the cat alone).
 *  `boot`: the device's boot screen first. `play`: what it does by itself (features/molty), or
 *  `scene`: a scene it holds up from its first picture. `scenes`: it may be asked for scenes.
 *  `px`: the panel's pixels a side (a smaller board's: its picture as coarse as that board's).
 *  `pace`: it takes one of every `pace` of the page's frames (a small screen among many).
 *  `onReady` hands the running screen over (null when it goes); `onAnswer` and `onFrame` are the screen's own. The hero ("arrive", the page's opening:
 *  features/home/opening.ts): its renderer mounts as soon as it is near, the title waits for it
 *  to be prepared (heroPrepared), and it draws its picture as the title starts forming, before the device turns in (just after), so its scene rides the
 *  turning face. Its clock starts as its cat sets off, a second after the title starts and
 *  late enough that it touches the glass only once the device stands (catSetsOff): the turning
 *  face never carries it. Any other is prepared before it is seen: once the hero stands with its
 *  scene up (or as soon as it is wanted) its renderer settles while the device is within a
 *  viewport of the view, through the in-view-first queue, and draws its picture; the device then
 *  turns in with that picture on its turning face (Device, features/device/hold.ts). Out of view
 *  the screen keeps its picture and runs no frames. */
export function MoltyScreen({
  reveal,
  boot = false,
  enter = false,
  scenes = false,
  play,
  scene,
  px = PANEL,
  pace,
  onReady,
  onAnswer,
  onFrame,
}: {
  reveal: RevealKind;
  boot?: boolean;
  enter?: boolean;
  scenes?: boolean;
  play?: Program;
  scene?: { layout: string; params?: Record<string, unknown> };
  px?: number;
  pace?: number;
  onReady?: (screen: MoltyScreenHandle | null) => void;
  onAnswer?: (index: number) => void;
  onFrame?: (seconds: number) => void;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const outside = useRef<HTMLCanvasElement>(null);
  const [entered, setEntered] = useState(false);
  const power = useRef<() => void>(() => {});
  const callbacks = useRef({ onReady, onAnswer, onFrame });
  callbacks.current = { onReady, onAnswer, onFrame };
  const state = useRef({ turning: false, stands: false, live: false, failed: false, wanted: false });
  const [screen, setScreen] = useState<"off" | "dark" | "live" | "still">();
  const [picture, setPicture] = useState<"wait" | "lit" | "dark">("wait");
  const show = () => {
    const s = state.current;
    // waiting for the renderer the screen is dark (the still would be shown, then hidden by the
    // boot); with reduced motion nothing boots, so the still holds until the picture replaces it
    const waiting = matchMedia("(prefers-reduced-motion: reduce)").matches ? "still" : "dark";
    const now = !s.stands ? "off" : s.live ? "live" : s.failed ? "still" : waiting;
    setScreen(now);
    if (reveal === "arrive" && s.stands) heroCue(now);
  };

  useEffect(() => {
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const needs = { creature: CAT, scenes: scenes || scene || play?.kind === "scenes" ? SCENES_URL : undefined };
    const early = reveal === "arrive" && !reducedMotion;
    const ahead = reveal !== "arrive" && !reducedMotion; // prepared before it is seen
    let handle: MoltyScreenHandle | null = null;
    let run: ProgramRun | null = null;
    let clock = 0; // the screen's seconds, last frame
    let alive = true;
    let near = false;
    let started = false;
    let over = false; // the hero stands with its scene up (prepared ahead only after it)
    let stood = () => {};
    const shown = early ? afterTitle(0) : ahead ? undefined : new Promise<void>((done) => (stood = done));
    power.current = () => {
      if (state.current.stands) stood();
      if (started || !near) return;
      if (!(ahead ? over || state.current.wanted : early || state.current.turning || state.current.stands)) return;
      started = true;
      const mount = mountMoltyScreen(canvas.current!, {
        ...needs,
        boot,
        px,
        pace,
        waited: () => state.current.wanted,
        scene,
        shown,
        onPrepared: early ? heroPrepared : undefined,
        entrance: enter ? { outside: outside.current, go: early ? catSetsOff : undefined } : undefined,
        reducedMotion,
        onEntered: () => {
          if (!alive) return;
          setEntered(true);
          if (play && handle) run = runProgram(play, handle, clock); // it plays once it sits
        },
        onAnswer: (i) => {
          run?.answer(i);
          callbacks.current.onAnswer?.(i);
        },
        onFrame: (t) => {
          clock = t;
          run?.frame(t);
          callbacks.current.onFrame?.(t);
        },
      });
      mount.then(
        (s) => {
          if (!alive) return s.destroy();
          handle = s;
          state.current.live = true;
          show();
          setPicture("lit");
          callbacks.current.onReady?.(s);
          if (play && !(enter && !reducedMotion)) run = runProgram(play, s);
          if (reducedMotion) run?.frame(Infinity); // no clock: its one thing, as a still
        },
        () => {
          // the still stands in (the service marked the page); the opening does not wait for it
          if (early) heroPrepared();
          state.current.failed = true;
          show();
          if (alive) setPicture("dark");
        },
      );
    };
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries[entries.length - 1]!.isIntersecting) {
          if (early) heroPrepared(); // far from the view: the opening does not wait for it
          return;
        }
        near = true;
        warmMoltyScreen(needs);
        power.current();
      },
      { rootMargin: ahead ? "100% 0px" : "60% 0px" },
    );
    watch.observe(canvas.current!);
    if (ahead)
      void afterHeroUp().then(() => {
        over = true;
        power.current();
      });
    return () => {
      alive = false;
      watch.disconnect();
      power.current = () => {};
      if (handle) callbacks.current.onReady?.(null);
      handle?.destroy();
    };
  }, []);

  return (
    <span ref={root} className={styles.root} data-molty-screen="" data-dust-focus="device" data-screen={screen}>
      {enter && (
        <canvas
          ref={outside}
          className={styles.outside}
          data-outside=""
          data-gone={entered || undefined}
          width={PANEL}
          height={PANEL}
        />
      )}
      <span className={styles.panel} />
      <img className={styles.still} src={CAT_STILL} alt="" width={PANEL} height={PANEL} />
      <canvas ref={canvas} className={styles.canvas} width={px} height={px} />
      <Device
        reveal={reveal}
        onTurn={() => {
          if (reveal === "arrive") heroCue("turning");
          state.current.turning = true;
          power.current();
        }}
        picture={picture}
        onStandsIn={reveal === "arrive" ? heroStandsIn : undefined}
        onWant={() => {
          state.current.wanted = true;
          power.current();
        }}
        onFace={(transform, opacity) => {
          const el = root.current!;
          el.dataset.lit = "";
          el.style.setProperty("--face", transform);
          el.style.setProperty("--face-opacity", opacity);
        }}
        onScreen={(on) => {
          state.current.stands = on;
          show();
          if (on) power.current();
        }}
      />
    </span>
  );
}
