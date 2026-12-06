// SPDX-License-Identifier: MIT
package seal

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Compile-time checks: public seal/pair/sc methods accept no caller-supplied nonce or randomness.
var (
	_ func(Link, string, string, map[string]any) (string, string, error)            = Seal
	_ func(Link, string, string, string, string, map[string]any) (string, error)    = SealReply
	_ func(Link, map[string]any) (string, error)                                    = NotesSeal
	_ func(string, string, string) (*PairState, string, string, error)              = PairStart
	_ func(*PairState, string) (*PairState, string, string, error)                  = PairOffer
	_ func(string, string, string, []byte) (*ResponderState, string, string, error) = ResponderAccept
	_ func(Link) (SCQueryMsg, error)                                                = SCQuery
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

func sealRawReplyJSON(t *testing.T, link Link, scB64, name, ridB64, rawJSON string) string {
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
	padded, err := padPlaintext([]byte(rawJSON), MaxSealedPlaintext)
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

	// Format-only Seal accepts synthetic 32,768-byte args and enforces 33,792-byte ceiling.
	synthVal := strings.Repeat("a", 32768-len(`{"x":""}`))
	synthBlob, _, err := Seal(link, sc, "show", map[string]any{"x": synthVal})
	if err != nil {
		t.Fatalf("32,768-byte args must fit: %v", err)
	}
	if len(synthBlob) >= 65536 {
		t.Fatalf("sealed blob base64 length %d exceeds 64 KiB", len(synthBlob))
	}

	overhead := len(`{"args":{"x":""},"rid":"`) + 22 + len(`"}`)
	exactVal := strings.Repeat("b", MaxSealedPlaintext-overhead)
	if _, _, err := Seal(link, sc, "show", map[string]any{"x": exactVal}); err != nil {
		t.Fatalf("exact 33,792-byte plaintext must fit: %v", err)
	}
	if _, _, err := Seal(link, sc, "show", map[string]any{"x": exactVal + "b"}); !errors.Is(err, ErrTooLarge) {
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
	askReq, err := NewPendingRequest(link, sc1, t0, "ask", map[string]any{"text": "ok?"})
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
	pkgReq, err := NewPendingRequest(link, sc1, t0, "pkg.install", map[string]any{"id": "cat"})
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
	askReq, err := NewPendingRequest(link, sc, time.Now(), "ask", map[string]any{"text": "race?"})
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
