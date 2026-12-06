// SPDX-License-Identifier: MIT
// Package seal implements Molty's end-to-end encryption (Go stdlib only),
// matching skills/molty/scripts/lib/seal.mjs byte for byte.
package seal

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"
)

const (
	BlobVersion  byte = 0x01
	NotesVersion byte = 0x01
	NotesKey          = "sealed"

	DirA2D byte = 0x01
	DirD2A byte = 0x02

	KindRequest byte = 0x01
	KindAck     byte = 0x02
	KindResult  byte = 0x03
	KindEvent   byte = 0x04
	KindFinal   byte = 0x05

	PadBlock           = 64
	BlobHeaderBytes    = 42
	GCMTagBytes        = 16
	BlobOverhead       = BlobHeaderBytes + GCMTagBytes // 58
	MaxSealedPlaintext = 33792                         // 528 * 64
	MaxSealedBlob      = MaxSealedPlaintext + BlobOverhead

	NotesHeaderBytes  = 17                             // 1 version + 16 nonce
	NotesOverhead     = NotesHeaderBytes + GCMTagBytes // 33
	MaxNotesPlaintext = 6080                           // 95 * 64
	MaxNotesRecord    = MaxNotesPlaintext + NotesOverhead

	SCQueryTimeout = 10 * time.Second
	SCFreshWindow  = 4 * time.Minute
	ReplaySetMax   = 128

	invitePrefix = "mi1."
)

const (
	CodeBadInvite      = "bad_invite"
	CodeNotConfirmed   = "not_confirmed"
	CodeBadSeal        = "bad_seal"
	CodeTooLarge       = "too_large"
	CodeReplay         = "replay"
	CodeStaleSession   = "stale_session"
	CodeBusy           = "busy"
	CodePrivateMode    = "private_mode"
	CodeOutcomeUnknown = "outcome_unknown"
)

var (
	ErrBadInvite      = &Error{Code: CodeBadInvite}
	ErrNotConfirmed   = &Error{Code: CodeNotConfirmed}
	ErrBadSeal        = &Error{Code: CodeBadSeal}
	ErrTooLarge       = &Error{Code: CodeTooLarge}
	ErrReplay         = &Error{Code: CodeReplay}
	ErrStaleSession   = &Error{Code: CodeStaleSession}
	ErrBusy           = &Error{Code: CodeBusy}
	ErrPrivateMode    = &Error{Code: CodePrivateMode}
	ErrOutcomeUnknown = &Error{Code: CodeOutcomeUnknown}
)

var (
	zeroNonce12 = make([]byte, 12)
	zeroBind16  = make([]byte, 16)
)

var readCommands = map[string]bool{
	"status":        true,
	"creature.list": true,
	"pkg.list":      true,
	"imu":           true,
}

var subscriptionCommands = map[string]bool{
	"scene.play":  true,
	"scene.queue": true,
	"rhythm.play": true,
	"wave.play":   true,
}

var privateSealedCommands = map[string]bool{
	"show":            true,
	"ask":             true,
	"progress":        true,
	"mood":            true,
	"act":             true,
	"buzz":            true,
	"volume":          true,
	"gestures":        true,
	"scene.play":      true,
	"scene.queue":     true,
	"scene.clear":     true,
	"creature.select": true,
	"creature.list":   true,
	"rhythm.play":     true,
	"rhythm.set":      true,
	"rhythm.stop":     true,
	"wave.play":       true,
	"wave.set":        true,
	"wave.stop":       true,
	"pkg.install":     true,
	"pkg.remove":      true,
	"pkg.list":        true,
	"status":          true,
	"imu":             true,
	"unpair":          true,
}

var kindToName = map[byte]string{
	KindRequest: "request",
	KindAck:     "ack",
	KindResult:  "result",
	KindEvent:   "event",
	KindFinal:   "final",
}

var nameToKind = map[string]byte{
	"request": KindRequest,
	"ack":     KindAck,
	"result":  KindResult,
	"event":   KindEvent,
	"final":   KindFinal,
}

// Error carries a protocol error code and matches its sentinel via errors.Is.
type Error struct {
	Code string
	Msg  string
}

func (e *Error) Error() string {
	if e.Msg == "" {
		return e.Code
	}
	return e.Code + ": " + e.Msg
}

func (e *Error) Is(target error) bool {
	var other *Error
	if errors.As(target, &other) {
		return e.Code == other.Code
	}
	return false
}

func newErr(code, msg string) *Error {
	return &Error{Code: code, Msg: msg}
}

var (
	observerMu          sync.RWMutex
	trafficSealObserver func(dir, kind byte, name string)
)

// SetTrafficSealObserver installs a test hook called on every traffic AES-256-GCM seal.
func SetTrafficSealObserver(fn func(dir, kind byte, name string)) {
	observerMu.Lock()
	trafficSealObserver = fn
	observerMu.Unlock()
}

// Link is a persisted private pairing between an agent and a Molty.
type Link struct {
	V        int    `json:"v"`
	Relay    string `json:"relay,omitempty"`
	DeviceID string `json:"device_id"`
	Kid      string `json:"kid"`
	Root     string `json:"root"`
	Name     string `json:"name,omitempty"`
	PairedAt string `json:"paired_at,omitempty"`
}

func B64URLEncode(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

func B64URLDecode(s, code string) ([]byte, error) {
	if s == "" {
		return nil, newErr(code, "empty base64url")
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return nil, newErr(code, "invalid base64url character")
		}
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, newErr(code, "invalid base64url")
	}
	if base64.RawURLEncoding.EncodeToString(raw) != s {
		return nil, newErr(code, "non-canonical base64url")
	}
	return raw, nil
}

func decodeFixedB64(s string, n int, code string) ([]byte, error) {
	raw, err := B64URLDecode(s, code)
	if err != nil {
		return nil, err
	}
	if len(raw) != n {
		return nil, newErr(code, fmt.Sprintf("expected %d bytes, got %d", n, len(raw)))
	}
	return raw, nil
}

func randBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return nil, err
	}
	return b, nil
}

func validateASCII(s, field, code string) ([]byte, error) {
	if len(s) == 0 || len(s) > 255 {
		return nil, newErr(code, "invalid "+field)
	}
	for i := 0; i < len(s); i++ {
		if s[i] == 0 || s[i] > 0x7f {
			return nil, newErr(code, field+" must be non-NUL ASCII")
		}
	}
	return []byte(s), nil
}

func validateAgentName(name string) error {
	if len(name) < 1 || len(name) > 32 {
		return newErr(CodeBadInvite, "agent name must be 1..32 printable ASCII characters")
	}
	for i := 0; i < len(name); i++ {
		if name[i] < 0x20 || name[i] > 0x7e {
			return newErr(CodeBadInvite, "agent name must be printable ASCII")
		}
	}
	return nil
}

func parseLink(link Link, code string) (devBytes, kidBytes, rootBytes []byte, err error) {
	devBytes, err = validateASCII(link.DeviceID, "device_id", code)
	if err != nil {
		return nil, nil, nil, err
	}
	if len(link.Kid) != 16 {
		return nil, nil, nil, newErr(code, "invalid kid")
	}
	for i := 0; i < 16; i++ {
		c := link.Kid[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return nil, nil, nil, newErr(code, "kid must be 16 lowercase hex chars")
		}
	}
	kidBytes, err = hex.DecodeString(link.Kid)
	if err != nil || len(kidBytes) != 8 {
		return nil, nil, nil, newErr(code, "invalid kid")
	}
	rootBytes, err = decodeFixedB64(link.Root, 32, code)
	if err != nil {
		return nil, nil, nil, err
	}
	return devBytes, kidBytes, rootBytes, nil
}

// CanonicalJSON encodes a JSON value compactly with sorted object keys and no HTML escaping.
func CanonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, newErr(CodeBadSeal, err.Error())
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b, nil
}

// ---- Invite & prologue ----

func FormatInvite(s []byte) (string, error) {
	if len(s) != 32 {
		return "", newErr(CodeBadInvite, "invite secret must be 32 bytes")
	}
	return invitePrefix + B64URLEncode(s), nil
}

func ParseInvite(invite string) ([]byte, error) {
	if len(invite) != len(invitePrefix)+43 || invite[:len(invitePrefix)] != invitePrefix {
		return nil, newErr(CodeBadInvite, "invalid invite format")
	}
	return decodeFixedB64(invite[len(invitePrefix):], 32, CodeBadInvite)
}

func DeriveInviteID(s []byte) ([]byte, error) {
	if len(s) != 32 {
		return nil, newErr(CodeBadInvite, "invite secret must be 32 bytes")
	}
	return sha256Sum([]byte("molty/1 invite"), s)[:8], nil
}

func BuildPrologue(deviceID string, inviteID []byte) ([]byte, error) {
	dev, err := validateASCII(deviceID, "device_id", CodeBadInvite)
	if err != nil {
		return nil, err
	}
	if len(inviteID) != 8 {
		return nil, newErr(CodeBadInvite, "invite_id must be 8 bytes")
	}
	out := make([]byte, 0, len("molty-pair/1")+1+len(dev)+1+8)
	out = append(out, "molty-pair/1"...)
	out = append(out, 0x00)
	out = append(out, dev...)
	out = append(out, 0x00)
	out = append(out, inviteID...)
	return out, nil
}

func confirmTag(kConf, h, crid []byte) []byte {
	return hmacSHA256(kConf, []byte("molty/1 confirm"), h, crid)
}

func receiptTag(kRcpt, h, crid []byte, decision byte, kid []byte) []byte {
	return hmacSHA256(kRcpt, []byte("molty/1 receipt"), h, crid, []byte{decision}, kid)
}

// ---- Pairing (agent initiator) ----

type PairState struct {
	stage    string
	deviceID string
	name     string
	inviteID string
	hs       *NoiseState
	h        []byte
	crid     []byte
	kid      []byte
	kidHex   string
	root     []byte
	kRcpt    []byte
}

type PairOpts struct {
	EphemeralPriv []byte
	CRID          []byte
	Relay         string
	PairedAt      string
}

func PairStart(invite, deviceID, name string, opts ...PairOpts) (state *PairState, m1 string, inviteIDHex string, err error) {
	var opt PairOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	psk, err := ParseInvite(invite)
	if err != nil {
		return nil, "", "", err
	}
	defer Zeroize(psk)
	if _, err := validateASCII(deviceID, "device_id", CodeBadInvite); err != nil {
		return nil, "", "", err
	}
	if err := validateAgentName(name); err != nil {
		return nil, "", "", err
	}
	inviteID, err := DeriveInviteID(psk)
	if err != nil {
		return nil, "", "", err
	}
	prologue, err := BuildPrologue(deviceID, inviteID)
	if err != nil {
		return nil, "", "", err
	}
	hs, err := NoiseInit(psk, prologue)
	if err != nil {
		return nil, "", "", err
	}
	payload, err := CanonicalJSON(map[string]string{"name": name})
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	m1Bytes, err := NoiseWriteM1(hs, payload, opt.EphemeralPriv)
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	invHex := hex.EncodeToString(inviteID)
	return &PairState{
		stage:    "started",
		deviceID: deviceID,
		name:     name,
		inviteID: invHex,
		hs:       hs,
	}, B64URLEncode(m1Bytes), invHex, nil
}

func PairOffer(state *PairState, m2B64 string, opts ...PairOpts) (next *PairState, confirm string, sc string, err error) {
	if state == nil || state.stage != "started" || state.hs == nil {
		return nil, "", "", newErr(CodeBadInvite, "invalid pairing state")
	}
	var opt PairOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	m2Bytes, err := B64URLDecode(m2B64, CodeBadInvite)
	if err != nil {
		state.hs.erase()
		state.hs = nil
		return nil, "", "", err
	}
	res, err := NoiseReadM2(state.hs, m2Bytes)
	state.hs = nil
	if err != nil {
		return nil, "", "", err
	}
	defer Zeroize(res.K1)
	defer Zeroize(res.K2)

	var parsed map[string]any
	if err := json.Unmarshal(res.Payload, &parsed); err != nil {
		return nil, "", "", newErr(CodeBadInvite, "invalid m2 JSON payload")
	}
	scStr, ok := parsed["sc"].(string)
	if !ok {
		return nil, "", "", newErr(CodeBadInvite, "m2 missing sc")
	}
	scBytes, err := decodeFixedB64(scStr, 16, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
	}

	derived, err := DeriveRootAndSubkeys(res.H, res.K1, res.K2)
	if err != nil {
		return nil, "", "", err
	}
	Zeroize(derived.KSc)
	Zeroize(derived.KNotes)
	defer Zeroize(derived.KConf)

	var crid []byte
	if len(opt.CRID) > 0 {
		if len(opt.CRID) != 16 {
			Zeroize(derived.Root)
			Zeroize(derived.KRcpt)
			return nil, "", "", newErr(CodeBadInvite, "crid must be 16 bytes")
		}
		crid = append([]byte(nil), opt.CRID...)
	} else {
		crid, err = randBytes(16)
		if err != nil {
			Zeroize(derived.Root)
			Zeroize(derived.KRcpt)
			return nil, "", "", err
		}
	}
	tag := confirmTag(derived.KConf, res.H, crid)
	confBuf := make([]byte, 48)
	copy(confBuf[:16], crid)
	copy(confBuf[16:], tag)

	return &PairState{
		stage:    "offered",
		deviceID: state.deviceID,
		name:     state.name,
		h:        res.H,
		crid:     crid,
		kid:      derived.Kid,
		kidHex:   derived.KidHex,
		root:     derived.Root,
		kRcpt:    derived.KRcpt,
	}, B64URLEncode(confBuf), B64URLEncode(scBytes), nil
}

func PairFinish(state *PairState, receiptB64 string, opts ...PairOpts) (Link, error) {
	if state == nil || state.stage != "offered" || len(state.kRcpt) != 32 || len(state.root) != 32 {
		return Link{}, newErr(CodeNotConfirmed, "invalid pairing state")
	}
	if receiptB64 == "" {
		return Link{}, newErr(CodeNotConfirmed, "missing receipt")
	}
	raw, err := decodeFixedB64(receiptB64, 33, CodeNotConfirmed)
	if err != nil {
		return Link{}, newErr(CodeNotConfirmed, "malformed receipt")
	}
	if raw[0] != 0x01 {
		return Link{}, newErr(CodeNotConfirmed, "pairing rejected")
	}
	expected := receiptTag(state.kRcpt, state.h, state.crid, 0x01, state.kid)
	ok := subtle.ConstantTimeCompare(raw[1:], expected) == 1
	Zeroize(expected)
	if !ok {
		return Link{}, newErr(CodeNotConfirmed, "invalid receipt tag")
	}
	var opt PairOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	pairedAt := opt.PairedAt
	if pairedAt == "" {
		pairedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	link := Link{
		V:        1,
		Relay:    opt.Relay,
		DeviceID: state.deviceID,
		Kid:      state.kidHex,
		Root:     B64URLEncode(state.root),
		Name:     state.name,
		PairedAt: pairedAt,
	}
	Zeroize(state.kRcpt)
	Zeroize(state.h)
	Zeroize(state.crid)
	Zeroize(state.root)
	state.stage = "finished"
	return link, nil
}

// ---- Pairing (device responder, for tests) ----

type ResponderState struct {
	stage    string
	deviceID string
	name     string
	h        []byte
	kid      []byte
	kidHex   string
	root     []byte
	kConf    []byte
	kRcpt    []byte
	crid     []byte
}

func ResponderAccept(invite, deviceID, m1B64 string, sc []byte, opts ...PairOpts) (state *ResponderState, name string, m2 string, err error) {
	var opt PairOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	psk, err := ParseInvite(invite)
	if err != nil {
		return nil, "", "", err
	}
	defer Zeroize(psk)
	if _, err := validateASCII(deviceID, "device_id", CodeBadInvite); err != nil {
		return nil, "", "", err
	}
	if len(sc) != 16 {
		return nil, "", "", newErr(CodeBadInvite, "sc must be 16 bytes")
	}
	inviteID, err := DeriveInviteID(psk)
	if err != nil {
		return nil, "", "", err
	}
	prologue, err := BuildPrologue(deviceID, inviteID)
	if err != nil {
		return nil, "", "", err
	}
	hs, err := NoiseInit(psk, prologue)
	if err != nil {
		return nil, "", "", err
	}
	m1Bytes, err := B64URLDecode(m1B64, CodeBadInvite)
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	p1, err := NoiseReadM1(hs, m1Bytes)
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	var parsed map[string]any
	if err := json.Unmarshal(p1, &parsed); err != nil {
		hs.erase()
		return nil, "", "", newErr(CodeBadInvite, "invalid m1 JSON")
	}
	agentName, ok := parsed["name"].(string)
	if !ok {
		hs.erase()
		return nil, "", "", newErr(CodeBadInvite, "m1 missing name")
	}
	if err := validateAgentName(agentName); err != nil {
		hs.erase()
		return nil, "", "", err
	}
	p2, err := CanonicalJSON(map[string]string{"sc": B64URLEncode(sc)})
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	res, err := NoiseWriteM2(hs, p2, opt.EphemeralPriv)
	if err != nil {
		return nil, "", "", err
	}
	defer Zeroize(res.K1)
	defer Zeroize(res.K2)

	derived, err := DeriveRootAndSubkeys(res.H, res.K1, res.K2)
	if err != nil {
		return nil, "", "", err
	}
	Zeroize(derived.KSc)
	Zeroize(derived.KNotes)
	return &ResponderState{
		stage:    "offered",
		deviceID: deviceID,
		name:     agentName,
		h:        res.H,
		kid:      derived.Kid,
		kidHex:   derived.KidHex,
		root:     derived.Root,
		kConf:    derived.KConf,
		kRcpt:    derived.KRcpt,
	}, agentName, B64URLEncode(res.M2), nil
}

func ResponderVerifyConfirm(state *ResponderState, confirmB64 string) error {
	if state == nil || state.stage != "offered" || len(state.kConf) != 32 {
		return newErr(CodeBadSeal, "invalid responder state")
	}
	raw, err := decodeFixedB64(confirmB64, 48, CodeBadSeal)
	if err != nil {
		return err
	}
	crid := append([]byte(nil), raw[:16]...)
	expected := confirmTag(state.kConf, state.h, crid)
	ok := subtle.ConstantTimeCompare(raw[16:], expected) == 1
	Zeroize(expected)
	if !ok {
		return newErr(CodeBadSeal, "invalid confirm tag")
	}
	state.crid = crid
	Zeroize(state.kConf)
	state.stage = "confirmed"
	return nil
}

func ResponderReceipt(state *ResponderState, approved bool) (string, error) {
	if state == nil || state.stage != "confirmed" || len(state.crid) != 16 || len(state.kRcpt) != 32 {
		return "", newErr(CodeBadSeal, "responder not confirmed")
	}
	var decision byte
	if approved {
		decision = 0x01
	}
	tag := receiptTag(state.kRcpt, state.h, state.crid, decision, state.kid)
	out := make([]byte, 33)
	out[0] = decision
	copy(out[1:], tag)
	Zeroize(state.kRcpt)
	Zeroize(state.h)
	Zeroize(state.crid)
	state.stage = "done"
	return B64URLEncode(out), nil
}

// ---- sc.get ----

type SCQueryMsg struct {
	Kid string    `json:"kid"`
	Q   string    `json:"q"`
	At  time.Time `json:"-"`
}

type SCReplyMsg struct {
	SC string `json:"sc"`
	T  string `json:"t"`
}

func scMac(kSc, devBytes, kidBytes, qBytes, scBytes []byte) []byte {
	return hmacSHA256(kSc, []byte("molty/1 sc"), []byte{byte(len(devBytes))}, devBytes, kidBytes, qBytes, scBytes)[:16]
}

func SCQuery(link Link, qOpt ...[]byte) (SCQueryMsg, error) {
	_, _, _, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return SCQueryMsg{}, err
	}
	var q []byte
	if len(qOpt) > 0 && len(qOpt[0]) > 0 {
		if len(qOpt[0]) != 16 {
			return SCQueryMsg{}, newErr(CodeBadSeal, "q must be 16 bytes")
		}
		q = qOpt[0]
	} else {
		q, err = randBytes(16)
		if err != nil {
			return SCQueryMsg{}, err
		}
	}
	return SCQueryMsg{Kid: link.Kid, Q: B64URLEncode(q), At: time.Now()}, nil
}

func SCAnswer(link Link, qB64 string, sc []byte) (SCReplyMsg, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return SCReplyMsg{}, err
	}
	qBytes, err := decodeFixedB64(qB64, 16, CodeBadSeal)
	if err != nil {
		return SCReplyMsg{}, err
	}
	if len(sc) != 16 {
		return SCReplyMsg{}, newErr(CodeBadSeal, "sc must be 16 bytes")
	}
	kSc := hkdfSHA256(nil, rootBytes, "molty/1 sc", 32)
	t := scMac(kSc, devBytes, kidBytes, qBytes, sc)
	Zeroize(kSc)
	return SCReplyMsg{SC: B64URLEncode(sc), T: B64URLEncode(t)}, nil
}

func SCVerify(link Link, query SCQueryMsg, reply SCReplyMsg, nowOpt ...time.Time) (string, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return "", err
	}
	qBytes, err := decodeFixedB64(query.Q, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	scBytes, err := decodeFixedB64(reply.SC, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	tBytes, err := decodeFixedB64(reply.T, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	if !query.At.IsZero() {
		now := time.Now()
		if len(nowOpt) > 0 && !nowOpt[0].IsZero() {
			now = nowOpt[0]
		}
		age := now.Sub(query.At)
		if age < 0 || age > SCQueryTimeout {
			return "", newErr(CodeBadSeal, "sc.get reply expired")
		}
	}
	kSc := hkdfSHA256(nil, rootBytes, "molty/1 sc", 32)
	expected := scMac(kSc, devBytes, kidBytes, qBytes, scBytes)
	Zeroize(kSc)
	ok := subtle.ConstantTimeCompare(tBytes, expected) == 1
	Zeroize(expected)
	if !ok {
		return "", newErr(CodeBadSeal, "invalid sc.get tag")
	}
	return B64URLEncode(scBytes), nil
}

func SCIsFresh(verifiedAt, now time.Time) bool {
	if verifiedAt.IsZero() {
		return false
	}
	age := now.Sub(verifiedAt)
	return age >= 0 && age < SCFreshWindow
}

// ---- Sealed blob ----

func padPlaintext(raw []byte, maxPadded int) ([]byte, error) {
	if len(raw) == 0 {
		return nil, newErr(CodeBadSeal, "empty plaintext")
	}
	paddedLen := ((len(raw) + PadBlock - 1) / PadBlock) * PadBlock
	if paddedLen > maxPadded {
		return nil, newErr(CodeTooLarge, fmt.Sprintf("padded plaintext %d exceeds %d", paddedLen, maxPadded))
	}
	out := make([]byte, paddedLen)
	copy(out, raw)
	return out, nil
}

func unpadPlaintext(padded []byte, maxPadded int) (map[string]any, error) {
	if len(padded) == 0 || len(padded) > maxPadded || len(padded)%PadBlock != 0 {
		return nil, newErr(CodeBadSeal, "invalid padded length")
	}
	end := len(padded)
	for end > 0 && padded[end-1] == 0x00 {
		end--
	}
	if end == 0 || len(padded)-end >= PadBlock {
		return nil, newErr(CodeBadSeal, "invalid zero padding")
	}
	for i := 0; i < end; i++ {
		if padded[i] == 0x00 {
			return nil, newErr(CodeBadSeal, "embedded NUL byte in plaintext")
		}
	}
	var parsed map[string]any
	if err := json.Unmarshal(padded[:end], &parsed); err != nil || parsed == nil {
		return nil, newErr(CodeBadSeal, "invalid decrypted JSON")
	}
	return parsed, nil
}

func trafficGCMEncrypt(kMsg, ad, padded []byte, dir, kind byte, name string) ([]byte, error) {
	observerMu.RLock()
	obs := trafficSealObserver
	observerMu.RUnlock()
	if obs != nil {
		obs(dir, kind, name)
	}
	block, err := aes.NewCipher(kMsg)
	if err != nil {
		return nil, newErr(CodeBadSeal, err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, newErr(CodeBadSeal, err.Error())
	}
	return gcm.Seal(nil, zeroNonce12, padded, ad), nil
}

func trafficGCMDecrypt(kMsg, ad, ctAndTag []byte) ([]byte, error) {
	if len(ctAndTag) < GCMTagBytes {
		return nil, newErr(CodeBadSeal, "ciphertext too short")
	}
	block, err := aes.NewCipher(kMsg)
	if err != nil {
		return nil, newErr(CodeBadSeal, err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, newErr(CodeBadSeal, err.Error())
	}
	pt, err := gcm.Open(nil, zeroNonce12, ctAndTag, ad)
	if err != nil {
		return nil, newErr(CodeBadSeal, "AEAD verification failed")
	}
	return pt, nil
}

func BuildBlobHeader(kindByte byte, kid, sc, n []byte) []byte {
	h := make([]byte, BlobHeaderBytes)
	h[0] = BlobVersion
	h[1] = kindByte
	copy(h[2:10], kid)
	copy(h[10:26], sc)
	copy(h[26:42], n)
	return h
}

func BuildBlobAD(dirByte byte, devBytes, nameBytes, bindBytes, header []byte) []byte {
	out := make([]byte, 0, 7+1+1+len(devBytes)+1+len(nameBytes)+16+BlobHeaderBytes)
	out = append(out, "molty/1"...)
	out = append(out, dirByte, byte(len(devBytes)))
	out = append(out, devBytes...)
	out = append(out, byte(len(nameBytes)))
	out = append(out, nameBytes...)
	out = append(out, bindBytes...)
	out = append(out, header...)
	return out
}

type SealOpts struct {
	RID []byte
	N   []byte
}

func sealWithDir(link Link, scB64 string, dirByte, kindByte byte, name string, bind []byte, payload any, opt SealOpts) (string, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return "", err
	}
	scBytes, err := decodeFixedB64(scB64, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	nameBytes, err := validateASCII(name, "name", CodeBadSeal)
	if err != nil {
		return "", err
	}
	jsonBytes, err := CanonicalJSON(payload)
	if err != nil {
		return "", err
	}
	padded, err := padPlaintext(jsonBytes, MaxSealedPlaintext)
	if err != nil {
		return "", err
	}
	var nBytes []byte
	if len(opt.N) > 0 {
		if len(opt.N) != 16 {
			return "", newErr(CodeBadSeal, "n must be 16 bytes")
		}
		nBytes = opt.N
	} else {
		nBytes, err = randBytes(16)
		if err != nil {
			return "", err
		}
	}
	header := BuildBlobHeader(kindByte, kidBytes, scBytes, nBytes)
	ad := BuildBlobAD(dirByte, devBytes, nameBytes, bind, header)
	kA2d, kD2a, err := DeriveSessionKeys(rootBytes, scBytes)
	if err != nil {
		return "", err
	}
	kDir := kA2d
	if dirByte == DirD2A {
		kDir = kD2a
	}
	kMsg, err := DeriveMessageKey(kDir, nBytes)
	Zeroize(kA2d)
	Zeroize(kD2a)
	if err != nil {
		return "", err
	}
	defer Zeroize(kMsg)
	ctAndTag, err := trafficGCMEncrypt(kMsg, ad, padded, dirByte, kindByte, name)
	if err != nil {
		return "", err
	}
	out := make([]byte, 0, len(header)+len(ctAndTag))
	out = append(out, header...)
	out = append(out, ctAndTag...)
	return B64URLEncode(out), nil
}

type Opened struct {
	Kind     string
	KindByte byte
	SC       string
	Data     map[string]any
}

type OpenedRequest struct {
	Kind     string
	KindByte byte
	SC       string
	RID      string
	Args     map[string]any
}

func openWithDir(link Link, expectedDir byte, name, blobB64 string, bind []byte) (Opened, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	nameBytes, err := validateASCII(name, "name", CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	raw, err := B64URLDecode(blobB64, CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	if len(raw) < BlobOverhead+PadBlock || len(raw) > MaxSealedBlob || (len(raw)-BlobOverhead)%PadBlock != 0 {
		return Opened{}, newErr(CodeBadSeal, "invalid blob length")
	}
	header := raw[:BlobHeaderBytes]
	if header[0] != BlobVersion {
		return Opened{}, newErr(CodeBadSeal, "unsupported blob version")
	}
	kindByte := header[1]
	if expectedDir == DirA2D {
		if kindByte != KindRequest {
			return Opened{}, newErr(CodeBadSeal, "invalid request kind")
		}
	} else {
		if kindByte != KindAck && kindByte != KindResult && kindByte != KindEvent && kindByte != KindFinal {
			return Opened{}, newErr(CodeBadSeal, "invalid reply kind")
		}
	}
	if subtle.ConstantTimeCompare(header[2:10], kidBytes) != 1 {
		return Opened{}, newErr(CodeBadSeal, "kid mismatch")
	}
	scBytes := header[10:26]
	nBytes := header[26:42]
	ad := BuildBlobAD(expectedDir, devBytes, nameBytes, bind, header)
	kA2d, kD2a, err := DeriveSessionKeys(rootBytes, scBytes)
	if err != nil {
		return Opened{}, err
	}
	kDir := kA2d
	if expectedDir == DirD2A {
		kDir = kD2a
	}
	kMsg, err := DeriveMessageKey(kDir, nBytes)
	Zeroize(kA2d)
	Zeroize(kD2a)
	if err != nil {
		return Opened{}, err
	}
	defer Zeroize(kMsg)
	padded, err := trafficGCMDecrypt(kMsg, ad, raw[BlobHeaderBytes:])
	if err != nil {
		return Opened{}, err
	}
	data, err := unpadPlaintext(padded, MaxSealedPlaintext)
	if err != nil {
		return Opened{}, err
	}
	return Opened{
		Kind:     kindToName[kindByte],
		KindByte: kindByte,
		SC:       B64URLEncode(scBytes),
		Data:     data,
	}, nil
}

// Seal encrypts an agent-to-board command request. Returns blob and rid (both base64url).
func Seal(link Link, scB64, name string, args map[string]any, opts ...SealOpts) (blob, rid string, err error) {
	if args == nil {
		args = map[string]any{}
	}
	var opt SealOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	var ridBytes []byte
	if len(opt.RID) > 0 {
		if len(opt.RID) != 16 {
			return "", "", newErr(CodeBadSeal, "rid must be 16 bytes")
		}
		ridBytes = opt.RID
	} else {
		ridBytes, err = randBytes(16)
		if err != nil {
			return "", "", err
		}
	}
	rid = B64URLEncode(ridBytes)
	payload := map[string]any{"rid": rid, "args": args}
	blob, err = sealWithDir(link, scB64, DirA2D, KindRequest, name, zeroBind16, payload, opt)
	if err != nil {
		return "", "", err
	}
	return blob, rid, nil
}

// Open decrypts a board-to-agent reply or event bound to rid.
func Open(link Link, name, blobB64, ridB64 string) (Opened, error) {
	ridBytes, err := decodeFixedB64(ridB64, 16, CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	return openWithDir(link, DirD2A, name, blobB64, ridBytes)
}

// OpenRequest decrypts an agent-to-board request blob (device/test side).
func OpenRequest(link Link, name, blobB64 string) (OpenedRequest, error) {
	opened, err := openWithDir(link, DirA2D, name, blobB64, zeroBind16)
	if err != nil {
		return OpenedRequest{}, err
	}
	ridStr, ok := opened.Data["rid"].(string)
	if !ok {
		return OpenedRequest{}, newErr(CodeBadSeal, "request missing rid")
	}
	if _, err := decodeFixedB64(ridStr, 16, CodeBadSeal); err != nil {
		return OpenedRequest{}, err
	}
	args, ok := opened.Data["args"].(map[string]any)
	if !ok {
		return OpenedRequest{}, newErr(CodeBadSeal, "request missing args")
	}
	return OpenedRequest{
		Kind:     opened.Kind,
		KindByte: opened.KindByte,
		SC:       opened.SC,
		RID:      ridStr,
		Args:     args,
	}, nil
}

// SealReply encrypts a board-to-agent reply or event bound to rid (device/test side).
func SealReply(link Link, scB64, kind, name, ridB64 string, data map[string]any, opts ...SealOpts) (string, error) {
	kindByte, ok := nameToKind[kind]
	if !ok || kindByte == KindRequest {
		return "", newErr(CodeBadSeal, "invalid reply kind")
	}
	if data == nil {
		return "", newErr(CodeBadSeal, "reply data must be non-nil")
	}
	ridBytes, err := decodeFixedB64(ridB64, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	var opt SealOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	return sealWithDir(link, scB64, DirD2A, kindByte, name, ridBytes, data, opt)
}

// ---- Replay, retry and completion rules ----

func IsMutation(name string) bool {
	return !readCommands[name]
}

func IsPrivateAllowed(name string) bool {
	return privateSealedCommands[name]
}

func IsTerminalReply(op, kind, replyName string, data map[string]any) bool {
	switch op {
	case "ask":
		if kind == "final" && replyName == "answer" {
			return true
		}
		if kind == "result" && replyName == "ask" {
			if okVal, has := data["ok"].(bool); has && !okVal {
				return true
			}
		}
		return false
	case "pkg.install":
		if kind == "final" && replyName == "end" {
			return true
		}
		if kind == "result" && replyName == "pkg.install" {
			if okVal, has := data["ok"].(bool); has && !okVal {
				return true
			}
		}
		return false
	default:
		return kind == "result" && replyName == op
	}
}

func IsSubscriptionEnd(kind, replyName string) bool {
	return kind == "final" && replyName == "end"
}

type sessionSet struct {
	sc   string
	rids map[string]struct{}
}

// ReplayWindow tracks per-slot request ids across current and previous session challenges.
type ReplayWindow struct {
	current sessionSet
	prev    *sessionSet
}

func NewReplayWindow(initialSC string) (*ReplayWindow, error) {
	if _, err := decodeFixedB64(initialSC, 16, CodeBadSeal); err != nil {
		return nil, err
	}
	return &ReplayWindow{
		current: sessionSet{sc: initialSC, rids: make(map[string]struct{})},
	}, nil
}

func (w *ReplayWindow) Roll(newSC string) error {
	if _, err := decodeFixedB64(newSC, 16, CodeBadSeal); err != nil {
		return err
	}
	prev := w.current
	w.prev = &prev
	w.current = sessionSet{sc: newSC, rids: make(map[string]struct{})}
	return nil
}

func (w *ReplayWindow) CheckAndReserve(sc, rid string) error {
	if _, err := decodeFixedB64(sc, 16, CodeBadSeal); err != nil {
		return err
	}
	if _, err := decodeFixedB64(rid, 16, CodeBadSeal); err != nil {
		return err
	}
	var target *sessionSet
	if sc == w.current.sc {
		target = &w.current
	} else if w.prev != nil && sc == w.prev.sc {
		target = w.prev
	} else {
		return newErr(CodeStaleSession, "unknown session challenge")
	}
	if _, dup := w.current.rids[rid]; dup {
		return newErr(CodeReplay, "duplicate request id")
	}
	if w.prev != nil {
		if _, dup := w.prev.rids[rid]; dup {
			return newErr(CodeReplay, "duplicate request id")
		}
	}
	if len(target.rids) >= ReplaySetMax {
		return newErr(CodeBusy, "replay set full")
	}
	target.rids[rid] = struct{}{}
	return nil
}

// SeqTracker enforces strictly increasing subscription event seq per session.
type SeqTracker struct {
	highest map[string]int
}

func NewSeqTracker() *SeqTracker {
	return &SeqTracker{highest: make(map[string]int)}
}

func (s *SeqTracker) Accept(sc string, seq int) error {
	if _, err := decodeFixedB64(sc, 16, CodeBadSeal); err != nil {
		return err
	}
	if seq < 1 {
		return newErr(CodeBadSeal, "invalid event seq")
	}
	if seq <= s.highest[sc] {
		return newErr(CodeReplay, "replayed event seq")
	}
	s.highest[sc] = seq
	return nil
}

func (s *SeqTracker) Highest(sc string) int {
	return s.highest[sc]
}

// PendingRequest enforces no-reseal on mutations and at-most-one terminal reply.
type PendingRequest struct {
	Link       Link
	Name       string
	Args       map[string]any
	Mutation   bool
	SC         string
	SCVerified time.Time
	RID        string
	Blob       string
	Sent       bool
	Done       bool
}

type ReplyOutcome struct {
	Accepted  bool
	Duplicate bool
	Terminal  bool
	Opened    Opened
}

func NewPendingRequest(link Link, sc string, scVerifiedAt time.Time, name string, args map[string]any, opts ...SealOpts) (*PendingRequest, error) {
	if !IsPrivateAllowed(name) {
		return nil, newErr(CodePrivateMode, "command not allowed in private mode")
	}
	blob, rid, err := Seal(link, sc, name, args, opts...)
	if err != nil {
		return nil, err
	}
	return &PendingRequest{
		Link:       link,
		Name:       name,
		Args:       args,
		Mutation:   IsMutation(name),
		SC:         sc,
		SCVerified: scVerifiedAt,
		RID:        rid,
		Blob:       blob,
	}, nil
}

func (p *PendingRequest) BlobForSend(now time.Time) (string, error) {
	if !p.Sent {
		if !SCIsFresh(p.SCVerified, now) {
			return "", newErr(CodeStaleSession, "sc is not fresh")
		}
		p.Sent = true
		return p.Blob, nil
	}
	if p.Mutation {
		if !SCIsFresh(p.SCVerified, now) {
			return "", newErr(CodeOutcomeUnknown, "mutation sc expired; refusing to reseal")
		}
		return p.Blob, nil
	}
	if !SCIsFresh(p.SCVerified, now) {
		return "", newErr(CodeStaleSession, "read sc expired")
	}
	return p.Blob, nil
}

func (p *PendingRequest) ResealRead(newSC string, newSCVerifiedAt time.Time, opts ...SealOpts) error {
	if p.Mutation && p.Sent {
		return newErr(CodeOutcomeUnknown, "never reseal a mutation after it may have left")
	}
	blob, rid, err := Seal(p.Link, newSC, p.Name, p.Args, opts...)
	if err != nil {
		return err
	}
	p.SC = newSC
	p.SCVerified = newSCVerifiedAt
	p.Blob = blob
	p.RID = rid
	p.Sent = false
	return nil
}

func (p *PendingRequest) AcceptReply(replyName, replyBlob string) (ReplyOutcome, error) {
	opened, err := Open(p.Link, replyName, replyBlob, p.RID)
	if err != nil {
		return ReplyOutcome{}, err
	}
	if p.Done {
		return ReplyOutcome{Accepted: false, Duplicate: true, Terminal: false, Opened: opened}, nil
	}
	terminal := IsTerminalReply(p.Name, opened.Kind, replyName, opened.Data)
	if terminal {
		p.Done = true
	}
	return ReplyOutcome{Accepted: true, Duplicate: false, Terminal: terminal, Opened: opened}, nil
}

// ---- Sealed notes ----

func BuildNotesAD(devBytes, kidBytes []byte) []byte {
	out := make([]byte, 0, len("molty/1 notes")+1+len(devBytes)+8)
	out = append(out, "molty/1 notes"...)
	out = append(out, byte(len(devBytes)))
	out = append(out, devBytes...)
	out = append(out, kidBytes...)
	return out
}

func NotesSeal(link Link, doc map[string]any, nOpt ...[]byte) (string, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return "", err
	}
	if doc == nil {
		return "", newErr(CodeBadSeal, "notes doc must be non-nil")
	}
	jsonBytes, err := CanonicalJSON(doc)
	if err != nil {
		return "", err
	}
	padded, err := padPlaintext(jsonBytes, MaxNotesPlaintext)
	if err != nil {
		return "", err
	}
	var nBytes []byte
	if len(nOpt) > 0 && len(nOpt[0]) > 0 {
		if len(nOpt[0]) != 16 {
			return "", newErr(CodeBadSeal, "n must be 16 bytes")
		}
		nBytes = nOpt[0]
	} else {
		nBytes, err = randBytes(16)
		if err != nil {
			return "", err
		}
	}
	kNotes := hkdfSHA256(nil, rootBytes, "molty/1 notes", 32)
	kMsg, err := DeriveMessageKey(kNotes, nBytes)
	Zeroize(kNotes)
	if err != nil {
		return "", err
	}
	defer Zeroize(kMsg)
	ad := BuildNotesAD(devBytes, kidBytes)
	ctAndTag, err := trafficGCMEncrypt(kMsg, ad, padded, DirA2D, 0, "notes")
	if err != nil {
		return "", err
	}
	out := make([]byte, 0, 1+16+len(ctAndTag))
	out = append(out, NotesVersion)
	out = append(out, nBytes...)
	out = append(out, ctAndTag...)
	return B64URLEncode(out), nil
}

func NotesOpen(link Link, recordB64 string) (map[string]any, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return nil, err
	}
	raw, err := B64URLDecode(recordB64, CodeBadSeal)
	if err != nil {
		return nil, err
	}
	if len(raw) < NotesOverhead+PadBlock || len(raw) > MaxNotesRecord || (len(raw)-NotesOverhead)%PadBlock != 0 {
		return nil, newErr(CodeBadSeal, "invalid notes record length")
	}
	if raw[0] != NotesVersion {
		return nil, newErr(CodeBadSeal, "unsupported notes version")
	}
	nBytes := raw[1:17]
	kNotes := hkdfSHA256(nil, rootBytes, "molty/1 notes", 32)
	kMsg, err := DeriveMessageKey(kNotes, nBytes)
	Zeroize(kNotes)
	if err != nil {
		return nil, err
	}
	defer Zeroize(kMsg)
	ad := BuildNotesAD(devBytes, kidBytes)
	padded, err := trafficGCMDecrypt(kMsg, ad, raw[17:])
	if err != nil {
		return nil, err
	}
	return unpadPlaintext(padded, MaxNotesPlaintext)
}
