// SPDX-License-Identifier: MIT
package seal

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve caller path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", ".."))
}

type noiseFixture struct {
	Suite          string `json:"suite"`
	Library        string `json:"library"`
	LibraryVersion string `json:"library_version"`
	DeviceID       string `json:"device_id"`
	Invite         string `json:"invite"`
	PSK            string `json:"psk"`
	InviteID       string `json:"invite_id"`
	Prologue       string `json:"prologue"`
	EInitPriv      string `json:"e_init_priv"`
	EInitPub       string `json:"e_init_pub"`
	ERespPriv      string `json:"e_resp_priv"`
	ERespPub       string `json:"e_resp_pub"`
	SC             string `json:"sc"`
	M1Payload      string `json:"m1_payload"`
	M2Payload      string `json:"m2_payload"`
	P              string `json:"p"`
	M1             string `json:"m1"`
	M2             string `json:"m2"`
	H              string `json:"h"`
	C1             string `json:"c1"`
	C2             string `json:"c2"`
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func replayNoiseFixture(path string, flipPrologue, flipPSK, swapSplit bool) (*noiseFixture, *NoiseSplitResult, *NoiseSplitResult, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, nil, err
	}
	var fx noiseFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		return nil, nil, nil, err
	}
	psk, err := hex.DecodeString(fx.PSK)
	if err != nil {
		return nil, nil, nil, err
	}
	prologue, err := hex.DecodeString(fx.Prologue)
	if err != nil {
		return nil, nil, nil, err
	}
	eInitPriv, _ := hex.DecodeString(fx.EInitPriv)
	eRespPriv, _ := hex.DecodeString(fx.ERespPriv)
	p, _ := hex.DecodeString(fx.P)
	wantM1, _ := hex.DecodeString(fx.M1)
	wantM2, _ := hex.DecodeString(fx.M2)
	wantH, _ := hex.DecodeString(fx.H)
	wantC1, _ := hex.DecodeString(fx.C1)
	wantC2, _ := hex.DecodeString(fx.C2)

	if flipPrologue {
		prologue[len(prologue)-1] ^= 0x01
	}
	if flipPSK {
		psk[0] ^= 0x01
	}

	initHS, err := NoiseInit(psk, prologue)
	if err != nil {
		return nil, nil, nil, err
	}
	m1, err := NoiseWriteM1(initHS, []byte(fx.M1Payload), eInitPriv)
	if err != nil {
		return nil, nil, nil, err
	}
	if !bytes.Equal(m1, wantM1) {
		return nil, nil, nil, errors.New("m1 mismatch")
	}

	respHS, err := NoiseInit(psk, prologue)
	if err != nil {
		return nil, nil, nil, err
	}
	gotP1, err := NoiseReadM1(respHS, wantM1)
	if err != nil {
		return nil, nil, nil, err
	}
	if string(gotP1) != fx.M1Payload {
		return nil, nil, nil, errors.New("m1 payload mismatch")
	}
	respOut, err := NoiseWriteM2(respHS, []byte(fx.M2Payload), eRespPriv)
	if err != nil {
		return nil, nil, nil, err
	}
	if !bytes.Equal(respOut.M2, wantM2) {
		return nil, nil, nil, errors.New("m2 mismatch")
	}

	initOut, err := NoiseReadM2(initHS, wantM2)
	if err != nil {
		return nil, nil, nil, err
	}
	if string(initOut.Payload) != fx.M2Payload {
		return nil, nil, nil, errors.New("m2 payload mismatch")
	}
	if !bytes.Equal(initOut.H, wantH) || !bytes.Equal(respOut.H, wantH) {
		return nil, nil, nil, errors.New("h mismatch")
	}

	for _, pair := range []*NoiseSplitResult{initOut, respOut} {
		k1, k2 := pair.K1, pair.K2
		if swapSplit {
			k1, k2 = k2, k1
		}
		c1, err := NoiseAEADEncrypt(k1, 0, nil, p)
		if err != nil || !bytes.Equal(c1, wantC1) {
			return nil, nil, nil, errors.New("c1 mismatch")
		}
		c2, err := NoiseAEADEncrypt(k2, 0, nil, p)
		if err != nil || !bytes.Equal(c2, wantC2) {
			return nil, nil, nil, errors.New("c2 mismatch")
		}
	}
	return &fx, initOut, respOut, nil
}

func TestNoiseFixtureReplay(t *testing.T) {
	fxPath := filepath.Join(repoRoot(t), "tools", "e2e-fixture", "noise-nnpsk0.json")
	fx, initOut, respOut, err := replayNoiseFixture(fxPath, false, false, false)
	if err != nil {
		t.Fatalf("fixture replay failed: %v", err)
	}
	if fx.Suite != ProtocolName {
		t.Fatalf("unexpected suite %q", fx.Suite)
	}
	if !bytes.Equal(initOut.K1, respOut.K1) || !bytes.Equal(initOut.K2, respOut.K2) {
		t.Fatal("initiator and responder split keys differ")
	}
}

func TestNoiseFixtureNegativeControls(t *testing.T) {
	fxPath := filepath.Join(repoRoot(t), "tools", "e2e-fixture", "noise-nnpsk0.json")

	if _, _, _, err := replayNoiseFixture(fxPath, false, false, true); err == nil {
		t.Fatal("swapped k1/k2 must fail")
	}
	if _, _, _, err := replayNoiseFixture(fxPath, true, false, false); err == nil {
		t.Fatal("flipped prologue byte must fail")
	}
	if _, _, _, err := replayNoiseFixture(fxPath, false, true, false); err == nil {
		t.Fatal("flipped psk byte must fail")
	}
	missingPath := filepath.Join(t.TempDir(), "deleted-fixture.json")
	if _, _, _, err := replayNoiseFixture(missingPath, false, false, false); err == nil {
		t.Fatal("deleted/missing fixture must fail, never skip")
	}

	// Verify all-zero X25519 peer public key is rejected.
	zeroPub := make([]byte, 32)
	ePriv := mustHex(t, "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f")
	if _, err := X25519DH(ePriv, zeroPub); !errors.Is(err, ErrBadInvite) {
		t.Fatalf("expected ErrBadInvite for all-zero X25519 output, got %v", err)
	}

	// Verify Noise handshake secrets are erased after Split.
	raw, err := os.ReadFile(fxPath)
	if err != nil {
		t.Fatal(err)
	}
	var fx noiseFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	hs, err := NoiseInit(mustHex(t, fx.PSK), mustHex(t, fx.Prologue))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NoiseWriteM1(hs, []byte(fx.M1Payload), ePriv); err != nil {
		t.Fatal(err)
	}
	if _, err := NoiseReadM2(hs, mustHex(t, fx.M2)); err != nil {
		t.Fatal(err)
	}
	for name, buf := range map[string][]byte{"ck": hs.ck, "k": hs.k, "psk": hs.psk, "ePriv": hs.ePriv} {
		if !isAllZero(buf) {
			t.Fatalf("handshake secret %s was not zeroized after Split", name)
		}
	}
}

func TestProductCodeDoesNotImportFlynnNoise(t *testing.T) {
	cliDir := filepath.Join(repoRoot(t), "apps", "cli")
	cmd := exec.Command("go", "list", "-deps", "./...")
	cmd.Dir = cliDir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps failed: %v\n%s", err, out)
	}
	if strings.Contains(string(out), "github.com/flynn/noise") {
		t.Fatalf("product module apps/cli must never import github.com/flynn/noise")
	}
}

type vectorsFile struct {
	DeviceID      string `json:"device_id"`
	Invite        string `json:"invite"`
	PSK           string `json:"psk"`
	InviteID      string `json:"invite_id"`
	Prologue      string `json:"prologue"`
	H             string `json:"h"`
	K1            string `json:"k1"`
	K2            string `json:"k2"`
	Root          string `json:"root"`
	RootB64       string `json:"root_b64"`
	Kid           string `json:"kid"`
	KConf         string `json:"k_conf"`
	KRcpt         string `json:"k_rcpt"`
	KSc           string `json:"k_sc"`
	KNotes        string `json:"k_notes"`
	CRID          string `json:"crid"`
	Confirm       string `json:"confirm"`
	ReceiptOk     string `json:"receipt_ok"`
	ReceiptReject string `json:"receipt_reject"`
	SCGet         struct {
		Kid   string `json:"kid"`
		QHex  string `json:"q_hex"`
		Q     string `json:"q"`
		SCHex string `json:"sc_hex"`
		SC    string `json:"sc"`
		T     string `json:"t"`
	} `json:"sc_get"`
	Session struct {
		SCHex string `json:"sc_hex"`
		SC    string `json:"sc"`
		KA2D  string `json:"k_a2d"`
		KD2A  string `json:"k_d2a"`
	} `json:"session"`
	Blobs map[string]struct {
		Name      string         `json:"name"`
		Kind      string         `json:"kind"`
		KindByte  byte           `json:"kind_byte"`
		RIDHex    string         `json:"rid_hex"`
		RID       string         `json:"rid"`
		NHex      string         `json:"n_hex"`
		Args      map[string]any `json:"args"`
		Data      map[string]any `json:"data"`
		KMsg      string         `json:"k_msg"`
		AD        string         `json:"ad"`
		Plaintext string         `json:"plaintext"`
		Blob      string         `json:"blob"`
	} `json:"blobs"`
	Notes struct {
		Doc       map[string]any `json:"doc"`
		NHex      string         `json:"n_hex"`
		KMsg      string         `json:"k_msg"`
		AD        string         `json:"ad"`
		Plaintext string         `json:"plaintext"`
		Record    string         `json:"record"`
	} `json:"notes"`
	Cues []struct {
		Input string  `json:"input"`
		Text  string  `json:"text"`
		Marks [][]any `json:"marks"`
	} `json:"cues"`
}

func TestVectorsByteForByte(t *testing.T) {
	vecPath := filepath.Join(repoRoot(t), "tools", "e2e-fixture", "vectors.json")
	raw, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("failed to read vectors.json: %v", err)
	}
	var v vectorsFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("failed to parse vectors.json: %v", err)
	}

	fxPath := filepath.Join(repoRoot(t), "tools", "e2e-fixture", "noise-nnpsk0.json")
	fx, initOut, _, err := replayNoiseFixture(fxPath, false, false, false)
	if err != nil {
		t.Fatalf("fixture replay failed: %v", err)
	}
	if hex.EncodeToString(initOut.H) != v.H || hex.EncodeToString(initOut.K1) != v.K1 || hex.EncodeToString(initOut.K2) != v.K2 {
		t.Fatal("h/k1/k2 disagree with vectors.json")
	}

	// Derivations
	derived, err := DeriveRootAndSubkeys(initOut.H, initOut.K1, initOut.K2)
	if err != nil {
		t.Fatalf("DeriveRootAndSubkeys: %v", err)
	}
	check := func(name, got, want string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s mismatch:\n  got:  %s\n  want: %s", name, got, want)
		}
	}
	check("root", hex.EncodeToString(derived.Root), v.Root)
	check("kid", derived.KidHex, v.Kid)
	check("k_conf", hex.EncodeToString(derived.KConf), v.KConf)
	check("k_rcpt", hex.EncodeToString(derived.KRcpt), v.KRcpt)
	check("k_sc", hex.EncodeToString(derived.KSc), v.KSc)
	check("k_notes", hex.EncodeToString(derived.KNotes), v.KNotes)

	// Swapped k1/k2 must produce a different root.
	swapped, err := DeriveRootAndSubkeys(initOut.H, initOut.K2, initOut.K1)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(swapped.Root) == v.Root {
		t.Fatal("swapped k1/k2 must not produce the same root")
	}

	// High-level pairing reproduces confirm, receipt_ok, receipt_reject byte for byte.
	eInitPriv := mustHex(t, fx.EInitPriv)
	eRespPriv := mustHex(t, fx.ERespPriv)
	scBytes := mustHex(t, fx.SC)
	cridBytes := mustHex(t, v.CRID)

	ps, m1, invID, err := PairStart(v.Invite, v.DeviceID, "test-agent", PairOpts{EphemeralPriv: eInitPriv})
	if err != nil {
		t.Fatalf("PairStart: %v", err)
	}
	check("invite_id", invID, v.InviteID)
	check("m1", B64URLEncode(mustHex(t, fx.M1)), m1)

	rs, gotName, m2, err := ResponderAccept(v.Invite, v.DeviceID, m1, scBytes, PairOpts{EphemeralPriv: eRespPriv})
	if err != nil {
		t.Fatalf("ResponderAccept: %v", err)
	}
	check("agent name", gotName, "test-agent")
	check("m2", B64URLEncode(mustHex(t, fx.M2)), m2)

	ps2, confirm, scStr, err := PairOffer(ps, m2, PairOpts{CRID: cridBytes})
	if err != nil {
		t.Fatalf("PairOffer: %v", err)
	}
	check("confirm", confirm, v.Confirm)
	check("sc", scStr, v.Session.SC)

	if err := ResponderVerifyConfirm(rs, confirm); err != nil {
		t.Fatalf("ResponderVerifyConfirm: %v", err)
	}
	rcptOk, err := ResponderReceipt(rs, true)
	if err != nil {
		t.Fatalf("ResponderReceipt(true): %v", err)
	}
	check("receipt_ok", rcptOk, v.ReceiptOk)

	rsRej, _, _, err := ResponderAccept(v.Invite, v.DeviceID, m1, scBytes, PairOpts{EphemeralPriv: eRespPriv})
	if err != nil {
		t.Fatal(err)
	}
	if err := ResponderVerifyConfirm(rsRej, confirm); err != nil {
		t.Fatal(err)
	}
	rcptRej, err := ResponderReceipt(rsRej, false)
	if err != nil {
		t.Fatal(err)
	}
	check("receipt_reject", rcptRej, v.ReceiptReject)

	link, err := PairFinish(ps2, rcptOk, PairOpts{PairedAt: "2026-12-06T00:00:00.000Z"})
	if err != nil {
		t.Fatalf("PairFinish: %v", err)
	}
	check("link.root", link.Root, v.RootB64)
	check("link.kid", link.Kid, v.Kid)

	// sc.get
	now := time.Unix(1700000000, 0)
	qMsg, err := SCQuery(link, mustHex(t, v.SCGet.QHex))
	if err != nil {
		t.Fatal(err)
	}
	qMsg.At = now
	check("sc_get.q", qMsg.Q, v.SCGet.Q)
	scRep, err := SCAnswer(link, qMsg.Q, scBytes)
	if err != nil {
		t.Fatal(err)
	}
	check("sc_get.sc", scRep.SC, v.SCGet.SC)
	check("sc_get.t", scRep.T, v.SCGet.T)
	gotSC, err := SCVerify(link, qMsg, scRep, now.Add(time.Second))
	if err != nil {
		t.Fatalf("SCVerify: %v", err)
	}
	check("sc_get.verified", gotSC, v.SCGet.SC)

	// Session keys
	kA2d, kD2a, err := DeriveSessionKeys(derived.Root, scBytes)
	if err != nil {
		t.Fatal(err)
	}
	check("k_a2d", hex.EncodeToString(kA2d), v.Session.KA2D)
	check("k_d2a", hex.EncodeToString(kD2a), v.Session.KD2A)

	// All 5 blobs
	reqVec := v.Blobs["request"]
	reqBlob, reqRID, err := Seal(link, v.Session.SC, reqVec.Name, reqVec.Args, SealOpts{
		RID: mustHex(t, reqVec.RIDHex),
		N:   mustHex(t, reqVec.NHex),
	})
	if err != nil {
		t.Fatalf("Seal request: %v", err)
	}
	check("blobs.request.rid", reqRID, reqVec.RID)
	check("blobs.request.blob", reqBlob, reqVec.Blob)
	openedReq, err := OpenRequest(link, reqVec.Name, reqBlob)
	if err != nil {
		t.Fatalf("OpenRequest: %v", err)
	}
	check("openedReq.rid", openedReq.RID, reqVec.RID)
	if openedReq.Args["text"] != "hello" {
		t.Fatalf("unexpected openedReq args: %v", openedReq.Args)
	}

	for _, k := range []string{"ack", "result", "event", "final"} {
		bv := v.Blobs[k]
		gotBlob, err := SealReply(link, v.Session.SC, bv.Kind, bv.Name, bv.RID, bv.Data, SealOpts{N: mustHex(t, bv.NHex)})
		if err != nil {
			t.Fatalf("SealReply %s: %v", k, err)
		}
		check("blobs."+k+".blob", gotBlob, bv.Blob)
		opened, err := Open(link, bv.Name, gotBlob, bv.RID)
		if err != nil {
			t.Fatalf("Open %s: %v", k, err)
		}
		check("blobs."+k+".kind", opened.Kind, bv.Kind)
		if opened.KindByte != bv.KindByte {
			t.Fatalf("kindByte mismatch for %s", k)
		}
	}

	// Notes record
	gotNotes, err := NotesSeal(link, v.Notes.Doc, mustHex(t, v.Notes.NHex))
	if err != nil {
		t.Fatalf("NotesSeal: %v", err)
	}
	check("notes.record", gotNotes, v.Notes.Record)
	openedDoc, err := NotesOpen(link, gotNotes)
	if err != nil {
		t.Fatalf("NotesOpen: %v", err)
	}
	if openedDoc["greeting"] != "hello" || openedDoc["theme"] != "calm" {
		t.Fatalf("unexpected notes doc: %v", openedDoc)
	}

	// ParseCues goldens
	for i, c := range v.Cues {
		got := ParseCues(c.Input)
		if got.Text != c.Text {
			t.Fatalf("cue[%d] text mismatch for %q: got %q want %q", i, c.Input, got.Text, c.Text)
		}
		if len(got.Marks) != len(c.Marks) {
			t.Fatalf("cue[%d] marks len mismatch for %q: got %v want %v", i, c.Input, got.Marks, c.Marks)
		}
		for j, m := range got.Marks {
			wantWord := int(c.Marks[j][0].(float64))
			wantName := c.Marks[j][1].(string)
			if m.Word != wantWord || m.Name != wantName {
				t.Fatalf("cue[%d] mark[%d] mismatch: got %v want [%d %s]", i, j, m, wantWord, wantName)
			}
		}
	}
}

func makePairedLink(t *testing.T, deviceID string) (Link, string) {
	t.Helper()
	s, _ := randBytes(32)
	inv, err := FormatInvite(s)
	if err != nil {
		t.Fatal(err)
	}
	sc, _ := randBytes(16)
	ps, m1, _, err := PairStart(inv, deviceID, "agent-1")
	if err != nil {
		t.Fatal(err)
	}
	rs, _, m2, err := ResponderAccept(inv, deviceID, m1, sc)
	if err != nil {
		t.Fatal(err)
	}
	ps2, conf, scStr, err := PairOffer(ps, m2)
	if err != nil {
		t.Fatal(err)
	}
	if err := ResponderVerifyConfirm(rs, conf); err != nil {
		t.Fatal(err)
	}
	rcpt, err := ResponderReceipt(rs, true)
	if err != nil {
		t.Fatal(err)
	}
	link, err := PairFinish(ps2, rcpt)
	if err != nil {
		t.Fatal(err)
	}
	return link, scStr
}

func TestPairingSecurityAndNoTrafficGCM(t *testing.T) {
	trafficCalls := 0
	SetTrafficSealObserver(func(dir, kind byte, name string) {
		trafficCalls++
	})
	defer SetTrafficSealObserver(nil)

	s, _ := randBytes(32)
	inv, _ := FormatInvite(s)
	sc, _ := randBytes(16)
	devID := "molty-0123456789abcdef0123456789abcdef"

	ps, m1, _, err := PairStart(inv, devID, "agent-a")
	if err != nil {
		t.Fatal(err)
	}
	rs, _, m2, err := ResponderAccept(inv, devID, m1, sc)
	if err != nil {
		t.Fatal(err)
	}
	ps2, conf, scStr, err := PairOffer(ps, m2)
	if err != nil {
		t.Fatal(err)
	}
	if err := ResponderVerifyConfirm(rs, conf); err != nil {
		t.Fatal(err)
	}
	rcptOk, err := ResponderReceipt(rs, true)
	if err != nil {
		t.Fatal(err)
	}

	// Spy must count zero traffic GCM sealer calls across the entire pairing flow.
	if trafficCalls != 0 {
		t.Fatalf("expected 0 traffic GCM calls during pairing, got %d", trafficCalls)
	}

	// Owner rejects (valid 0x00 receipt), missing receipt, another pairing's receipt, confirm tag as receipt: all ErrNotConfirmed.
	rsRej, _, m2Rej, _ := ResponderAccept(inv, devID, m1, sc)
	psRejStart, m1Rej, _, _ := PairStart(inv, devID, "agent-b")
	rsRej2, _, m2Rej2, _ := ResponderAccept(inv, devID, m1Rej, sc)
	psRej2, confRej2, _, _ := PairOffer(psRejStart, m2Rej2)
	_ = ResponderVerifyConfirm(rsRej2, confRej2)
	otherApproved, _ := ResponderReceipt(rsRej2, true)
	_, _ = rsRej, m2Rej

	// Rejected 0x00 receipt for this exact pairing:
	psRejTestStart, m1RejTest, _, _ := PairStart(inv, devID, "agent-rej")
	rsRejTest, _, m2RejTest, _ := ResponderAccept(inv, devID, m1RejTest, sc)
	psRejTest, confRejTest, _, _ := PairOffer(psRejTestStart, m2RejTest)
	_ = ResponderVerifyConfirm(rsRejTest, confRejTest)
	rcptRejected, _ := ResponderReceipt(rsRejTest, false)
	if _, err := PairFinish(psRejTest, rcptRejected); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("rejected receipt must fail with ErrNotConfirmed, got %v", err)
	}

	// Missing receipt (commit failed / withheld):
	if _, err := PairFinish(ps2, ""); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("missing receipt must fail with ErrNotConfirmed, got %v", err)
	}
	// Another pairing's approved receipt:
	if _, err := PairFinish(ps2, otherApproved); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("another pairing's receipt must fail with ErrNotConfirmed, got %v", err)
	}
	// Confirm tag as receipt (raw and prefixed with 0x01):
	confRaw, _ := B64URLDecode(conf, CodeBadSeal)
	fakeRcpt := append([]byte{0x01}, confRaw[16:]...)
	if _, err := PairFinish(ps2, conf); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("confirm passed as receipt must fail with ErrNotConfirmed, got %v", err)
	}
	if _, err := PairFinish(ps2, B64URLEncode(fakeRcpt)); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("0x01||confirmTag must fail with ErrNotConfirmed, got %v", err)
	}
	_ = psRej2

	// Real approved receipt succeeds and still 0 traffic GCM calls.
	link, err := PairFinish(ps2, rcptOk)
	if err != nil {
		t.Fatalf("PairFinish failed: %v", err)
	}
	if trafficCalls != 0 {
		t.Fatalf("expected 0 traffic GCM calls after PairFinish, got %d", trafficCalls)
	}

	// First traffic seal increments the spy (proving the spy works!).
	if _, _, err := Seal(link, scStr, "show", map[string]any{"text": "hi"}); err != nil {
		t.Fatal(err)
	}
	if trafficCalls != 1 {
		t.Fatalf("expected 1 traffic GCM call after Seal, got %d", trafficCalls)
	}

	// Invalid invites rejected.
	for _, bad := range []string{"", "ABCDEF12", "mi1.short", "mi2." + inv[4:], "mi1." + strings.Repeat("!", 43)} {
		if _, _, _, err := PairStart(bad, devID, "a"); !errors.Is(err, ErrBadInvite) {
			t.Fatalf("invite %q must fail with ErrBadInvite, got %v", bad, err)
		}
	}
}

func TestSCGetRules(t *testing.T) {
	link, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	scBytes, _ := randBytes(16)
	t0 := time.Unix(1700000000, 0)
	q, err := SCQuery(link)
	if err != nil {
		t.Fatal(err)
	}
	q.At = t0
	rep, err := SCAnswer(link, q.Q, scBytes)
	if err != nil {
		t.Fatal(err)
	}

	if got, err := SCVerify(link, q, rep, t0.Add(10*time.Second)); err != nil || got != B64URLEncode(scBytes) {
		t.Fatalf("SCVerify at 10s failed: %v", err)
	}
	if _, err := SCVerify(link, q, rep, t0.Add(10*time.Second+time.Millisecond)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify >10s must fail with ErrBadSeal, got %v", err)
	}
	if _, err := SCVerify(link, q, rep, t0.Add(-time.Millisecond)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify before sentAt must fail with ErrBadSeal, got %v", err)
	}

	// Wrong q, wrong device_id, wrong kid, tampered tag all fail.
	q2, _ := SCQuery(link)
	q2.At = t0
	if _, err := SCVerify(link, q2, rep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatal("wrong q must fail")
	}
	otherDev := link
	otherDev.DeviceID = "molty-fedcba9876543210fedcba9876543210"
	if _, err := SCVerify(otherDev, q, rep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatal("wrong device_id must fail")
	}
	tRaw, _ := B64URLDecode(rep.T, CodeBadSeal)
	tRaw[0] ^= 0x80
	badRep := SCReplyMsg{SC: rep.SC, T: B64URLEncode(tRaw)}
	if _, err := SCVerify(link, q, badRep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatal("tampered tag must fail")
	}

	if !SCIsFresh(t0, t0.Add(SCFreshWindow-time.Millisecond)) {
		t.Fatal("sc should be fresh before 4 min")
	}
	if SCIsFresh(t0, t0.Add(SCFreshWindow)) {
		t.Fatal("sc should expire at 4 min")
	}
}

func TestBlobBindingAndLimits(t *testing.T) {
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherLink, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherDev := link
	otherDev.DeviceID = "molty-fedcba9876543210fedcba9876543210"

	blob, rid, err := Seal(link, sc, "show", map[string]any{"text": "secret"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenRequest(otherDev, "show", blob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("moved to another device must fail")
	}
	if _, err := OpenRequest(otherLink, "show", blob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("moved to another slot must fail")
	}
	if _, err := OpenRequest(link, "ask", blob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("renamed command must fail")
	}
	if _, err := Open(link, "show", blob, rid); !errors.Is(err, ErrBadSeal) {
		t.Fatal("request opened as reply (wrong direction/kind) must fail")
	}

	replyBlob, err := SealReply(link, sc, "result", "show", rid, map[string]any{"ok": true})
	if err != nil {
		t.Fatal(err)
	}
	otherRIDBytes, _ := randBytes(16)
	if _, err := Open(link, "show", replyBlob, B64URLEncode(otherRIDBytes)); !errors.Is(err, ErrBadSeal) {
		t.Fatal("reply opened under wrong rid must fail")
	}
	if _, err := OpenRequest(link, "show", replyBlob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("reply opened as request must fail")
	}

	// Flip header kind byte
	rawReply, _ := B64URLDecode(replyBlob, CodeBadSeal)
	rawReply[1] = KindFinal
	if _, err := Open(link, "show", B64URLEncode(rawReply), rid); !errors.Is(err, ErrBadSeal) {
		t.Fatal("modified header kind must fail")
	}

	// Size limits: synthetic 32,768-byte arguments fit 33,792 padded and frame < 64 KiB.
	synthVal := strings.Repeat("a", 32768-len(`{"x":""}`))
	synthBlob, _, err := Seal(link, sc, "show", map[string]any{"x": synthVal})
	if err != nil {
		t.Fatalf("32,768-byte args must fit: %v", err)
	}
	if len(synthBlob) >= 65536 {
		t.Fatalf("sealed blob base64 length %d exceeds 64 KiB", len(synthBlob))
	}

	// Exact ceiling (33,792 bytes plaintext) fits; one byte more (33,793) fails with ErrTooLarge.
	overhead := len(`{"args":{"x":""},"rid":"`) + 22 + len(`"}`)
	exactVal := strings.Repeat("b", MaxSealedPlaintext-overhead)
	if _, _, err := Seal(link, sc, "show", map[string]any{"x": exactVal}); err != nil {
		t.Fatalf("exact 33,792-byte plaintext must fit: %v", err)
	}
	overVal := exactVal + "b"
	if _, _, err := Seal(link, sc, "show", map[string]any{"x": overVal}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("33,793-byte plaintext must fail with ErrTooLarge, got %v", err)
	}

	// Private client refuses atlas.load with ErrPrivateMode.
	if IsPrivateAllowed("atlas.load") {
		t.Fatal("atlas.load must not be in private allowlist")
	}
	if _, err := NewPendingRequest(link, sc, time.Now(), "atlas.load", map[string]any{}); !errors.Is(err, ErrPrivateMode) {
		t.Fatalf("atlas.load must fail with ErrPrivateMode, got %v", err)
	}
}

func TestNotesBindingAndLimits(t *testing.T) {
	link, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherSlot, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherDev := link
	otherDev.DeviceID = "molty-fedcba9876543210fedcba9876543210"

	rec, err := NotesSeal(link, map[string]any{"k": "v"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NotesOpen(otherSlot, rec); !errors.Is(err, ErrBadSeal) {
		t.Fatal("notes copied to another kid must fail")
	}
	if _, err := NotesOpen(otherDev, rec); !errors.Is(err, ErrBadSeal) {
		t.Fatal("notes copied to another device must fail")
	}

	// Exact 6,080-byte document fits under 8 KiB (8192 bytes) after encoding; +1 byte fails ErrTooLarge.
	exactVal := strings.Repeat("n", MaxNotesPlaintext-len(`{"d":""}`))
	bigRec, err := NotesSeal(link, map[string]any{"d": exactVal})
	if err != nil {
		t.Fatalf("6,080-byte notes doc must fit: %v", err)
	}
	if len(bigRec) > 8192 {
		t.Fatalf("6,080-byte notes record encoded to %d bytes (> 8192)", len(bigRec))
	}
	got, err := NotesOpen(link, bigRec)
	if err != nil || got["d"] != exactVal {
		t.Fatalf("NotesOpen on max doc failed: %v", err)
	}
	if _, err := NotesSeal(link, map[string]any{"d": exactVal + "n"}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("6,081-byte notes doc must fail with ErrTooLarge, got %v", err)
	}
}

func TestReplayRetryAndCompletion(t *testing.T) {
	link, sc1 := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	sc2Bytes, _ := randBytes(16)
	sc2 := B64URLEncode(sc2Bytes)
	sc3Bytes, _ := randBytes(16)
	sc3 := B64URLEncode(sc3Bytes)

	// Board-side replay window across session roll and slot isolation.
	winA, err := NewReplayWindow(sc1)
	if err != nil {
		t.Fatal(err)
	}
	winB, err := NewReplayWindow(sc1)
	if err != nil {
		t.Fatal(err)
	}

	rid1Bytes, _ := randBytes(16)
	rid1 := B64URLEncode(rid1Bytes)
	if err := winA.CheckAndReserve(sc1, rid1); err != nil {
		t.Fatal(err)
	}
	if err := winA.CheckAndReserve(sc1, rid1); !errors.Is(err, ErrReplay) {
		t.Fatalf("duplicate rid in same session must be ErrReplay, got %v", err)
	}

	// Roll session; same rid under new session OR old session is still ErrReplay!
	if err := winA.Roll(sc2); err != nil {
		t.Fatal(err)
	}
	if err := winA.CheckAndReserve(sc2, rid1); !errors.Is(err, ErrReplay) {
		t.Fatalf("same rid delivered under both live sessions must be ErrReplay, got %v", err)
	}
	if err := winA.CheckAndReserve(sc1, rid1); !errors.Is(err, ErrReplay) {
		t.Fatalf("same rid under previous live session must be ErrReplay, got %v", err)
	}

	// Unknown/pre-restart sc is ErrStaleSession and never clears the replay sets.
	if err := winA.CheckAndReserve(sc3, rid1); !errors.Is(err, ErrStaleSession) {
		t.Fatalf("unknown sc must be ErrStaleSession, got %v", err)
	}
	if err := winA.CheckAndReserve(sc2, rid1); !errors.Is(err, ErrReplay) {
		t.Fatal("stale_session must not clear replay sets")
	}

	// Slot B flood hits ErrBusy at 129 while slot A still catches rid1 replay.
	for i := 0; i < ReplaySetMax; i++ {
		r, _ := randBytes(16)
		if err := winB.CheckAndReserve(sc1, B64URLEncode(r)); err != nil {
			t.Fatalf("slot B reserve %d failed: %v", i, err)
		}
	}
	extra, _ := randBytes(16)
	if err := winB.CheckAndReserve(sc1, B64URLEncode(extra)); !errors.Is(err, ErrBusy) {
		t.Fatalf("129th rid in slot B must be ErrBusy, got %v", err)
	}
	if err := winA.CheckAndReserve(sc1, rid1); !errors.Is(err, ErrReplay) {
		t.Fatal("slot B flood must not affect slot A replay set")
	}

	// SeqTracker
	seq := NewSeqTracker()
	if err := seq.Accept(sc1, 1); err != nil {
		t.Fatal(err)
	}
	if err := seq.Accept(sc1, 2); err != nil {
		t.Fatal(err)
	}
	if err := seq.Accept(sc1, 2); !errors.Is(err, ErrReplay) {
		t.Fatalf("duplicate seq must be ErrReplay, got %v", err)
	}
	if err := seq.Accept(sc1, 1); !errors.Is(err, ErrReplay) {
		t.Fatalf("lower seq must be ErrReplay, got %v", err)
	}
	if err := seq.Accept(sc1, 0); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("seq 0 must be ErrBadSeal, got %v", err)
	}

	// PendingRequest: mutation never resealed after send; identical blob resent while fresh; outcome_unknown once expired.
	t0 := time.Unix(1700000000, 0)
	req, err := NewPendingRequest(link, sc1, t0, "show", map[string]any{"text": "hi"})
	if err != nil {
		t.Fatal(err)
	}
	b1, err := req.BlobForSend(t0.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	b2, err := req.BlobForSend(t0.Add(2 * time.Minute))
	if err != nil || b2 != b1 {
		t.Fatalf("mutation retry while sc fresh must return identical blob")
	}
	if err := req.ResealRead(sc2, t0.Add(3*time.Minute)); !errors.Is(err, ErrOutcomeUnknown) {
		t.Fatalf("resealing a sent mutation must fail with ErrOutcomeUnknown, got %v", err)
	}
	if _, err := req.BlobForSend(t0.Add(SCFreshWindow)); !errors.Is(err, ErrOutcomeUnknown) {
		t.Fatalf("expired mutation retry must fail with ErrOutcomeUnknown, got %v", err)
	}

	// Read may be resealed with fresh sc and rid.
	readReq, err := NewPendingRequest(link, sc1, t0, "status", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	oldRID := readReq.RID
	_, _ = readReq.BlobForSend(t0.Add(time.Second))
	if err := readReq.ResealRead(sc2, t0.Add(5*time.Minute)); err != nil {
		t.Fatalf("resealing a read must succeed: %v", err)
	}
	if readReq.RID == oldRID || readReq.SC != sc2 {
		t.Fatal("resealed read must get a new rid and sc")
	}

	// Completion rules: ask ignores ack as non-terminal, completes once on final answer.
	askReq, err := NewPendingRequest(link, sc1, t0, "ask", map[string]any{"text": "ok?"})
	if err != nil {
		t.Fatal(err)
	}
	ackBlob, _ := SealReply(link, sc1, "ack", "ask", askReq.RID, map[string]any{"id": "a1"})
	ansBlob, _ := SealReply(link, sc1, "final", "answer", askReq.RID, map[string]any{"index": 1})

	outAck, err := askReq.AcceptReply("ask", ackBlob)
	if err != nil || !outAck.Accepted || outAck.Terminal || askReq.Done {
		t.Fatalf("ask ack must be accepted non-terminal: %+v", outAck)
	}
	outAns, err := askReq.AcceptReply("answer", ansBlob)
	if err != nil || !outAns.Accepted || !outAns.Terminal || !askReq.Done {
		t.Fatalf("ask final answer must be terminal: %+v", outAns)
	}
	// Reordered ack and duplicate answer after completion are duplicates.
	outLateAck, err := askReq.AcceptReply("ask", ackBlob)
	if err != nil || outLateAck.Accepted || !outLateAck.Duplicate {
		t.Fatalf("late ack after completion must be duplicate: %+v", outLateAck)
	}
	outDupAns, err := askReq.AcceptReply("answer", ansBlob)
	if err != nil || outDupAns.Accepted || !outDupAns.Duplicate {
		t.Fatalf("duplicate answer must be ignored: %+v", outDupAns)
	}

	// pkg.install: ack is non-terminal; final end is terminal.
	pkgReq, err := NewPendingRequest(link, sc1, t0, "pkg.install", map[string]any{"id": "cat"})
	if err != nil {
		t.Fatal(err)
	}
	pkgAck, _ := SealReply(link, sc1, "ack", "pkg.install", pkgReq.RID, map[string]any{"id": "cat"})
	pkgEnd, _ := SealReply(link, sc1, "final", "end", pkgReq.RID, map[string]any{"state": "declined"})
	o1, err := pkgReq.AcceptReply("pkg.install", pkgAck)
	if err != nil || o1.Terminal || pkgReq.Done {
		t.Fatal("pkg.install ack must not be terminal")
	}
	o2, err := pkgReq.AcceptReply("end", pkgEnd)
	if err != nil || !o2.Terminal || !pkgReq.Done {
		t.Fatal("pkg.install end must be terminal")
	}
}
