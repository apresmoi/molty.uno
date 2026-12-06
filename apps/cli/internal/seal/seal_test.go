// SPDX-License-Identifier: MIT
package seal

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Compile-time checks: public seal/pair/sc methods accept no caller-supplied nonce or randomness.
var (
	_ func(Link, string, string, map[string]any, ...PrivateCommandOpts) (string, string, error) = Seal
	_ func(Link, string, string, string, string, map[string]any) (string, error)                = SealReply
	_ func(Link, map[string]any) (string, error)                                                = NotesSeal
	_ func(string, string, string) (*PairState, string, string, error)                          = PairStart
	_ func(*PairState, string) (*PairState, string, string, error)                              = PairOffer
	_ func(string, string, string, []byte) (*ResponderState, string, string, error)             = ResponderAccept
	_ func(Link) (SCQueryMsg, error)                                                            = SCQuery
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
	C1N1           string `json:"c1_n1"`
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

func replayNoiseFixture(path string, flipPrologue, flipPSK, swapSplit bool) (*noiseFixture, *noiseSplitResult, *noiseSplitResult, error) {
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
	wantC1N1, _ := hex.DecodeString(fx.C1N1)
	wantC2, _ := hex.DecodeString(fx.C2)

	if flipPrologue {
		prologue[len(prologue)-1] ^= 0x01
	}
	if flipPSK {
		psk[0] ^= 0x01
	}

	initHS, err := noiseInit(psk, prologue)
	if err != nil {
		return nil, nil, nil, err
	}
	m1, err := noiseWriteM1(initHS, []byte(fx.M1Payload), eInitPriv)
	if err != nil {
		return nil, nil, nil, err
	}
	if !bytes.Equal(m1, wantM1) {
		return nil, nil, nil, errors.New("m1 mismatch")
	}

	respHS, err := noiseInit(psk, prologue)
	if err != nil {
		return nil, nil, nil, err
	}
	gotP1, err := noiseReadM1(respHS, wantM1)
	if err != nil {
		return nil, nil, nil, err
	}
	if string(gotP1) != fx.M1Payload {
		return nil, nil, nil, errors.New("m1 payload mismatch")
	}
	respOut, err := noiseWriteM2(respHS, []byte(fx.M2Payload), eRespPriv)
	if err != nil {
		return nil, nil, nil, err
	}
	if !bytes.Equal(respOut.M2, wantM2) {
		return nil, nil, nil, errors.New("m2 mismatch")
	}

	initOut, err := noiseReadM2(initHS, wantM2)
	if err != nil {
		return nil, nil, nil, err
	}
	if string(initOut.Payload) != fx.M2Payload {
		return nil, nil, nil, errors.New("m2 payload mismatch")
	}
	if !bytes.Equal(initOut.H, wantH) || !bytes.Equal(respOut.H, wantH) {
		return nil, nil, nil, errors.New("h mismatch")
	}

	for _, pair := range []*noiseSplitResult{initOut, respOut} {
		k1, k2 := pair.K1, pair.K2
		if swapSplit {
			k1, k2 = k2, k1
		}
		c1, err := noiseAEADEncrypt(k1, 0, nil, p)
		if err != nil || !bytes.Equal(c1, wantC1) {
			return nil, nil, nil, errors.New("c1 mismatch")
		}
		c1n1, err := noiseAEADEncrypt(k1, 1, nil, p)
		if err != nil || !bytes.Equal(c1n1, wantC1N1) {
			return nil, nil, nil, errors.New("c1_n1 mismatch")
		}
		c2, err := noiseAEADEncrypt(k2, 0, nil, p)
		if err != nil || !bytes.Equal(c2, wantC2) {
			return nil, nil, nil, errors.New("c2 mismatch")
		}
	}
	return &fx, initOut, respOut, nil
}

func TestNoiseFixtureReplayAndCounterOneOracle(t *testing.T) {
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
	// Confirm little-endian counter 1 does not match the big-endian c1_n1 oracle.
	var leNonce [12]byte
	binary.LittleEndian.PutUint64(leNonce[4:], 1)
	leCt, err := aesGCMEncrypt(initOut.K1, leNonce[:], nil, mustHex(t, fx.P), CodeBadInvite)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(leCt) == fx.C1N1 {
		t.Fatal("little-endian counter 1 must not match big-endian c1_n1")
	}
}

func TestNoiseFixtureNegativeControlsAndCleanup(t *testing.T) {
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

	zeroPub := make([]byte, 32)
	ePriv := mustHex(t, "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f")
	if _, err := X25519DH(ePriv, zeroPub); !errors.Is(err, ErrBadInvite) {
		t.Fatalf("expected ErrBadInvite for all-zero X25519 output, got %v", err)
	}

	raw, err := os.ReadFile(fxPath)
	if err != nil {
		t.Fatal(err)
	}
	var fx noiseFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	hs, err := noiseInit(mustHex(t, fx.PSK), mustHex(t, fx.Prologue))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := noiseWriteM1(hs, []byte(fx.M1Payload), ePriv); err != nil {
		t.Fatal(err)
	}
	if _, err := noiseReadM2(hs, mustHex(t, fx.M2)); err != nil {
		t.Fatal(err)
	}
	for name, buf := range map[string][]byte{"ck": hs.ck, "k": hs.k, "psk": hs.psk, "ePriv": hs.ePriv} {
		if !isAllZero(buf) {
			t.Fatalf("handshake secret %s was not zeroized after Split", name)
		}
	}

	// Bad m1 tag zeroes responder handshake state.
	respHS, err := noiseInit(mustHex(t, fx.PSK), mustHex(t, fx.Prologue))
	if err != nil {
		t.Fatal(err)
	}
	badM1 := mustHex(t, fx.M1)
	badM1[len(badM1)-1] ^= 0xff
	if _, err := noiseReadM1(respHS, badM1); !errors.Is(err, ErrBadInvite) {
		t.Fatalf("expected ErrBadInvite on bad m1 tag, got %v", err)
	}
	for name, buf := range map[string][]byte{"ck": respHS.ck, "k": respHS.k, "psk": respHS.psk} {
		if !isAllZero(buf) {
			t.Fatalf("responder secret %s was not zeroized after bad m1", name)
		}
	}

	// Failed PairOffer retires initiator state so a follow-up PairOffer with valid m2 fails.
	ps, _, _, err := pairStartWithKey(fx.Invite, fx.DeviceID, "test-agent", ePriv)
	if err != nil {
		t.Fatal(err)
	}
	badM2 := mustHex(t, fx.M2)
	badM2[len(badM2)-1] ^= 0x01
	if _, _, _, err := PairOffer(ps, B64URLEncode(badM2)); !errors.Is(err, ErrBadInvite) {
		t.Fatalf("expected ErrBadInvite on bad m2, got %v", err)
	}
	if _, _, _, err := PairOffer(ps, B64URLEncode(mustHex(t, fx.M2))); !errors.Is(err, ErrBadInvite) {
		t.Fatalf("retired PairState must fail subsequent PairOffer, got %v", err)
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
	CanonicalJSON []struct {
		Value any    `json:"value"`
		Hex   string `json:"hex"`
	} `json:"canonical_json"`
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
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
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

	swapped, err := DeriveRootAndSubkeys(initOut.H, initOut.K2, initOut.K1)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(swapped.Root) == v.Root {
		t.Fatal("swapped k1/k2 must not produce the same root")
	}

	eInitPriv := mustHex(t, fx.EInitPriv)
	eRespPriv := mustHex(t, fx.ERespPriv)
	scBytes := mustHex(t, fx.SC)
	cridBytes := mustHex(t, v.CRID)

	ps, m1, invID, err := pairStartWithKey(v.Invite, v.DeviceID, "test-agent", eInitPriv)
	if err != nil {
		t.Fatalf("pairStartWithKey: %v", err)
	}
	check("invite_id", invID, v.InviteID)
	check("m1", B64URLEncode(mustHex(t, fx.M1)), m1)

	rs, gotName, m2, err := responderAcceptWithKey(v.Invite, v.DeviceID, m1, scBytes, eRespPriv)
	if err != nil {
		t.Fatalf("responderAcceptWithKey: %v", err)
	}
	check("agent name", gotName, "test-agent")
	check("m2", B64URLEncode(mustHex(t, fx.M2)), m2)

	ps2, confirm, scStr, err := pairOfferWithCRID(ps, m2, cridBytes)
	if err != nil {
		t.Fatalf("pairOfferWithCRID: %v", err)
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

	rsRej, _, _, err := responderAcceptWithKey(v.Invite, v.DeviceID, m1, scBytes, eRespPriv)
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
	if !isAllZero(rsRej.root) {
		t.Fatal("declined responder must zeroize unused root")
	}

	link, err := PairFinish(ps2, rcptOk, PairFinishOpts{PairedAt: "2026-12-06T00:00:00.000Z"})
	if err != nil {
		t.Fatalf("PairFinish: %v", err)
	}
	check("link.root", link.Root, v.RootB64)
	check("link.kid", link.Kid, v.Kid)

	now := time.Unix(1700000000, 0)
	qMsg, err := scQueryWithQ(link, mustHex(t, v.SCGet.QHex), now)
	if err != nil {
		t.Fatal(err)
	}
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

	kA2d, kD2a, err := DeriveSessionKeys(derived.Root, scBytes)
	if err != nil {
		t.Fatal(err)
	}
	check("k_a2d", hex.EncodeToString(kA2d), v.Session.KA2D)
	check("k_d2a", hex.EncodeToString(kD2a), v.Session.KD2A)

	reqVec := v.Blobs["request"]
	reqBlob, reqRID, err := sealWithRandom(link, v.Session.SC, reqVec.Name, reqVec.Args, mustHex(t, reqVec.RIDHex), mustHex(t, reqVec.NHex))
	if err != nil {
		t.Fatalf("sealWithRandom request: %v", err)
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
		gotBlob, err := sealReplyWithRandom(link, v.Session.SC, bv.Kind, bv.Name, bv.RID, bv.Data, mustHex(t, bv.NHex))
		if err != nil {
			t.Fatalf("sealReplyWithRandom %s: %v", k, err)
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

	gotNotes, err := notesSealWithRandom(link, v.Notes.Doc, mustHex(t, v.Notes.NHex))
	if err != nil {
		t.Fatalf("notesSealWithRandom: %v", err)
	}
	check("notes.record", gotNotes, v.Notes.Record)
	openedDoc, err := NotesOpen(link, gotNotes)
	if err != nil {
		t.Fatalf("NotesOpen: %v", err)
	}
	if openedDoc["greeting"] != "hello" || openedDoc["theme"] != "calm" {
		t.Fatalf("unexpected notes doc: %v", openedDoc)
	}

	// Canonical JSON vectors
	for i, c := range v.CanonicalJSON {
		gotBytes, err := CanonicalJSON(c.Value)
		if err != nil {
			t.Fatalf("canonical_json[%d] failed: %v", i, err)
		}
		if hex.EncodeToString(gotBytes) != c.Hex {
			t.Fatalf("canonical_json[%d] mismatch:\n  got:  %s\n  want: %s", i, hex.EncodeToString(gotBytes), c.Hex)
		}
	}

	// ParseCues goldens: compare serialized show arguments (wire shape) as well as fields.
	for i, c := range v.Cues {
		got := ParseCues(c.Input)
		gotArgs, err := CanonicalJSON(map[string]any{"text": got.Text, "marks": got.Marks})
		if err != nil {
			t.Fatalf("cue[%d] CanonicalJSON(got): %v", i, err)
		}
		wantMarks := c.Marks
		if wantMarks == nil {
			wantMarks = [][]any{}
		}
		wantArgs, err := CanonicalJSON(map[string]any{"text": c.Text, "marks": wantMarks})
		if err != nil {
			t.Fatalf("cue[%d] CanonicalJSON(want): %v", i, err)
		}
		if string(gotArgs) != string(wantArgs) {
			t.Fatalf("cue[%d] show args mismatch for %q:\n  got:  %s\n  want: %s", i, c.Input, gotArgs, wantArgs)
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

func sealRawReplyBytes(t *testing.T, link Link, scB64, name, ridB64 string, raw []byte) string {
	t.Helper()
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		t.Fatal(err)
	}
	scBytes, _ := decodeFixedB64(scB64, 16, CodeBadSeal)
	ridBytes, _ := decodeFixedB64(ridB64, 16, CodeBadSeal)
	nBytes, _ := randBytes(16)
	header := BuildBlobHeader(KindResult, kidBytes, scBytes, nBytes)
	ad := BuildBlobAD(DirD2A, devBytes, []byte(name), ridBytes, header)
	padded, err := padPlaintext(raw, MaxSealedPlaintext)
	if err != nil {
		t.Fatal(err)
	}
	kMsg := deriveTrafficMsgKey(rootBytes, scBytes, DirD2A, nBytes)
	defer Zeroize(kMsg)
	ct, err := aesGCMEncrypt(kMsg, zeroNonce12, ad, padded, CodeBadSeal)
	if err != nil {
		t.Fatal(err)
	}
	return B64URLEncode(append(header, ct...))
}

func sealRawReplyJSON(t *testing.T, link Link, scB64, name, ridB64, rawJSON string) string {
	t.Helper()
	return sealRawReplyBytes(t, link, scB64, name, ridB64, []byte(rawJSON))
}

func sealRawRequestBytes(t *testing.T, link Link, scB64, name string, raw []byte) string {
	t.Helper()
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		t.Fatal(err)
	}
	scBytes, _ := decodeFixedB64(scB64, 16, CodeBadSeal)
	nBytes, _ := randBytes(16)
	header := BuildBlobHeader(KindRequest, kidBytes, scBytes, nBytes)
	ad := BuildBlobAD(DirA2D, devBytes, []byte(name), zeroBind16, header)
	padded, err := padPlaintext(raw, MaxSealedPlaintext)
	if err != nil {
		t.Fatal(err)
	}
	kMsg := deriveTrafficMsgKey(rootBytes, scBytes, DirA2D, nBytes)
	defer Zeroize(kMsg)
	ct, err := aesGCMEncrypt(kMsg, zeroNonce12, ad, padded, CodeBadSeal)
	if err != nil {
		t.Fatal(err)
	}
	return B64URLEncode(append(header, ct...))
}

func TestCanonicalJSONContract(t *testing.T) {
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")

	// Blocker 2: 1,500 U+2028 line separators encode literally to 4,508 bytes and round-trip in notes.
	lsDoc := map[string]any{"x": strings.Repeat("\u2028", 1500)}
	encoded, err := CanonicalJSON(lsDoc)
	if err != nil {
		t.Fatalf("CanonicalJSON(lsDoc): %v", err)
	}
	if len(encoded) != 4508 {
		t.Fatalf("expected 4,508 bytes for 1,500 U+2028 note, got %d", len(encoded))
	}
	rec, err := NotesSeal(link, lsDoc)
	if err != nil {
		t.Fatalf("NotesSeal(lsDoc): %v", err)
	}
	opened, err := NotesOpen(link, rec)
	if err != nil || opened["x"] != lsDoc["x"] {
		t.Fatalf("NotesOpen(lsDoc) failed: %v", err)
	}

	// UTF-8 byte order (code point order): U+E000 before U+10000.
	sorted, err := CanonicalJSON(map[string]any{"\U00010000": 1, "\uE000": 2})
	if err != nil {
		t.Fatal(err)
	}
	if string(sorted) != "{\"\uE000\":2,\"\U00010000\":1}" {
		t.Fatalf("unexpected key order: %s", sorted)
	}

	// -0 normalizes to 0; safe integer boundaries round-trip exactly.
	negZero := math.Copysign(0, -1)
	zOut, err := CanonicalJSON(map[string]any{"z": negZero})
	if err != nil || string(zOut) != `{"z":0}` {
		t.Fatalf("expected -0 -> 0, got %s err=%v", zOut, err)
	}
	safeOut, err := CanonicalJSON(map[string]any{"max": int64(MaxSafeJSONInt), "min": int64(-MaxSafeJSONInt)})
	if err != nil || string(safeOut) != `{"max":9007199254740991,"min":-9007199254740991}` {
		t.Fatalf("safe int boundary mismatch: %s err=%v", safeOut, err)
	}

	// Unsafe integers, non-finite floats and invalid UTF-8 / surrogates are refused on encode.
	for _, bad := range []any{
		map[string]any{"x": int64(9007199254740993)},
		map[string]any{"x": int64(9007199254740992)},
		map[string]any{"x": int64(-9007199254740992)},
		map[string]any{"x": uint64(9007199254740992)},
		map[string]any{"x": float64(9007199254740992)},
		map[string]any{"x": math.NaN()},
		map[string]any{"x": math.Inf(1)},
		map[string]any{"x": "\xed\xa0\x80"}, // WTF-8 lone high surrogate
	} {
		if _, err := CanonicalJSON(bad); !errors.Is(err, ErrBadSeal) {
			t.Fatalf("expected ErrBadSeal for %#v, got %v", bad, err)
		}
	}

	// On decode: unsafe integer 9007199254740993 and escaped lone high surrogate \ud800 are refused, never rounded or replaced with U+FFFD.
	ridBytes, _ := randBytes(16)
	rid := B64URLEncode(ridBytes)
	unsafeIntBlob := sealRawReplyJSON(t, link, sc, "status", rid, `{"ok":true,"x":9007199254740993}`)
	if _, err := Open(link, "status", unsafeIntBlob, rid); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("expected ErrBadSeal decoding 9007199254740993, got %v", err)
	}
	loneSurrogateBlob := sealRawReplyJSON(t, link, sc, "status", rid, `{"ok":true,"x":"\ud800"}`)
	if _, err := Open(link, "status", loneSurrogateBlob, rid); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("expected ErrBadSeal decoding lone surrogate, got %v", err)
	}
}

func TestPublicSealingFreshRandomness(t *testing.T) {
	// Blocker 3: public Seal, SealReply and NotesSeal always draw distinct n (and rid) per call.
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")

	b1, r1, err := Seal(link, sc, "show", map[string]any{"text": "hi"})
	if err != nil {
		t.Fatal(err)
	}
	b2, r2, err := Seal(link, sc, "show", map[string]any{"text": "hi"})
	if err != nil {
		t.Fatal(err)
	}
	raw1, _ := B64URLDecode(b1, CodeBadSeal)
	raw2, _ := B64URLDecode(b2, CodeBadSeal)
	if bytes.Equal(raw1[26:42], raw2[26:42]) || r1 == r2 {
		t.Fatal("Seal must draw fresh n and rid on every call")
	}

	rep1, err := SealReply(link, sc, "result", "show", r1, map[string]any{"ok": true})
	if err != nil {
		t.Fatal(err)
	}
	rep2, err := SealReply(link, sc, "result", "show", r1, map[string]any{"ok": true})
	if err != nil {
		t.Fatal(err)
	}
	rr1, _ := B64URLDecode(rep1, CodeBadSeal)
	rr2, _ := B64URLDecode(rep2, CodeBadSeal)
	if bytes.Equal(rr1[26:42], rr2[26:42]) {
		t.Fatal("SealReply must draw fresh n on every call")
	}

	n1, err := NotesSeal(link, map[string]any{"k": "v"})
	if err != nil {
		t.Fatal(err)
	}
	n2, err := NotesSeal(link, map[string]any{"k": "v"})
	if err != nil {
		t.Fatal(err)
	}
	nr1, _ := B64URLDecode(n1, CodeBadSeal)
	nr2, _ := B64URLDecode(n2, CodeBadSeal)
	if bytes.Equal(nr1[1:17], nr2[1:17]) {
		t.Fatal("NotesSeal must draw fresh n on every call")
	}
}

func TestPairingSecurityAndNoTrafficGCM(t *testing.T) {
	trafficCalls := 0
	setTrafficSealObserver(func(dir, kind byte, name string) {
		trafficCalls++
	})
	defer setTrafficSealObserver(nil)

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
	if trafficCalls != 0 {
		t.Fatalf("expected 0 traffic GCM calls during pairing, got %d", trafficCalls)
	}

	psRejStart, m1Rej, _, _ := PairStart(inv, devID, "agent-b")
	rsRej2, _, m2Rej2, _ := ResponderAccept(inv, devID, m1Rej, sc)
	_, confRej2, _, _ := PairOffer(psRejStart, m2Rej2)
	_ = ResponderVerifyConfirm(rsRej2, confRej2)
	otherApproved, _ := ResponderReceipt(rsRej2, true)

	psRejTestStart, m1RejTest, _, _ := PairStart(inv, devID, "agent-rej")
	rsRejTest, _, m2RejTest, _ := ResponderAccept(inv, devID, m1RejTest, sc)
	psRejTest, confRejTest, _, _ := PairOffer(psRejTestStart, m2RejTest)
	_ = ResponderVerifyConfirm(rsRejTest, confRejTest)
	rcptRejected, _ := ResponderReceipt(rsRejTest, false)
	if !isAllZero(rsRejTest.root) {
		t.Fatal("ResponderReceipt(false) must erase unused root")
	}
	if _, err := PairFinish(psRejTest, rcptRejected); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("rejected receipt must fail with ErrNotConfirmed, got %v", err)
	}
	if _, err := PairFinish(ps2, ""); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("missing receipt must fail with ErrNotConfirmed, got %v", err)
	}
	if _, err := PairFinish(ps2, otherApproved); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("another pairing's receipt must fail with ErrNotConfirmed, got %v", err)
	}
	confRaw, _ := B64URLDecode(conf, CodeBadSeal)
	fakeRcpt := append([]byte{0x01}, confRaw[16:]...)
	if _, err := PairFinish(ps2, conf); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("confirm passed as receipt must fail with ErrNotConfirmed, got %v", err)
	}
	if _, err := PairFinish(ps2, B64URLEncode(fakeRcpt)); !errors.Is(err, ErrNotConfirmed) {
		t.Fatalf("0x01||confirmTag must fail with ErrNotConfirmed, got %v", err)
	}

	link, err := PairFinish(ps2, rcptOk)
	if err != nil {
		t.Fatalf("PairFinish failed: %v", err)
	}
	if trafficCalls != 0 {
		t.Fatalf("expected 0 traffic GCM calls after PairFinish, got %d", trafficCalls)
	}
	if _, _, err := Seal(link, scStr, "show", map[string]any{"text": "hi"}); err != nil {
		t.Fatal(err)
	}
	if trafficCalls != 1 {
		t.Fatalf("expected 1 traffic GCM call after Seal, got %d", trafficCalls)
	}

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

	// Blocker 1: fail closed on zero At (including after JSON round-trip) or zero nowOpt.
	zeroAtQ := q
	zeroAtQ.At = time.Time{}
	if _, err := SCVerify(link, zeroAtQ, rep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify with zero At must fail closed with ErrBadSeal, got %v", err)
	}
	wireBytes, _ := json.Marshal(q)
	var rtQ SCQueryMsg
	_ = json.Unmarshal(wireBytes, &rtQ)
	if _, err := SCVerify(link, rtQ, rep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify on JSON round-tripped SCQueryMsg must fail closed with ErrBadSeal, got %v", err)
	}
	if _, err := SCVerify(link, q, rep, time.Time{}); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify with zero nowOpt must fail closed with ErrBadSeal, got %v", err)
	}
	wrongKidQ := q
	wrongKidQ.Kid = "deadbeef01234567"
	if _, err := SCVerify(link, wrongKidQ, rep, t0); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify with mismatched kid must fail with ErrBadSeal, got %v", err)
	}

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

func TestBlobBindingLimitsAndPrivateBoundary(t *testing.T) {
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherLink, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherDev := link
	otherDev.DeviceID = "molty-fedcba9876543210fedcba9876543210"
	sameRootOtherKid := link
	sameRootOtherKid.Kid = "deadbeef01234567"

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
	if _, err := OpenRequest(sameRootOtherKid, "show", blob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("moved to another kid with same root must fail")
	}
	if _, err := OpenRequest(link, "ask", blob); !errors.Is(err, ErrBadSeal) {
		t.Fatal("renamed command must fail")
	}
	if _, err := Open(link, "show", blob, rid); !errors.Is(err, ErrBadSeal) {
		t.Fatal("request opened as reply must fail")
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

	rawReply, _ := B64URLDecode(replyBlob, CodeBadSeal)
	rawReply[1] = KindFinal
	if _, err := Open(link, "show", B64URLEncode(rawReply), rid); !errors.Is(err, ErrBadSeal) {
		t.Fatal("modified header kind must fail")
	}

	// Low-level format sealer accepts synthetic 32,768-byte args and enforces 33,792-byte ceiling.
	synthVal := strings.Repeat("a", 32768-len(`{"x":""}`))
	synthBlob, _, err := sealWithRandom(link, sc, "show", map[string]any{"x": synthVal}, nil, nil)
	if err != nil {
		t.Fatalf("32,768-byte args must fit: %v", err)
	}
	if len(synthBlob) >= 65536 {
		t.Fatalf("sealed blob base64 length %d exceeds 64 KiB", len(synthBlob))
	}

	overhead := len(`{"args":{"x":""},"rid":"`) + 22 + len(`"}`)
	exactVal := strings.Repeat("b", MaxSealedPlaintext-overhead)
	if _, _, err := sealWithRandom(link, sc, "show", map[string]any{"x": exactVal}, nil, nil); err != nil {
		t.Fatalf("exact 33,792-byte plaintext must fit: %v", err)
	}
	if _, _, err := sealWithRandom(link, sc, "show", map[string]any{"x": exactVal + "b"}, nil, nil); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("33,793-byte plaintext must fail with ErrTooLarge, got %v", err)
	}

	// Private client boundary checks: show.text 4,096-byte limit and atlas layouts.
	now := time.Now()
	if _, err := NewPendingRequest(link, sc, now, "show", map[string]any{"text": strings.Repeat("s", 4096)}); err != nil {
		t.Fatalf("4,096-byte show.text must be allowed: %v", err)
	}
	if _, err := NewPendingRequest(link, sc, now, "show", map[string]any{"text": strings.Repeat("s", 4097)}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("4,097-byte show.text must fail with ErrTooLarge, got %v", err)
	}
	if IsPrivateAllowed("atlas.load") {
		t.Fatal("atlas.load must not be in private allowlist")
	}
	if _, err := NewPendingRequest(link, sc, now, "atlas.load", map[string]any{}); !errors.Is(err, ErrPrivateMode) {
		t.Fatalf("atlas.load must fail with ErrPrivateMode, got %v", err)
	}
	if _, err := NewPendingRequest(link, sc, now, "scene.play", map[string]any{"pkg": "atlas", "layout": "atlas"}); !errors.Is(err, ErrPrivateMode) {
		t.Fatalf("bundled atlas/atlas scene.play must fail with ErrPrivateMode, got %v", err)
	}
	if _, err := NewPendingRequest(link, sc, now, "scene.queue", map[string]any{"pkg": "atlas", "layout": "atlas"}); !errors.Is(err, ErrPrivateMode) {
		t.Fatalf("bundled atlas/atlas scene.queue must fail with ErrPrivateMode, got %v", err)
	}
	if _, err := NewPendingRequest(link, sc, now, "scene.play", map[string]any{"pkg": "custom", "layout": "sky"}, PrivateCommandOpts{
		Layout: map[string]any{"items": []any{map[string]any{"k": "atlas", "r": 1}}},
	}); !errors.Is(err, ErrPrivateMode) {
		t.Fatalf("resolved layout with atlas item must fail with ErrPrivateMode, got %v", err)
	}
	if _, err := NewPendingRequest(link, sc, now, "scene.play", map[string]any{"pkg": "rhythm", "layout": "clock"}, PrivateCommandOpts{
		Layout: map[string]any{"items": []any{map[string]any{"k": "beat", "r": 0.672}}},
	}); err != nil {
		t.Fatalf("non-atlas layout must be allowed: %v", err)
	}
}

func TestNotesBindingAndLimits(t *testing.T) {
	link, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherSlot, _ := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	otherDev := link
	otherDev.DeviceID = "molty-fedcba9876543210fedcba9876543210"
	sameRootOtherKid := link
	sameRootOtherKid.Kid = "deadbeef01234567"

	rec, err := NotesSeal(link, map[string]any{"k": "v"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NotesOpen(otherSlot, rec); !errors.Is(err, ErrBadSeal) {
		t.Fatal("notes copied to another slot must fail")
	}
	if _, err := NotesOpen(sameRootOtherKid, rec); !errors.Is(err, ErrBadSeal) {
		t.Fatal("notes opened with same root and different kid must fail (kid binding)")
	}
	if _, err := NotesOpen(otherDev, rec); !errors.Is(err, ErrBadSeal) {
		t.Fatal("notes copied to another device must fail")
	}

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

func TestReplayRetrySubscriptionsAndCompletion(t *testing.T) {
	link, sc1 := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	sc2Bytes, _ := randBytes(16)
	sc2 := B64URLEncode(sc2Bytes)
	sc3Bytes, _ := randBytes(16)
	sc3 := B64URLEncode(sc3Bytes)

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

	// Repeat roll with current sc1 is idempotent and preserves rid1 across the next roll.
	if err := winA.Roll("AQ"); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("invalid 1-byte sc to Roll must fail with ErrBadSeal, got %v", err)
	}
	if err := winA.Roll(sc1); err != nil {
		t.Fatalf("idempotent Roll(sc1) failed: %v", err)
	}
	if err := winA.Roll(sc2); err != nil {
		t.Fatal(err)
	}
	if err := winA.CheckAndReserve(sc2, rid1); !errors.Is(err, ErrReplay) {
		t.Fatalf("same rid delivered under both live sessions must be ErrReplay, got %v", err)
	}
	if err := winA.CheckAndReserve(sc1, rid1); !errors.Is(err, ErrReplay) {
		t.Fatalf("same rid under previous live session must be ErrReplay, got %v", err)
	}
	if err := winA.CheckAndReserve(sc3, rid1); !errors.Is(err, ErrStaleSession) {
		t.Fatalf("unknown sc must be ErrStaleSession, got %v", err)
	}
	if err := winA.CheckAndReserve(sc2, rid1); !errors.Is(err, ErrReplay) {
		t.Fatal("stale_session must not clear replay sets")
	}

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

	// Read reseal atomicity and refusal after completion.
	readReq, err := NewPendingRequest(link, sc1, t0, "status", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	oldRID := readReq.RID
	oldBlob := readReq.Blob
	if err := readReq.ResealRead("AQ", t0.Add(5*time.Minute)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("invalid sc to ResealRead must fail: %v", err)
	}
	if readReq.SC != sc1 || readReq.RID != oldRID || readReq.Blob != oldBlob {
		t.Fatal("failed ResealRead must not mutate state")
	}
	if err := readReq.ResealRead(sc2, t0.Add(5*time.Minute)); err != nil {
		t.Fatalf("resealing a read must succeed: %v", err)
	}
	if readReq.RID == oldRID || readReq.SC != sc2 {
		t.Fatal("resealed read must get a new rid and sc")
	}
	statusRes, _ := SealReply(link, sc2, "result", "status", readReq.RID, map[string]any{"ok": true, "result": map[string]any{}})
	if out, err := readReq.AcceptReply("status", statusRes); err != nil || !out.Terminal {
		t.Fatalf("status result must complete read: %+v err=%v", out, err)
	}
	if err := readReq.ResealRead(sc1, t0.Add(6*time.Minute)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("resealing completed read must fail with ErrBadSeal, got %v", err)
	}

	// Ask: empty answer does not finish ask; valid answer completes once.
	askReq, err := NewPendingRequest(link, sc1, t0, "ask", map[string]any{"title": "ok?", "options": []string{"yes", "no"}})
	if err != nil {
		t.Fatal(err)
	}
	ackBlob, _ := SealReply(link, sc1, "ack", "ask", askReq.RID, map[string]any{"id": "a1"})
	emptyAns, _ := SealReply(link, sc1, "final", "answer", askReq.RID, map[string]any{})
	ansBlob, _ := SealReply(link, sc1, "final", "answer", askReq.RID, map[string]any{"index": 1})

	if _, err := askReq.AcceptReply("answer", emptyAns); !errors.Is(err, ErrBadSeal) || askReq.Done {
		t.Fatalf("empty answer must fail with ErrBadSeal without finishing ask: err=%v done=%v", err, askReq.Done)
	}
	outAck, err := askReq.AcceptReply("ask", ackBlob)
	if err != nil || !outAck.Accepted || outAck.Terminal || askReq.Done {
		t.Fatalf("ask ack must be accepted non-terminal: %+v", outAck)
	}
	outAns, err := askReq.AcceptReply("answer", ansBlob)
	if err != nil || !outAns.Accepted || !outAns.Terminal || !askReq.Done {
		t.Fatalf("ask final answer must be terminal: %+v", outAns)
	}
	outLateAck, err := askReq.AcceptReply("ask", ackBlob)
	if err != nil || outLateAck.Accepted || !outLateAck.Duplicate {
		t.Fatalf("late ack after completion must be duplicate: %+v", outLateAck)
	}
	outDupAns, err := askReq.AcceptReply("answer", ansBlob)
	if err != nil || outDupAns.Accepted || !outDupAns.Duplicate {
		t.Fatalf("duplicate answer must be ignored: %+v", outDupAns)
	}

	// pkg.install: unknown end state must not finish install.
	validPkgArgs := map[string]any{
		"id":     "cat",
		"url":    "https://raw.githubusercontent.com/org/repo/main/cat.json",
		"sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"size":   1024,
		"name":   "Cat",
	}
	pkgReq, err := NewPendingRequest(link, sc1, t0, "pkg.install", validPkgArgs)
	if err != nil {
		t.Fatal(err)
	}
	pkgAck, _ := SealReply(link, sc1, "ack", "pkg.install", pkgReq.RID, map[string]any{"id": "cat"})
	pkgBadEnd, _ := SealReply(link, sc1, "final", "end", pkgReq.RID, map[string]any{"state": "unknown"})
	pkgEnd, _ := SealReply(link, sc1, "final", "end", pkgReq.RID, map[string]any{"state": "declined"})
	if o1, err := pkgReq.AcceptReply("pkg.install", pkgAck); err != nil || o1.Terminal || pkgReq.Done {
		t.Fatal("pkg.install ack must not be terminal")
	}
	if _, err := pkgReq.AcceptReply("end", pkgBadEnd); !errors.Is(err, ErrBadSeal) || pkgReq.Done {
		t.Fatalf("unknown install end state must fail without finishing install: err=%v done=%v", err, pkgReq.Done)
	}
	if o2, err := pkgReq.AcceptReply("end", pkgEnd); err != nil || !o2.Terminal || !pkgReq.Done {
		t.Fatal("pkg.install end must be terminal")
	}

	// Subscriptions: ring events and final end route through Subscription after command result.
	sceneReq, err := NewPendingRequest(link, sc1, t0, "scene.play", map[string]any{"pkg": "rhythm", "layout": "clock"})
	if err != nil {
		t.Fatal(err)
	}
	sceneRes, _ := SealReply(link, sc1, "result", "scene.play", sceneReq.RID, map[string]any{"ok": true})
	if out, err := sceneReq.AcceptReply("scene.play", sceneRes); err != nil || !out.Terminal {
		t.Fatalf("scene.play result must be terminal: %+v err=%v", out, err)
	}
	sub, err := NewSubscription(link, sceneReq.RID, nil)
	if err != nil {
		t.Fatal(err)
	}
	ring1, _ := SealReply(link, sc1, "event", "ring", sceneReq.RID, map[string]any{"delta": 1, "seq": 1})
	badEnd, _ := SealReply(link, sc1, "final", "end", sceneReq.RID, map[string]any{"state": "bogus"})
	goodEnd, _ := SealReply(link, sc1, "final", "end", sceneReq.RID, map[string]any{"state": "replaced"})
	if ev, err := sub.AcceptEvent("ring", ring1); err != nil || !ev.Accepted || ev.Ended {
		t.Fatalf("first ring event must be accepted: %+v err=%v", ev, err)
	}
	if _, err := sub.AcceptEvent("ring", ring1); !errors.Is(err, ErrReplay) {
		t.Fatalf("replayed ring seq must fail with ErrReplay, got %v", err)
	}
	if _, err := sub.AcceptEvent("end", badEnd); !errors.Is(err, ErrBadSeal) || sub.Ended() {
		t.Fatalf("unknown subscription end state must fail without ending: err=%v ended=%v", err, sub.Ended())
	}
	if endOut, err := sub.AcceptEvent("end", goodEnd); err != nil || !endOut.Accepted || !endOut.Ended || !sub.Ended() {
		t.Fatalf("valid subscription end must finish subscription: %+v err=%v", endOut, err)
	}
	if dupOut, err := sub.AcceptEvent("end", goodEnd); err != nil || dupOut.Accepted || !dupOut.Duplicate {
		t.Fatalf("duplicate subscription end must be duplicate: %+v err=%v", dupOut, err)
	}
}

func TestConcurrentReplayAndCompletion(t *testing.T) {
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	const workers = 32

	// ReplayWindow: exactly one goroutine reserves the same rid.
	win, err := NewReplayWindow(sc)
	if err != nil {
		t.Fatal(err)
	}
	ridBytes, _ := randBytes(16)
	rid := B64URLEncode(ridBytes)
	var winOK, winReplay atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			err := win.CheckAndReserve(sc, rid)
			if err == nil {
				winOK.Add(1)
			} else if errors.Is(err, ErrReplay) {
				winReplay.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if winOK.Load() != 1 || winReplay.Load() != workers-1 {
		t.Fatalf("ReplayWindow race: want 1 ok / %d replay, got %d / %d", workers-1, winOK.Load(), winReplay.Load())
	}

	// SeqTracker: exactly one goroutine accepts seq 1.
	seq := NewSeqTracker()
	var seqOK, seqReplay atomic.Int32
	start = make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			err := seq.Accept(sc, 1)
			if err == nil {
				seqOK.Add(1)
			} else if errors.Is(err, ErrReplay) {
				seqReplay.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if seqOK.Load() != 1 || seqReplay.Load() != workers-1 {
		t.Fatalf("SeqTracker race: want 1 ok / %d replay, got %d / %d", workers-1, seqOK.Load(), seqReplay.Load())
	}

	// PendingRequest: exactly one goroutine completes an ask on concurrent answer delivery.
	askReq, err := NewPendingRequest(link, sc, time.Now(), "ask", map[string]any{"title": "race?", "options": []string{"yes", "no"}})
	if err != nil {
		t.Fatal(err)
	}
	ansBlob, _ := SealReply(link, sc, "final", "answer", askReq.RID, map[string]any{"index": 0})
	var reqAccepted, reqDup atomic.Int32
	start = make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			out, err := askReq.AcceptReply("answer", ansBlob)
			if err != nil {
				return
			}
			if out.Accepted && out.Terminal {
				reqAccepted.Add(1)
			} else if !out.Accepted && out.Duplicate {
				reqDup.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if reqAccepted.Load() != 1 || reqDup.Load() != workers-1 {
		t.Fatalf("PendingRequest race: want 1 accepted / %d dup, got %d / %d", workers-1, reqAccepted.Load(), reqDup.Load())
	}

	// Subscription: exactly one goroutine ends a subscription on concurrent end delivery.
	sub, err := NewSubscription(link, askReq.RID, nil)
	if err != nil {
		t.Fatal(err)
	}
	endBlob, _ := SealReply(link, sc, "final", "end", askReq.RID, map[string]any{"state": "done"})
	var subEnded, subDup atomic.Int32
	start = make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			out, err := sub.AcceptEvent("end", endBlob)
			if err != nil {
				return
			}
			if out.Accepted && out.Ended {
				subEnded.Add(1)
			} else if !out.Accepted && out.Duplicate {
				subDup.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if subEnded.Load() != 1 || subDup.Load() != workers-1 {
		t.Fatalf("Subscription race: want 1 ended / %d dup, got %d / %d", workers-1, subEnded.Load(), subDup.Load())
	}
}

type conformanceFile struct {
	Version int               `json:"version"`
	Cases   []conformanceCase `json:"cases"`
}

type conformanceCase struct {
	ID     string         `json:"id"`
	Role   string         `json:"role"`
	Input  map[string]any `json:"input"`
	Expect map[string]any `json:"expect"`
}

func expectSealErrCode(t *testing.T, ctx string, err error, wantCode string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: expected error %q, got nil", ctx, wantCode)
	}
	var se *Error
	if !errors.As(err, &se) || se.Code != wantCode {
		t.Fatalf("%s: expected SealError(%q), got %v", ctx, wantCode, err)
	}
}

func cloneJSONMap(t *testing.T, m map[string]any) map[string]any {
	t.Helper()
	if m == nil {
		return map[string]any{}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

func jsonIntField(m map[string]any, key string) (int, bool) {
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	if n, ok := v.(json.Number); ok {
		i, err := n.Int64()
		return int(i), err == nil
	}
	n, ok := asInt64InRange(v, -MaxSafeJSONInt, MaxSafeJSONInt)
	return int(n), ok
}

func applyRepeatFieldGo(args map[string]any, field, ch string, length int) {
	val := strings.Repeat(ch, length)
	parts := strings.Split(field, ".")
	cur := args
	for i := 0; i < len(parts)-1; i++ {
		next, ok := cur[parts[i]].(map[string]any)
		if !ok || next == nil {
			next = map[string]any{}
			cur[parts[i]] = next
		}
		cur = next
	}
	cur[parts[len(parts)-1]] = val
}

func buildNestedArrayGo(depth int) any {
	var cur any = 0
	for i := 0; i < depth; i++ {
		cur = []any{cur}
	}
	return cur
}

func buildNestedObjectGo(depth int) any {
	var cur any = 0
	for i := 0; i < depth; i++ {
		cur = map[string]any{"a": cur}
	}
	return cur
}

var (
	reTplZeros  = regexp.MustCompile(`__ZEROS_(\d+)__`)
	reTplLBrack = regexp.MustCompile(`__LBRACK_(\d+)__`)
	reTplRBrack = regexp.MustCompile(`__RBRACK_(\d+)__`)
)

func expandJSONTemplateGo(tpl, rid string) []byte {
	s := strings.ReplaceAll(tpl, "__RID__", rid)
	s = reTplZeros.ReplaceAllStringFunc(s, func(m string) string {
		n, _ := strconv.Atoi(reTplZeros.FindStringSubmatch(m)[1])
		if n <= 0 {
			return ""
		}
		var b strings.Builder
		b.Grow(n*2 - 1)
		for i := 0; i < n; i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteByte('0')
		}
		return b.String()
	})
	s = reTplLBrack.ReplaceAllStringFunc(s, func(m string) string {
		n, _ := strconv.Atoi(reTplLBrack.FindStringSubmatch(m)[1])
		return strings.Repeat("[", n)
	})
	s = reTplRBrack.ReplaceAllStringFunc(s, func(m string) string {
		n, _ := strconv.Atoi(reTplRBrack.FindStringSubmatch(m)[1])
		return strings.Repeat("]", n)
	})
	const marker = "__BAD_UTF8__"
	if idx := strings.Index(s, marker); idx >= 0 {
		out := make([]byte, 0, len(s)-len(marker)+1)
		out = append(out, s[:idx]...)
		out = append(out, 0xff)
		out = append(out, s[idx+len(marker):]...)
		return out
	}
	return []byte(s)
}

func TestSharedConformanceTable(t *testing.T) {
	confPath := filepath.Join(repoRoot(t), "tools", "e2e-fixture", "conformance.json")
	raw, err := os.ReadFile(confPath)
	if err != nil {
		t.Fatalf("failed to read conformance.json: %v", err)
	}
	var table conformanceFile
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&table); err != nil {
		t.Fatalf("failed to parse conformance.json: %v", err)
	}
	if len(table.Cases) == 0 {
		t.Fatal("conformance table must not be empty")
	}

	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	sc2Bytes, _ := randBytes(16)
	sc2 := B64URLEncode(sc2Bytes)
	sc3Bytes, _ := randBytes(16)
	sc3 := B64URLEncode(sc3Bytes)
	t0 := time.Unix(1700000000, 0)
	replayed := 0

	for _, tc := range table.Cases {
		ctx := fmt.Sprintf("case %s (%s)", tc.ID, tc.Role)
		wantAccept, _ := tc.Expect["accept"].(bool)
		wantErr, _ := tc.Expect["error"].(string)

		switch tc.Role {
		case "canonical_encode":
			var val any
			if sp, ok := tc.Input["special"].(string); ok {
				switch sp {
				case "repeat_u2028":
					cnt, _ := jsonIntField(tc.Input, "count")
					val = map[string]any{"x": strings.Repeat("\u2028", cnt)}
				case "neg_zero":
					val = map[string]any{"z": math.Copysign(0, -1)}
				case "unsafe_int_pos":
					val = map[string]any{"x": int64(9007199254740992)}
				case "unsafe_int_odd":
					val = map[string]any{"x": int64(9007199254740993)}
				case "unsafe_int_neg":
					val = map[string]any{"x": int64(-9007199254740992)}
				case "float_too_large":
					val = map[string]any{"x": 1e20}
				case "nan":
					val = map[string]any{"x": math.NaN()}
				case "pos_inf":
					val = map[string]any{"x": math.Inf(1)}
				case "neg_inf":
					val = map[string]any{"x": math.Inf(-1)}
				case "lone_high_surrogate":
					val = map[string]any{"x": "\xed\xa0\x80"}
				case "lone_low_surrogate":
					val = map[string]any{"x": "\xed\xb0\x80"}
				case "lone_surrogate_key":
					val = map[string]any{"\xed\xa0\x80": 1}
				case "nested_arrays":
					d, _ := jsonIntField(tc.Input, "depth")
					val = buildNestedArrayGo(d)
				case "nested_objects":
					d, _ := jsonIntField(tc.Input, "depth")
					val = buildNestedObjectGo(d)
				case "cycle_object":
					m := map[string]any{}
					m["self"] = m
					val = m
				case "cycle_array":
					a := make([]any, 1)
					a[0] = a
					val = a
				case "dag_shared":
					shared := []any{1, 2}
					val = map[string]any{"a": shared, "b": shared}
				case "shared_prefix_subslice":
					s := make([]any, 2)
					s[0] = 1
					s[1] = s[:1]
					val = map[string]any{"x": s}
				case "invalid_json_number_hex":
					val = map[string]any{"x": json.Number("0x1.ep0")}
				case "sparse_array_2":
					// Node rejects new Array(2) at encode; Go rejects sparse [,] at decode boundary.
					ridBytes, _ := randBytes(16)
					rid := B64URLEncode(ridBytes)
					blob := sealRawReplyJSON(t, link, sc, "status", rid, `{"x":[,]}`)
					_, err := Open(link, "status", blob, rid)
					expectSealErrCode(t, ctx, err, wantErr)
					replayed++
					continue
				case "flat_array":
					cnt, _ := jsonIntField(tc.Input, "count")
					arr := make([]any, cnt)
					for i := range arr {
						arr[i] = 0
					}
					val = arr
				default:
					t.Fatalf("%s: unknown special %q", ctx, sp)
				}
			} else {
				val = tc.Input["value"]
			}
			out, err := CanonicalJSON(val)
			if wantAccept {
				if err != nil {
					t.Fatalf("%s: expected accept, got %v", ctx, err)
				}
				if wantJSON, ok := tc.Expect["json"].(string); ok && string(out) != wantJSON {
					t.Fatalf("%s: json mismatch:\n  got:  %s\n  want: %s", ctx, out, wantJSON)
				}
				if wantLen, ok := jsonIntField(tc.Expect, "byte_len"); ok && len(out) != wantLen {
					t.Fatalf("%s: byte_len got %d want %d", ctx, len(out), wantLen)
				}
				if rtNotes, _ := tc.Input["roundtrip_notes"].(bool); rtNotes {
					doc, ok := val.(map[string]any)
					if !ok {
						t.Fatalf("%s: roundtrip_notes requires map", ctx)
					}
					rec, err := NotesSeal(link, doc)
					if err != nil {
						t.Fatalf("%s: NotesSeal failed: %v", ctx, err)
					}
					opened, err := NotesOpen(link, rec)
					if err != nil {
						t.Fatalf("%s: NotesOpen failed: %v", ctx, err)
					}
					gotJSON, _ := CanonicalJSON(opened)
					if string(gotJSON) != string(out) {
						t.Fatalf("%s: notes roundtrip got %s want %s", ctx, gotJSON, out)
					}
				}
			} else {
				expectSealErrCode(t, ctx, err, wantErr)
			}

		case "canonical_decode":
			ridBytes, _ := randBytes(16)
			rid := B64URLEncode(ridBytes)
			var rawBytes []byte
			if hexStr, ok := tc.Input["raw_hex"].(string); ok {
				rawBytes = mustHex(t, hexStr)
			} else if tpl, ok := tc.Input["raw_template"].(string); ok {
				rawBytes = expandJSONTemplateGo(tpl, rid)
			} else if d, ok := jsonIntField(tc.Input, "array_depth"); ok {
				rawBytes = []byte(`{"ok":true,"result":{"x":` + strings.Repeat("[", d) + "0" + strings.Repeat("]", d) + `}}`)
			} else if n, ok := jsonIntField(tc.Input, "array_len"); ok {
				var b strings.Builder
				b.WriteString(`{"x":[`)
				for i := 0; i < n; i++ {
					if i > 0 {
						b.WriteByte(',')
					}
					b.WriteByte('0')
				}
				b.WriteString(`]}`)
				rawBytes = []byte(b.String())
			} else {
				s, _ := tc.Input["raw_utf8"].(string)
				rawBytes = []byte(s)
			}
			if target, _ := tc.Input["target"].(string); target == "request" {
				blob := sealRawRequestBytes(t, link, sc, "rhythm.play", rawBytes)
				_, err := OpenRequest(link, "rhythm.play", blob)
				if wantAccept {
					if err != nil {
						t.Fatalf("%s: expected accept, got %v", ctx, err)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
				}
			} else {
				blob := sealRawReplyBytes(t, link, sc, "status", rid, rawBytes)
				opened, err := Open(link, "status", blob, rid)
				if wantAccept {
					if err != nil {
						t.Fatalf("%s: expected accept, got %v", ctx, err)
					}
					if ck, ok := tc.Expect["check_key"].(string); ok {
						wantVal := tc.Expect["check_value"]
						gotVal := opened.Data[ck]
						gotJSON, _ := CanonicalJSON(gotVal)
						wantJSON, _ := CanonicalJSON(wantVal)
						if string(gotJSON) != string(wantJSON) {
							t.Fatalf("%s: key %q got %s want %s", ctx, ck, gotJSON, wantJSON)
						}
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
				}
			}

		case "private_command":
			name, _ := tc.Input["name"].(string)
			var args map[string]any
			if rawArgs, hasArgs := tc.Input["args"]; hasArgs {
				if rawArgs != nil {
					argsMap, _ := rawArgs.(map[string]any)
					args = cloneJSONMap(t, argsMap)
				}
			} else {
				args = map[string]any{}
			}
			if rf, ok := tc.Input["repeat_field"].(string); ok {
				rc, _ := tc.Input["repeat_char"].(string)
				rl, _ := jsonIntField(tc.Input, "repeat_len")
				applyRepeatFieldGo(args, rf, rc, rl)
			}
			switch gv, _ := tc.Input["go_variant"].(string); gv {
			case "nil_cue_marks":
				args["marks"] = ([]CueMark)(nil)
			case "nil_cue_mark_ptr":
				args["marks"] = []*CueMark{nil}
			case "empty_cue_marks":
				args["marks"] = []CueMark{}
			case "cue_marks":
				args["marks"] = []CueMark{{Word: 0, Name: "nod"}}
			case "uint8_volume":
				args["volume"] = uint8(12)
			}
			var opts []PrivateCommandOpts
			if layoutRaw, ok := tc.Input["layout"].(map[string]any); ok {
				layout := cloneJSONMap(t, layoutRaw)
				switch variant, _ := tc.Input["layout_variant"].(string); variant {
				case "typed_slice":
					if itemsAny, ok := layout["items"].([]any); ok {
						typed := make([]map[string]any, 0, len(itemsAny))
						for _, it := range itemsAny {
							if m, ok := it.(map[string]any); ok {
								typed = append(typed, m)
							}
						}
						layout["items"] = typed
					}
				case "struct_slice":
					type layoutItem struct {
						K string  `json:"k"`
						R float64 `json:"r,omitempty"`
					}
					if itemsAny, ok := layout["items"].([]any); ok {
						typed := make([]layoutItem, 0, len(itemsAny))
						for _, it := range itemsAny {
							if m, ok := it.(map[string]any); ok {
								k, _ := m["k"].(string)
								var r float64
								if rn, ok := m["r"].(json.Number); ok {
									r, _ = rn.Float64()
								}
								typed = append(typed, layoutItem{K: k, R: r})
							}
						}
						layout["items"] = typed
					}
				}
				opts = append(opts, PrivateCommandOpts{Layout: layout})
			}
			err := ValidatePrivateCommand(name, args, opts...)
			if wantAccept {
				if err != nil {
					t.Fatalf("%s: expected accept, got %v", ctx, err)
				}
				sealedBlob, _, err := Seal(link, sc, name, args, opts...)
				if err != nil {
					t.Fatalf("%s: Seal expected accept, got %v", ctx, err)
				}
				openedSealed, err := OpenRequest(link, name, sealedBlob)
				if err != nil {
					t.Fatalf("%s: OpenRequest(seal) failed: %v", ctx, err)
				}
				if err := ValidatePrivateCommand(name, openedSealed.Args, opts...); err != nil {
					t.Fatalf("%s: opened seal args failed validation: %v", ctx, err)
				}
				req, err := NewPendingRequest(link, sc, t0, name, args, opts...)
				if err != nil {
					t.Fatalf("%s: NewPendingRequest expected accept, got %v", ctx, err)
				}
				opened, err := OpenRequest(link, name, req.Blob)
				if err != nil {
					t.Fatalf("%s: OpenRequest(pending) failed: %v", ctx, err)
				}
				if err := ValidatePrivateCommand(name, opened.Args, opts...); err != nil {
					t.Fatalf("%s: opened pending args failed validation: %v", ctx, err)
				}
			} else {
				expectSealErrCode(t, ctx, err, wantErr)
				_, _, err = Seal(link, sc, name, args, opts...)
				expectSealErrCode(t, ctx+" seal", err, wantErr)
				_, err = NewPendingRequest(link, sc, t0, name, args, opts...)
				expectSealErrCode(t, ctx+" pending", err, wantErr)
			}

		case "seal_reply_kind":
			ridBytes, _ := randBytes(16)
			rid := B64URLEncode(ridBytes)
			kindStr := fmt.Sprint(tc.Input["kind"])
			name, _ := tc.Input["name"].(string)
			data, _ := tc.Input["data"].(map[string]any)
			blob, err := SealReply(link, sc, kindStr, name, rid, cloneJSONMap(t, data))
			if wantAccept {
				if err != nil {
					t.Fatalf("%s: expected accept, got %v", ctx, err)
				}
				opened, err := Open(link, name, blob, rid)
				if err != nil || opened.Kind != kindStr {
					t.Fatalf("%s: round-trip failed: opened=%+v err=%v", ctx, opened, err)
				}
			} else {
				expectSealErrCode(t, ctx, err, wantErr)
			}

		case "pending_reply":
			op, _ := tc.Input["op"].(string)
			argsMap, _ := tc.Input["args"].(map[string]any)
			req, err := NewPendingRequest(link, sc, t0, op, cloneJSONMap(t, argsMap))
			if err != nil {
				t.Fatalf("%s: NewPendingRequest failed: %v", ctx, err)
			}
			steps, _ := tc.Input["steps"].([]any)
			for si, rawStep := range steps {
				st := rawStep.(map[string]any)
				sCtx := fmt.Sprintf("%s step %d", ctx, si)
				kind, _ := st["kind"].(string)
				replyName, _ := st["reply_name"].(string)
				data, _ := st["data"].(map[string]any)
				exp := st["expect"].(map[string]any)
				rid := req.RID
				if wr, _ := st["wrong_rid"].(bool); wr {
					b, _ := randBytes(16)
					rid = B64URLEncode(b)
				}
				blob, err := SealReply(link, sc, kind, replyName, rid, cloneJSONMap(t, data))
				if err != nil {
					t.Fatalf("%s: SealReply failed: %v", sCtx, err)
				}
				out, err := req.AcceptReply(replyName, blob)
				if stepErr, ok := exp["error"].(string); ok {
					expectSealErrCode(t, sCtx, err, stepErr)
				} else {
					if err != nil {
						t.Fatalf("%s: unexpected error: %v", sCtx, err)
					}
					expAccept, _ := exp["accept"].(bool)
					if out.Accepted != expAccept {
						t.Fatalf("%s: accepted=%v want %v", sCtx, out.Accepted, expAccept)
					}
					if expTerm, ok := exp["terminal"].(bool); ok && out.Terminal != expTerm {
						t.Fatalf("%s: terminal=%v want %v", sCtx, out.Terminal, expTerm)
					}
					if expDup, ok := exp["duplicate"].(bool); ok && out.Duplicate != expDup {
						t.Fatalf("%s: duplicate=%v want %v", sCtx, out.Duplicate, expDup)
					}
				}
				if expDone, ok := exp["done"].(bool); ok && req.Done != expDone {
					t.Fatalf("%s: req.Done=%v want %v", sCtx, req.Done, expDone)
				}
			}

		case "subscription":
			ridBytes, _ := randBytes(16)
			rid := B64URLEncode(ridBytes)
			sub, err := NewSubscription(link, rid, nil)
			if err != nil {
				t.Fatalf("%s: NewSubscription: %v", ctx, err)
			}
			steps, _ := tc.Input["steps"].([]any)
			for si, rawStep := range steps {
				st := rawStep.(map[string]any)
				sCtx := fmt.Sprintf("%s step %d", ctx, si)
				kind, _ := st["kind"].(string)
				evName, _ := st["event_name"].(string)
				data, _ := st["data"].(map[string]any)
				exp := st["expect"].(map[string]any)
				blob, err := SealReply(link, sc, kind, evName, rid, cloneJSONMap(t, data))
				if err != nil {
					t.Fatalf("%s: SealReply failed: %v", sCtx, err)
				}
				out, err := sub.AcceptEvent(evName, blob)
				if stepErr, ok := exp["error"].(string); ok {
					expectSealErrCode(t, sCtx, err, stepErr)
				} else {
					if err != nil {
						t.Fatalf("%s: unexpected error: %v", sCtx, err)
					}
					expAccept, _ := exp["accept"].(bool)
					if out.Accepted != expAccept {
						t.Fatalf("%s: accepted=%v want %v", sCtx, out.Accepted, expAccept)
					}
					if expEnded, ok := exp["ended"].(bool); ok && out.Ended != expEnded {
						t.Fatalf("%s: ended=%v want %v", sCtx, out.Ended, expEnded)
					}
					if expDup, ok := exp["duplicate"].(bool); ok && out.Duplicate != expDup {
						t.Fatalf("%s: duplicate=%v want %v", sCtx, out.Duplicate, expDup)
					}
				}
			}

		case "reseal":
			op, _ := tc.Input["op"].(string)
			argsMap, _ := tc.Input["args"].(map[string]any)
			args := cloneJSONMap(t, argsMap)
			req, err := NewPendingRequest(link, sc, t0, op, args)
			if err != nil {
				t.Fatalf("%s: NewPendingRequest: %v", ctx, err)
			}
			oldRID, oldBlob := req.RID, req.Blob
			if sbr, _ := tc.Input["send_before_reseal"].(bool); sbr {
				if _, err := req.BlobForSend(t0.Add(time.Second)); err != nil {
					t.Fatalf("%s: BlobForSend: %v", ctx, err)
				}
			}
			if cbr, _ := tc.Input["complete_before_reseal"].(bool); cbr {
				resBlob, _ := SealReply(link, sc, "result", op, req.RID, map[string]any{"ok": true, "result": map[string]any{}})
				if out, err := req.AcceptReply(op, resBlob); err != nil || !out.Terminal {
					t.Fatalf("%s: complete before reseal failed: %+v err=%v", ctx, out, err)
				}
			}
			switch mf, _ := tc.Input["mutate_field"].(string); mf {
			case "text":
				mc, _ := tc.Input["mutate_char"].(string)
				ml, _ := jsonIntField(tc.Input, "mutate_len")
				mutated := strings.Repeat(mc, ml)
				args["text"] = mutated
				req.Args["text"] = mutated
			case "options_push":
				pushAny, _ := tc.Input["mutate_push"].([]any)
				if opts, ok := args["options"].([]any); ok {
					args["options"] = append(opts, pushAny...)
				}
				if opts, ok := req.Args["options"].([]any); ok {
					req.Args["options"] = append(opts, pushAny...)
				}
			}
			nextSC := sc2
			if bad, _ := tc.Input["bad_sc"].(bool); bad {
				nextSC = "AQ"
			}
			err = req.ResealRead(nextSC, t0.Add(5*time.Second))
			if wantAccept {
				if err != nil {
					t.Fatalf("%s: expected reseal accept, got %v", ctx, err)
				}
				if req.RID == oldRID || req.SC != sc2 {
					t.Fatalf("%s: reseal did not update rid/sc", ctx)
				}
				if wantText, ok := tc.Expect["opened_text"].(string); ok {
					opened, err := OpenRequest(link, op, req.Blob)
					if err != nil || opened.Args["text"] != wantText {
						t.Fatalf("%s: opened text got %v (err=%v) want %q", ctx, opened.Args["text"], err, wantText)
					}
				}
				if ram, ok := tc.Input["reply_after_mutate"].(map[string]any); ok {
					kind, _ := ram["kind"].(string)
					rName, _ := ram["reply_name"].(string)
					rData, _ := ram["data"].(map[string]any)
					expErr, _ := ram["expect_error"].(string)
					repBlob, _ := SealReply(link, sc2, kind, rName, req.RID, cloneJSONMap(t, rData))
					_, err := req.AcceptReply(rName, repBlob)
					expectSealErrCode(t, ctx, err, expErr)
					if req.Done {
						t.Fatalf("%s: request must remain not done after rejected reply", ctx)
					}
				}
			} else {
				expectSealErrCode(t, ctx, err, wantErr)
				if su, _ := tc.Expect["state_unchanged"].(bool); su {
					if req.SC != sc || req.RID != oldRID || req.Blob != oldBlob {
						t.Fatalf("%s: failed reseal mutated live state", ctx)
					}
				}
			}

		case "size_limits":
			target, _ := tc.Input["target"].(string)
			maxEnc, hasMaxEnc := jsonIntField(tc.Expect, "max_encoded_len")
			switch target {
			case "traffic":
				ptTarget, _ := jsonIntField(tc.Input, "padded_target")
				overhead := len(`{"args":{"x":""},"rid":"`) + 22 + len(`"}`)
				val := strings.Repeat("a", ptTarget-overhead)
				blob, _, err := sealWithRandom(link, sc, "show", map[string]any{"x": val}, nil, nil)
				if wantAccept {
					if err != nil {
						t.Fatalf("%s: expected accept, got %v", ctx, err)
					}
					if hasMaxEnc && len(blob) > maxEnc {
						t.Fatalf("%s: encoded len %d > %d", ctx, len(blob), maxEnc)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
				}
			case "pair_m1":
				m1RawBytes, _ := jsonIntField(tc.Input, "m1_raw_bytes")
				ptLen := m1RawBytes - 48
				base := `{"name":"test-agent"}`
				payload := []byte(base + strings.Repeat(" ", ptLen-len(base)))
				sBytes, _ := randBytes(32)
				inv, err := FormatInvite(sBytes)
				if err != nil {
					t.Fatal(err)
				}
				hs, _, err := initPairingNoise(inv, link.DeviceID)
				if err != nil {
					t.Fatal(err)
				}
				m1Bytes, err := noiseWriteM1(hs, payload, nil)
				if err != nil {
					t.Fatal(err)
				}
				scRaw, _ := decodeFixedB64(sc, 16, CodeBadSeal)
				_, gotName, _, err := ResponderAccept(inv, link.DeviceID, B64URLEncode(m1Bytes), scRaw)
				if wantAccept {
					if err != nil || gotName != "test-agent" {
						t.Fatalf("%s: expected accept, got name=%q err=%v", ctx, gotName, err)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
				}
			case "request_values":
				tot, _ := jsonIntField(tc.Input, "total_values")
				k := tot - 10
				p := make([]any, k)
				for i := range p {
					p[i] = 0
				}
				args := map[string]any{
					"bpm":     120,
					"pick":    0,
					"rhythms": []any{map[string]any{}},
					"regions": []any{map[string]any{"p": p}},
				}
				if wantAccept {
					blob, _, err := Seal(link, sc, "rhythm.play", args)
					if err != nil {
						t.Fatalf("%s: Seal expected accept, got %v", ctx, err)
					}
					opened, err := OpenRequest(link, "rhythm.play", blob)
					if err != nil {
						t.Fatalf("%s: OpenRequest failed: %v", ctx, err)
					}
					if err := ValidatePrivateCommand("rhythm.play", opened.Args); err != nil {
						t.Fatalf("%s: ValidatePrivateCommand failed: %v", ctx, err)
					}
				} else {
					_, _, err := Seal(link, sc, "rhythm.play", args)
					expectSealErrCode(t, ctx+" seal", err, wantErr)
					ridBytes, _ := randBytes(16)
					raw, err := json.Marshal(map[string]any{"args": args, "rid": B64URLEncode(ridBytes)})
					if err != nil {
						t.Fatal(err)
					}
					blob := sealRawRequestBytes(t, link, sc, "rhythm.play", raw)
					_, err = OpenRequest(link, "rhythm.play", blob)
					expectSealErrCode(t, ctx+" openRequest", err, wantErr)
				}
			case "sc_query":
				msgBytes, _ := jsonIntField(tc.Input, "msg_bytes")
				q, err := SCQuery(link)
				if err != nil {
					t.Fatal(err)
				}
				prefix := fmt.Sprintf(`{"kid":%q,`, q.Kid)
				suffix := fmt.Sprintf(`"q":%q}`, q.Q)
				raw := []byte(prefix + strings.Repeat(" ", msgBytes-len(prefix)-len(suffix)) + suffix)
				if len(raw) != msgBytes {
					t.Fatalf("%s: raw len %d != %d", ctx, len(raw), msgBytes)
				}
				dec, err := DecodeSCQuery(raw)
				var unm SCQueryMsg
				uErr := json.Unmarshal(raw, &unm)
				if wantAccept {
					if err != nil || dec.Kid != q.Kid || dec.Q != q.Q {
						t.Fatalf("%s: DecodeSCQuery got (%+v, %v)", ctx, dec, err)
					}
					if uErr != nil || unm.Kid != q.Kid || unm.Q != q.Q {
						t.Fatalf("%s: UnmarshalJSON got (%+v, %v)", ctx, unm, uErr)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
					expectSealErrCode(t, ctx+" unmarshal", uErr, wantErr)
				}
			case "sc_reply":
				msgBytes, _ := jsonIntField(tc.Input, "msg_bytes")
				scBytes, _ := randBytes(16)
				q, err := SCQuery(link)
				if err != nil {
					t.Fatal(err)
				}
				q.At = t0
				rep, err := SCAnswer(link, q.Q, scBytes)
				if err != nil {
					t.Fatal(err)
				}
				prefix := fmt.Sprintf(`{"sc":%q,`, rep.SC)
				suffix := fmt.Sprintf(`"t":%q}`, rep.T)
				raw := []byte(prefix + strings.Repeat(" ", msgBytes-len(prefix)-len(suffix)) + suffix)
				if len(raw) != msgBytes {
					t.Fatalf("%s: raw len %d != %d", ctx, len(raw), msgBytes)
				}
				dec, err := DecodeSCReply(raw)
				var unm SCReplyMsg
				uErr := json.Unmarshal(raw, &unm)
				gotSC, vErr := SCVerify(link, q, raw, t0)
				if wantAccept {
					if err != nil || dec != rep {
						t.Fatalf("%s: DecodeSCReply got (%+v, %v)", ctx, dec, err)
					}
					if uErr != nil || unm != rep {
						t.Fatalf("%s: UnmarshalJSON got (%+v, %v)", ctx, unm, uErr)
					}
					if vErr != nil || gotSC != rep.SC {
						t.Fatalf("%s: SCVerify got (%q, %v)", ctx, gotSC, vErr)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
					expectSealErrCode(t, ctx+" unmarshal", uErr, wantErr)
					expectSealErrCode(t, ctx+" scVerify", vErr, wantErr)
				}
			default:
				mode, _ := tc.Input["payload_mode"].(string)
				var doc map[string]any
				if mode == "repeat_u2028" {
					cnt, _ := jsonIntField(tc.Input, "count")
					doc = map[string]any{"x": strings.Repeat("\u2028", cnt)}
				} else {
					ptTarget, _ := jsonIntField(tc.Input, "padded_target")
					doc = map[string]any{"d": strings.Repeat("n", ptTarget-len(`{"d":""}`))}
				}
				rec, err := NotesSeal(link, doc)
				if wantAccept {
					if err != nil {
						t.Fatalf("%s: expected accept, got %v", ctx, err)
					}
					if hasMaxEnc && len(rec) > maxEnc {
						t.Fatalf("%s: encoded len %d > %d", ctx, len(rec), maxEnc)
					}
					opened, err := NotesOpen(link, rec)
					if err != nil {
						t.Fatalf("%s: NotesOpen failed: %v", ctx, err)
					}
					gotJSON, _ := CanonicalJSON(opened)
					wantJSON, _ := CanonicalJSON(doc)
					if string(gotJSON) != string(wantJSON) {
						t.Fatalf("%s: notes round-trip mismatch", ctx)
					}
				} else {
					expectSealErrCode(t, ctx, err, wantErr)
				}
			}

		case "sc_verify":
			scBytes, _ := randBytes(16)
			q, err := SCQuery(link)
			if err != nil {
				t.Fatal(err)
			}
			q.At = t0
			rep, err := SCAnswer(link, q.Q, scBytes)
			if err != nil {
				t.Fatal(err)
			}
			checkLink := link
			checkQ := q
			checkRep := rep
			if ma, _ := tc.Input["missing_at"].(bool); ma {
				checkQ.At = time.Time{}
			}
			if rt, _ := tc.Input["bare_query_or_wire_roundtrip"].(bool); rt || tc.Input["json_roundtrip"] == true {
				wire, _ := json.Marshal(q)
				if wantKeysRaw, ok := tc.Expect["wire_keys"].([]any); ok {
					var obj map[string]any
					if err := json.Unmarshal(wire, &obj); err != nil {
						t.Fatalf("%s: unmarshal wire: %v", ctx, err)
					}
					gotKeys := make([]string, 0, len(obj))
					for k := range obj {
						gotKeys = append(gotKeys, k)
					}
					slices.Sort(gotKeys)
					wantKeys := make([]string, len(wantKeysRaw))
					for i, k := range wantKeysRaw {
						wantKeys[i], _ = k.(string)
					}
					if !slices.Equal(gotKeys, wantKeys) {
						t.Fatalf("%s: wire keys got %v want %v", ctx, gotKeys, wantKeys)
					}
				}
				var restored SCQueryMsg
				_ = json.Unmarshal(wire, &restored)
				checkQ = restored
			}
			if jwa, _ := tc.Input["json_with_at"].(bool); jwa {
				wire, _ := json.Marshal(map[string]any{"kid": q.Kid, "q": q.Q, "at": t0.UnixMilli(), "At": t0})
				var restored SCQueryMsg
				_ = json.Unmarshal(wire, &restored)
				checkQ = restored
			}
			if wk, _ := tc.Input["wrong_kid"].(bool); wk {
				checkQ.Kid = "deadbeef01234567"
			}
			if wq, _ := tc.Input["wrong_q"].(bool); wq {
				q2, _ := SCQuery(link)
				q2.At = t0
				checkQ = q2
			}
			if wd, _ := tc.Input["wrong_device"].(bool); wd {
				checkLink.DeviceID = "molty-fedcba9876543210fedcba9876543210"
			}
			if tt, _ := tc.Input["tamper_tag"].(bool); tt {
				tRaw, _ := B64URLDecode(rep.T, CodeBadSeal)
				tRaw[0] ^= 0x01
				checkRep = SCReplyMsg{SC: rep.SC, T: B64URLEncode(tRaw)}
			}
			deltaMS, _ := jsonIntField(tc.Input, "delta_ms")
			checkNow := t0.Add(time.Duration(deltaMS) * time.Millisecond)
			var gotSC string
			if rj, ok := tc.Input["reply_json"].(string); ok {
				rawReply := []byte(strings.NewReplacer("__SC__", rep.SC, "__T__", rep.T).Replace(rj))
				gotSC, err = SCVerify(checkLink, checkQ, rawReply, checkNow)
				var decoded SCReplyMsg
				uErr := json.Unmarshal(rawReply, &decoded)
				if wantAccept {
					if uErr != nil {
						t.Fatalf("%s: UnmarshalJSON failed: %v", ctx, uErr)
					}
				} else if uErr == nil {
					if _, vErr := SCVerify(checkLink, checkQ, decoded, checkNow); vErr == nil {
						t.Fatalf("%s: json.Unmarshal+SCVerify unexpectedly accepted", ctx)
					}
				}
			} else {
				gotSC, err = SCVerify(checkLink, checkQ, checkRep, checkNow)
			}
			if wantAccept {
				if err != nil || gotSC != B64URLEncode(scBytes) {
					t.Fatalf("%s: expected accept, got sc=%q err=%v", ctx, gotSC, err)
				}
			} else {
				expectSealErrCode(t, ctx, err, wantErr)
				if oa, _ := tc.Expect["original_accepts"].(bool); oa {
					if origSC, origErr := SCVerify(link, q, rep, t0.Add(time.Duration(deltaMS)*time.Millisecond)); origErr != nil || origSC != B64URLEncode(scBytes) {
						t.Fatalf("%s: original query expected accept, got sc=%q err=%v", ctx, origSC, origErr)
					}
				}
			}

		case "cues":
			text, _ := tc.Input["text"].(string)
			got := ParseCues(text)
			gotArgs, err := CanonicalJSON(map[string]any{"text": got.Text, "marks": got.Marks})
			if err != nil {
				t.Fatalf("%s: CanonicalJSON(got): %v", ctx, err)
			}
			wantText, _ := tc.Expect["text"].(string)
			wantMarks := tc.Expect["marks"]
			if wantMarks == nil {
				wantMarks = []any{}
			}
			wantArgs, err := CanonicalJSON(map[string]any{"text": wantText, "marks": wantMarks})
			if err != nil {
				t.Fatalf("%s: CanonicalJSON(want): %v", ctx, err)
			}
			if string(gotArgs) != string(wantArgs) {
				t.Fatalf("%s: mismatch:\n  got:  %s\n  want: %s", ctx, gotArgs, wantArgs)
			}
			if wantCanon, ok := tc.Expect["canonical_show_args"].(string); ok && string(gotArgs) != wantCanon {
				t.Fatalf("%s: canonical_show_args got %s want %s", ctx, gotArgs, wantCanon)
			}

		case "replay_window":
			win, err := NewReplayWindow(sc)
			if err != nil {
				t.Fatal(err)
			}
			r1Bytes, _ := randBytes(16)
			r1 := B64URLEncode(r1Bytes)
			action, _ := tc.Input["action"].(string)
			switch action {
			case "dup_same_sc":
				_ = win.CheckAndReserve(sc, r1)
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc, r1), wantErr)
			case "invalid_roll_sc":
				_ = win.CheckAndReserve(sc, r1)
				expectSealErrCode(t, ctx, win.Roll("AQ"), wantErr)
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc, r1), CodeReplay)
			case "idempotent_roll_current":
				_ = win.CheckAndReserve(sc, r1)
				if err := win.Roll(sc); err != nil {
					t.Fatalf("%s: idempotent roll failed: %v", ctx, err)
				}
				if err := win.Roll(sc2); err != nil {
					t.Fatalf("%s: roll sc2 failed: %v", ctx, err)
				}
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc, r1), wantErr)
			case "rollback_prev_sc":
				_ = win.Roll(sc2)
				expectSealErrCode(t, ctx, win.Roll(sc), wantErr)
			case "dup_across_roll":
				_ = win.CheckAndReserve(sc, r1)
				_ = win.Roll(sc2)
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc2, r1), wantErr)
			case "unknown_sc_preserves":
				_ = win.CheckAndReserve(sc, r1)
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc3, r1), wantErr)
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc, r1), CodeReplay)
			case "overflow_busy":
				for i := 0; i < ReplaySetMax; i++ {
					rb, _ := randBytes(16)
					if err := win.CheckAndReserve(sc, B64URLEncode(rb)); err != nil {
						t.Fatalf("%s: reserve %d: %v", ctx, i, err)
					}
				}
				expectSealErrCode(t, ctx, win.CheckAndReserve(sc, r1), wantErr)
			default:
				t.Fatalf("%s: unknown replay action %q", ctx, action)
			}

		default:
			t.Fatalf("%s: unknown conformance role %q", ctx, tc.Role)
		}
		replayed++
	}
	if replayed != len(table.Cases) {
		t.Fatalf("replayed %d of %d conformance cases", replayed, len(table.Cases))
	}
	t.Logf("replayed %d shared conformance cases", replayed)
}

func TestBoundaryNormalizationAndPendingNameBinding(t *testing.T) {
	link, sc1 := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	sc2Bytes, _ := randBytes(16)
	sc2 := B64URLEncode(sc2Bytes)
	t0 := time.Unix(1700000000, 0)

	// Finding 3: struct-backed atlas layouts (value and pointer slices) are refused; unsupported layouts fail closed.
	type layoutItem struct {
		K string `json:"k"`
	}
	structAtlas := map[string]any{"items": []layoutItem{{K: "atlas"}}}
	ptrAtlas := map[string]any{"items": []*layoutItem{nil, {K: "atlas"}}}
	for _, layout := range []map[string]any{structAtlas, ptrAtlas} {
		if !LayoutHasAtlasItem(layout) {
			t.Fatalf("LayoutHasAtlasItem must detect struct-backed atlas item: %#v", layout)
		}
		if err := ValidatePrivateCommand("scene.play", map[string]any{"pkg": "custom", "layout": "sky"}, PrivateCommandOpts{Layout: layout}); !errors.Is(err, ErrPrivateMode) {
			t.Fatalf("ValidatePrivateCommand expected ErrPrivateMode, got %v", err)
		}
		if _, _, err := Seal(link, sc1, "scene.play", map[string]any{"pkg": "custom", "layout": "sky"}, PrivateCommandOpts{Layout: layout}); !errors.Is(err, ErrPrivateMode) {
			t.Fatalf("Seal expected ErrPrivateMode, got %v", err)
		}
		if _, err := NewPendingRequest(link, sc1, t0, "scene.play", map[string]any{"pkg": "custom", "layout": "sky"}, PrivateCommandOpts{Layout: layout}); !errors.Is(err, ErrPrivateMode) {
			t.Fatalf("NewPendingRequest expected ErrPrivateMode, got %v", err)
		}
	}
	badLayout := map[string]any{"items": make(chan int)}
	if err := ValidatePrivateCommand("scene.play", map[string]any{"pkg": "custom", "layout": "sky"}, PrivateCommandOpts{Layout: badLayout}); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("unsupported layout representation must fail with ErrBadSeal, got %v", err)
	}

	// Finding 4: nil *CueMark never panics in CanonicalJSON or validation; non-nil *CueMark succeeds.
	if raw, err := CanonicalJSON((*CueMark)(nil)); err != nil || string(raw) != "null" {
		t.Fatalf("CanonicalJSON((*CueMark)(nil)) = %q, %v; want null", raw, err)
	}
	if _, _, err := Seal(link, sc1, "show", map[string]any{"text": "ok", "marks": []*CueMark{nil}}); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("nil *CueMark in show.marks must return ErrBadSeal, got %v", err)
	}
	if _, _, err := Seal(link, sc1, "show", map[string]any{"text": "ok", "marks": []*CueMark{{Word: 0, Name: "nod"}}}); err != nil {
		t.Fatalf("valid *CueMark in show.marks must succeed, got %v", err)
	}

	// Finding 5: PendingRequest binds its command name and mutation flag at creation.
	rd, err := NewPendingRequest(link, sc1, t0, "status", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	origRID, origBlob := rd.RID, rd.Blob
	rd.Name = "volume"
	if err := rd.ResealRead(sc2, t0.Add(5*time.Minute)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("ResealRead after renaming pending request must fail with ErrBadSeal, got %v", err)
	}
	if rd.SC != sc1 || rd.RID != origRID || rd.Blob != origBlob {
		t.Fatal("refused ResealRead must leave live request state unchanged")
	}
	volReply, _ := SealReply(link, sc1, "result", "volume", origRID, map[string]any{"ok": true})
	if _, err := rd.AcceptReply("volume", volReply); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("AcceptReply under tampered command name must fail with ErrBadSeal, got %v", err)
	}

	// Tampering with public Mutation/Sent fields cannot allow resealing a sent mutation.
	mut, err := NewPendingRequest(link, sc1, t0, "show", map[string]any{"text": "once"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mut.BlobForSend(t0.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	mut.Mutation = false
	mut.Sent = false
	if err := mut.ResealRead(sc2, t0.Add(2*time.Minute)); !errors.Is(err, ErrOutcomeUnknown) {
		t.Fatalf("ResealRead on sent mutation with tampered flags must fail with ErrOutcomeUnknown, got %v", err)
	}
	if _, err := mut.BlobForSend(t0.Add(SCFreshWindow)); !errors.Is(err, ErrOutcomeUnknown) {
		t.Fatalf("BlobForSend on expired sent mutation with tampered flags must fail with ErrOutcomeUnknown, got %v", err)
	}
}

func TestSavedLinkBytesAndNonPositiveTimestamps(t *testing.T) {
	link, sc := makePairedLink(t, "molty-0123456789abcdef0123456789abcdef")
	want := fmt.Sprintf(`{"device_id":%q,"kid":%q,"name":"","paired_at":"","relay":"","root":%q,"v":1}`, link.DeviceID, link.Kid, link.Root)

	for _, raw := range []string{
		fmt.Sprintf(`{"device_id":%q,"kid":%q,"root":%q}`, link.DeviceID, link.Kid, link.Root),
		fmt.Sprintf(`{"v":1,"device_id":%q,"kid":%q,"root":%q,"name":""}`, link.DeviceID, link.Kid, link.Root),
		fmt.Sprintf(`{"v":1,"device_id":%q,"kid":%q,"root":%q,"name":"","relay":"","paired_at":""}`, link.DeviceID, link.Kid, link.Root),
	} {
		dec, err := DecodeLink([]byte(raw))
		if err != nil {
			t.Fatalf("DecodeLink(%s): %v", raw, err)
		}
		enc, err := EncodeLink(dec)
		if err != nil || string(enc) != want {
			t.Fatalf("EncodeLink = %q, %v; want %q", enc, err, want)
		}
		cjson, err := CanonicalJSON(dec)
		if err != nil || string(cjson) != want {
			t.Fatalf("CanonicalJSON(dec) = %q, %v; want %q", cjson, err, want)
		}
		if _, err := json.Marshal(dec); err == nil {
			t.Fatal("json.Marshal(Link) must refuse; links are saved with EncodeLink")
		}
		reopened, err := DecodeLink(enc)
		if err != nil || reopened != dec {
			t.Fatalf("reopen saved link: got %+v, %v; want %+v", reopened, err, dec)
		}
	}

	// Zero-value V in a Go struct literal saves as v:1 and reopens cleanly; invalid V fails.
	omittedV := Link{DeviceID: link.DeviceID, Kid: link.Kid, Root: link.Root}
	if enc, err := EncodeLink(omittedV); err != nil || string(enc) != want {
		t.Fatalf("EncodeLink(V:0) = %q, %v; want %q", enc, err, want)
	}
	if _, err := EncodeLink(Link{V: 2, DeviceID: link.DeviceID, Kid: link.Kid, Root: link.Root}); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("EncodeLink(V:2) expected ErrBadSeal, got %v", err)
	}
	if _, err := DecodeLink([]byte(fmt.Sprintf(`{"v":0,"device_id":%q,"kid":%q,"root":%q}`, link.DeviceID, link.Kid, link.Root))); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("DecodeLink(v:0) expected ErrBadSeal, got %v", err)
	}

	// Non-positive Unix timestamps (including Unix millisecond 0) are invalid everywhere.
	if SCIsFresh(time.UnixMilli(0), time.UnixMilli(1000)) {
		t.Fatal("SCIsFresh(0, 1000) must be false")
	}
	if SCIsFresh(time.UnixMilli(0), time.UnixMilli(0)) {
		t.Fatal("SCIsFresh(0, 0) must be false")
	}
	if SCIsFresh(time.UnixMilli(-1000), time.UnixMilli(1000)) {
		t.Fatal("SCIsFresh(-1000, 1000) must be false")
	}
	if SCIsFresh(time.UnixMilli(1000), time.UnixMilli(0)) {
		t.Fatal("SCIsFresh(1000, 0) must be false")
	}
	if !SCIsFresh(time.UnixMilli(1), time.UnixMilli(1000)) {
		t.Fatal("SCIsFresh(1, 1000) must be true")
	}
	req, err := NewPendingRequest(link, sc, time.UnixMilli(0), "status", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := req.BlobForSend(time.UnixMilli(1000)); !errors.Is(err, ErrStaleSession) {
		t.Fatalf("BlobForSend with UnixMilli(0) verifiedAt expected ErrStaleSession, got %v", err)
	}
	q, err := SCQuery(link)
	if err != nil {
		t.Fatal(err)
	}
	qZero := SCQueryMsg{Kid: q.Kid, Q: q.Q, At: time.UnixMilli(0)}
	scRaw, _ := B64URLDecode(sc, CodeBadSeal)
	rep, _ := SCAnswer(link, q.Q, scRaw)
	if _, err := SCVerify(link, qZero, rep, time.UnixMilli(1000)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify with UnixMilli(0) query.At expected ErrBadSeal, got %v", err)
	}
	if _, err := SCVerify(link, q, rep, time.UnixMilli(0)); !errors.Is(err, ErrBadSeal) {
		t.Fatalf("SCVerify with UnixMilli(0) now expected ErrBadSeal, got %v", err)
	}
}

func TestLinkRefusesJSONMarshal(t *testing.T) {
	if _, err := json.Marshal(Link{V: 1, Name: "R&D"}); err == nil {
		t.Fatal("json.Marshal(Link) must refuse: it HTML-escapes; links are saved with EncodeLink")
	}
}
