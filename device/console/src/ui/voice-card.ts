// The Voice card on the agent page: the owner's voice box (voice/voice.ts). Mode chips
// (like the listening-ring chips), the box's status and last latencies, its default voice,
// unpair, and how to pair one. Talks to the device's relay, authenticated with the link
// code the page already polls from Molty; follows the update card's shape (quiet when the
// relay can't be reached, a note when an action fails).
import type { LinkInfo } from '../api/types';
import {
  LIVELINESS, REFLEX_MODES, VOICE_MODES, VoiceApiError, boxLine, getVoice, latencyLine, knownLine, mannersLine, pairCommand, reflexLine, servingLine, setVoice, unpairBox, voiceChoices, voiceLabel,
  type Liveliness, type ReflexMode, type VoiceMode, type VoiceStatus, type VoiceTarget,
} from '../voice/voice';
import { linkContext } from './agent-link';
import { confirmButton, copyButton, h, mount, note } from './dom';

const POLL_MS = 10000;

export interface VoiceCard { el: HTMLElement; update(link: LinkInfo | null): void; stop(): void }

export function voiceCard(fetchImpl: typeof fetch = (...a) => fetch(...a)): VoiceCard {
  const el = h('div', { class: 'voice card', 'aria-live': 'polite' });
  let target: VoiceTarget | null = null;
  let status: VoiceStatus | null = null;
  let problem: string | null = null;
  let unsupported = false;
  let invitation = '';
  let alive = true, timer = 0, busy = false, key = '';

  function update(link: LinkInfo | null) {
    if (!link || !link.device_id) return;
    if (!link.owner_key) {
      clearTimeout(timer);
      target = null;
      mount(el, note('warn', 'Update Molty to use relay owner settings.'));
      return;
    }
    const c = linkContext(link);
    invitation = c.linkCode;
    target = { relay: c.relay, deviceId: c.deviceId, ownerKey: link.owner_key };
    const k = `${c.relay}|${c.deviceId}`;
    if (k !== key) { key = k; status = null; unsupported = false; void refresh(); }
  }

  async function refresh() {
    clearTimeout(timer);
    if (!alive || !target) return;
    if (!busy) {
      try { status = await getVoice(target, fetchImpl); problem = null; }
      catch (e) {
        if (e instanceof VoiceApiError && e.code === 'unsupported') unsupported = true;
        // The board may still be reconnecting with its owner key.
        else if (!(e instanceof VoiceApiError && e.code === 'unauthorized')) problem = (e as Error).message;
      }
      render();
    }
    if (alive && !unsupported) timer = window.setTimeout(() => void refresh(), POLL_MS);
  }

  async function act(fn: (t: VoiceTarget) => Promise<VoiceStatus>) {
    if (!target) return;
    busy = true;
    try { status = await fn(target); problem = null; }
    catch (e) { problem = `not saved: ${e instanceof VoiceApiError ? e.message : (e as Error).message}`; }
    finally { busy = false; render(); }
  }

  function render() {
    const head = h('div', { class: 'row' }, h('b', { class: 'hi' }, 'voice'), h('span', { class: 'dim small' }, 'who speaks and listens for Molty'));
    if (unsupported) { mount(el, head, h('p', { class: 'dim small' }, 'this relay has no voice box support yet.')); return; }
    if (!status) { mount(el, head, problem ? note('warn', problem) : h('p', { class: 'dim small' }, 'asking the relay…')); return; }
    const s = status;
    if (s.cloud === 'none') {
      mount(el, head, h('p', { class: 'dim small' }, 'This relay is text only.'));
      return;
    }
    const line = boxLine(s);
    const modes = h('div', { class: 'chips', role: 'group', 'aria-label': 'voice mode' },
      VOICE_MODES.map((m) => h('button', {
        type: 'button', class: 'chip' + (s.mode === m.id ? ' on' : ''), 'aria-pressed': String(s.mode === m.id), title: m.hint,
        onclick: () => s.mode !== m.id && void act((t) => setVoice(t, { mode: m.id as VoiceMode }, fetchImpl)),
      }, m.label)));
    const choices = voiceChoices(s);
    const select = choices.length ? h('select', {
      'aria-label': 'box voice',
      onchange: (ev: Event) => { const v = (ev.target as HTMLSelectElement).value; void act((t) => setVoice(t, { voice: v || null }, fetchImpl)); },
    }, h('option', { value: '', selected: !s.voice }, 'the box’s default'),
      choices.map((v) => h('option', { value: v, selected: s.voice === v, title: v }, voiceLabel(v)))) : null;
    const lat = latencyLine(s);
    const rx = s.reflex;
    const reflex = rx ? h('div', null,
      h('label', null, 'reflex'),
      h('p', { class: 'dim small' }, 'Molty reacts by itself to what you say, while you talk (screen only; an agent’s own reaction wins)'),
      h('div', { class: 'chips', role: 'group', 'aria-label': 'reflex' },
        REFLEX_MODES.map((m) => {
          const missing = (m.id === 'jev' || m.id === 'openai' || m.id === 'local') && !rx.engines[m.id];
          return h('button', {
            type: 'button', class: 'chip' + (rx.mode === m.id ? ' on' : '') + (missing ? ' dim' : ''), 'aria-pressed': String(rx.mode === m.id),
            title: m.hint + (missing ? ' — not available now: keywords instead' : ''),
            onclick: () => rx.mode !== m.id && void act((t) => setVoice(t, { reflex: m.id as ReflexMode }, fetchImpl)),
          }, m.label);
        })),
      reflexLine(rx) ? h('p', { class: 'dim small' }, reflexLine(rx)) : null,
      rx.mode !== 'off' && rx.liveliness ? h('div', { class: 'row' }, h('label', null, 'liveliness'),
        h('div', { class: 'chips', role: 'group', 'aria-label': 'liveliness' },
          LIVELINESS.map((l) => h('button', {
            type: 'button', class: 'chip' + (rx.liveliness === l.id ? ' on' : ''), 'aria-pressed': String(rx.liveliness === l.id), title: l.hint,
            onclick: () => rx.liveliness !== l.id && void act((t) => setVoice(t, { liveliness: l.id as Liveliness }, fetchImpl)),
          }, l.label)))) : null,
      rx.mode !== 'off' ? h('label', { class: 'row small' },
        h('input', { type: 'checkbox', checked: rx.compare, 'aria-label': 'compare reflex engines',
          onchange: (ev: Event) => { const on = (ev.target as HTMLInputElement).checked; void act((t) => setVoice(t, { reflex_compare: on }, fetchImpl)); } }),
        'compare: run every available engine on each phrase (activity log), show only this one') : null) : null;
    const fw = s.first_words;
    const firstWords = fw ? h('label', { class: 'row small' },
      h('input', { type: 'checkbox', checked: fw.mode === 'opener', 'aria-label': 'first words',
        onchange: (ev: Event) => { const on = (ev.target as HTMLInputElement).checked; void act((t) => setVoice(t, { first_words: on ? 'opener' : 'off' }, fetchImpl)); } }),
      fw.available ? 'first words: a small model on your voice box starts the reply; replaces the filler' : 'first words: needs a voice box with --opener') : null;
    mount(el, head,
      h('p', { class: `small ${line.kind === 'ok' ? 'ok' : line.kind === 'warn' ? 'warn' : 'dim'}` }, line.text),
      h('label', null, 'mode'), modes,
      h('p', { class: 'dim small' }, servingLine(s)),
      mannersLine(s) ? h('p', { class: 'dim small' }, mannersLine(s)) : null,
      knownLine(s) ? h('p', { class: 'dim small' }, knownLine(s)) : null,
      lat ? h('p', { class: 'dim small' }, lat) : null,
      reflex,
      firstWords,
      select ? h('div', { class: 'row' }, h('label', null, 'box voice'), select) : null,
      s.box.paired ? h('div', { class: 'row' }, h('span', { class: 'dim small' }, 'the box’s token stops working; pair again to bring it back'),
        confirmButton('Unpair voice box', 'Sure? Unpair', () => void act((t) => unpairBox(t, fetchImpl)))) : null,
      pairHelp(),
      problem ? note('err', problem) : null);
  }

  function pairHelp() {
    if (!target) return null;
    const cmd = h('code', null, pairCommand(target, invitation));
    return h('details', { class: 'adv' }, h('summary', null, status?.box.paired ? 'Pair another voice box' : 'Pair a voice box'),
      h('p', { class: 'adv-note' }, 'Run your own speech on a GPU box (Kyutai STT + TTS). On the box, install molty-voice (services/molty-voice/ in the molty repo), run this, then tap Molty when it shows the code:'),
      h('div', { class: 'copy' }, cmd, copyButton(() => cmd.textContent || '', 'Copy', 'Copied', 'pill')),
      h('p', { class: 'adv-note' }, 'Then keep molty-voice run going (systemd or compose: see its README). The code above rotates every 15 min.'));
  }

  return { el, update, stop() { alive = false; clearTimeout(timer); } };
}
