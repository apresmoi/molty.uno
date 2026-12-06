// SPDX-License-Identifier: MIT
// Package seal implements Molty's end-to-end encryption (Go stdlib only),
// matching skills/molty/scripts/lib/seal.mjs byte for byte.
package seal

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"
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

	NotesHeaderBytes  = 17
	NotesOverhead     = NotesHeaderBytes + GCMTagBytes // 33
	MaxNotesPlaintext = 6080                           // 95 * 64
	MaxNotesRecord    = MaxNotesPlaintext + NotesOverhead

	MaxPrivateShowTextBytes       = 4096
	MaxSceneParamsBytes           = 8192
	MaxSceneTTLS                  = 600
	MaxAskOptions                 = 5
	MaxAskTitle                   = 40
	MaxAskTimeoutS                = 120
	MaxProgressStep               = 80
	MaxMoodHoldS                  = 3600
	MaxBuzzSegs                   = 8
	MaxBuzzMS                     = 2000
	MaxRhythms                    = 96
	MaxRhythmBytes                = 32768
	MaxRhythmRegions              = 16
	RhythmSyncMS                  = 250
	MaxWaveKinds                  = 32
	MaxWaveBytes                  = 8192
	MaxPkgBytes                   = 262144
	MaxPkgURLBytes                = 383
	PkgURLPrefix                  = "https://raw.githubusercontent.com/"
	MaxSafeJSONInt          int64 = 9007199254740991 // 2^53 - 1
	MaxJSONDepth                  = 64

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

	zeroNonce12 = make([]byte, 12)
	zeroBind16  = make([]byte, 16)

	readCommands = map[string]bool{"status": true, "creature.list": true, "pkg.list": true, "imu": true}
	zeroArgCmds  = map[string]bool{
		"status": true, "creature.list": true, "pkg.list": true, "imu": true,
		"scene.clear": true, "rhythm.stop": true, "wave.stop": true, "unpair": true,
	}
	privateSealedCommands = map[string]bool{
		"show": true, "ask": true, "progress": true, "mood": true, "act": true,
		"buzz": true, "volume": true, "gestures": true,
		"scene.play": true, "scene.queue": true, "scene.clear": true,
		"creature.select": true, "creature.list": true,
		"rhythm.play": true, "rhythm.set": true, "rhythm.stop": true,
		"wave.play": true, "wave.set": true, "wave.stop": true,
		"pkg.install": true, "pkg.remove": true, "pkg.list": true,
		"status": true, "imu": true, "unpair": true,
	}
	kindToName = map[byte]string{KindRequest: "request", KindAck: "ack", KindResult: "result", KindEvent: "event", KindFinal: "final"}
	nameToKind = map[string]byte{"request": KindRequest, "ack": KindAck, "result": KindResult, "event": KindEvent, "final": KindFinal}

	moodNames = map[string]bool{
		"idle": true, "listening": true, "thinking": true, "speaking": true,
		"happy": true, "sleepy": true, "surprised": true, "working": true,
	}
	colorNames = map[string]bool{
		"green": true, "red": true, "amber": true, "blue": true,
		"violet": true, "pink": true, "cyan": true, "white": true,
	}
	gestureInputs = map[string]bool{
		"tap": true, "double_tap": true, "button_accept": true, "button_reject": true,
	}
	gestureActions = map[string]bool{
		"none": true, "talk": true, "event": true, "stop": true, "screen": true, "hold": true,
	}

	observerMu          sync.RWMutex
	trafficSealObserver func(dir, kind byte, name string)
)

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
	return errors.As(target, &other) && e.Code == other.Code
}

func newErr(code, msg string) *Error { return &Error{Code: code, Msg: msg} }

func setTrafficSealObserver(fn func(dir, kind byte, name string)) {
	observerMu.Lock()
	trafficSealObserver = fn
	observerMu.Unlock()
}

type Link struct {
	V        int    `json:"v"`
	Relay    string `json:"relay,omitempty"`
	DeviceID string `json:"device_id"`
	Kid      string `json:"kid"`
	Root     string `json:"root"`
	Name     string `json:"name,omitempty"`
	PairedAt string `json:"paired_at,omitempty"`
}

func B64URLEncode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func B64URLDecode(s, code string) ([]byte, error) {
	if s == "" {
		return nil, newErr(code, "empty base64url")
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return nil, newErr(code, "invalid base64url character")
		}
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || base64.RawURLEncoding.EncodeToString(raw) != s {
		return nil, newErr(code, "invalid or non-canonical base64url")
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

func pickRand(opt []byte, n int, code string) ([]byte, error) {
	if len(opt) > 0 {
		if len(opt) != n {
			return nil, newErr(code, fmt.Sprintf("expected %d bytes", n))
		}
		return append([]byte(nil), opt...), nil
	}
	return randBytes(n)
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

func isValidPkgID(s string) bool {
	if len(s) < 1 || len(s) > 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return true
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
		if c := link.Kid[i]; !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return nil, nil, nil, newErr(code, "kid must be 16 lowercase hex chars")
		}
	}
	kidBytes, err = hex.DecodeString(link.Kid)
	if err != nil || len(kidBytes) != 8 {
		return nil, nil, nil, newErr(code, "invalid kid")
	}
	rootBytes, err = decodeFixedB64(link.Root, 32, code)
	return devBytes, kidBytes, rootBytes, err
}

// ---- Canonical JSON (UTF-8 key order, valid Unicode scalar strings, safe IEEE-754 numbers) ----

const hexDigits = "0123456789abcdef"

func appendCanonicalString(dst []byte, s string) ([]byte, error) {
	if !utf8.ValidString(s) {
		return nil, newErr(CodeBadSeal, "invalid UTF-8 in JSON string")
	}
	dst = append(dst, '"')
	for i := 0; i < len(s); i++ {
		switch c := s[i]; c {
		case '"', '\\':
			dst = append(dst, '\\', c)
		case '\b':
			dst = append(dst, '\\', 'b')
		case '\f':
			dst = append(dst, '\\', 'f')
		case '\n':
			dst = append(dst, '\\', 'n')
		case '\r':
			dst = append(dst, '\\', 'r')
		case '\t':
			dst = append(dst, '\\', 't')
		default:
			if c < 0x20 {
				dst = append(dst, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0x0f])
			} else {
				dst = append(dst, c)
			}
		}
	}
	return append(dst, '"'), nil
}

func appendCanonicalFloat(dst []byte, f float64) ([]byte, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > float64(MaxSafeJSONInt) {
		return nil, newErr(CodeBadSeal, "JSON number out of safe range")
	}
	if f == 0 {
		return append(dst, '0'), nil
	}
	if math.Trunc(f) == f {
		return strconv.AppendInt(dst, int64(f), 10), nil
	}
	if f < 0 {
		dst = append(dst, '-')
		f = -f
	}
	s := strconv.FormatFloat(f, 'e', -1, 64)
	eIdx := strings.IndexByte(s, 'e')
	exp, _ := strconv.Atoi(s[eIdx+1:])
	digits := strings.Replace(s[:eIdx], ".", "", 1)
	if exp >= -6 && exp < 21 {
		if exp < 0 {
			dst = append(dst, '0', '.')
			return append(append(dst, bytes.Repeat([]byte{'0'}, -exp-1)...), digits...), nil
		}
		intDigits := exp + 1
		if intDigits >= len(digits) {
			return append(append(dst, digits...), bytes.Repeat([]byte{'0'}, intDigits-len(digits))...), nil
		}
		return append(append(append(dst, digits[:intDigits]...), '.'), digits[intDigits:]...), nil
	}
	dst = append(dst, digits[0])
	if len(digits) > 1 {
		dst = append(append(dst, '.'), digits[1:]...)
	}
	return strconv.AppendInt(append(dst, 'e', '-'), int64(-exp), 10), nil
}

func isValidJSONNumberSyntax(s string) bool {
	n := len(s)
	if n == 0 {
		return false
	}
	i := 0
	if s[i] == '-' {
		i++
		if i >= n {
			return false
		}
	}
	if s[i] == '0' {
		i++
	} else if s[i] >= '1' && s[i] <= '9' {
		i++
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	} else {
		return false
	}
	if i < n && s[i] == '.' {
		i++
		if i >= n || s[i] < '0' || s[i] > '9' {
			return false
		}
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	}
	if i < n && (s[i] == 'e' || s[i] == 'E') {
		i++
		if i < n && (s[i] == '+' || s[i] == '-') {
			i++
		}
		if i >= n || s[i] < '0' || s[i] > '9' {
			return false
		}
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	}
	return i == n
}

func parseJSONNumber(numStr string) (float64, error) {
	if !isValidJSONNumberSyntax(numStr) {
		return 0, newErr(CodeBadSeal, "invalid JSON number")
	}
	if !strings.ContainsAny(numStr, ".eE") {
		n, err := strconv.ParseInt(numStr, 10, 64)
		if err != nil || n < -MaxSafeJSONInt || n > MaxSafeJSONInt {
			return 0, newErr(CodeBadSeal, "JSON integer out of safe range")
		}
		return float64(n), nil
	}
	f, err := strconv.ParseFloat(numStr, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > float64(MaxSafeJSONInt) {
		return 0, newErr(CodeBadSeal, "JSON number out of safe range")
	}
	if f == 0 {
		return 0, nil
	}
	return f, nil
}

type visitKey struct {
	typ reflect.Type
	ptr uintptr
}

func appendCanonicalValue(dst []byte, v any, depth int, seen map[visitKey]struct{}) ([]byte, error) {
	if v == nil {
		return append(dst, "null"...), nil
	}
	switch x := v.(type) {
	case json.Number:
		f, err := parseJSONNumber(string(x))
		if err != nil {
			return nil, err
		}
		return appendCanonicalFloat(dst, f)
	case CueMark:
		if depth+1 > MaxJSONDepth {
			return nil, newErr(CodeBadSeal, "JSON nesting too deep")
		}
		dst, err := appendCanonicalValue(append(dst, '['), x.Word, depth+1, seen)
		if err != nil {
			return nil, err
		}
		dst, err = appendCanonicalString(append(dst, ','), x.Name)
		if err != nil {
			return nil, err
		}
		return append(dst, ']'), nil
	case json.Marshaler:
		raw, err := x.MarshalJSON()
		if err != nil {
			return nil, newErr(CodeBadSeal, err.Error())
		}
		decoded, err := decodeStrictJSONValueDepth(raw, depth, CodeBadSeal)
		if err != nil {
			return nil, err
		}
		return appendCanonicalValue(dst, decoded, depth, seen)
	}

	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Bool:
		return strconv.AppendBool(dst, rv.Bool()), nil
	case reflect.String:
		return appendCanonicalString(dst, rv.String())
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n := rv.Int()
		if n < -MaxSafeJSONInt || n > MaxSafeJSONInt {
			return nil, newErr(CodeBadSeal, "JSON integer out of safe range")
		}
		return strconv.AppendInt(dst, n, 10), nil
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		n := rv.Uint()
		if n > uint64(MaxSafeJSONInt) {
			return nil, newErr(CodeBadSeal, "JSON integer out of safe range")
		}
		return strconv.AppendUint(dst, n, 10), nil
	case reflect.Float32, reflect.Float64:
		return appendCanonicalFloat(dst, rv.Float())
	case reflect.Pointer:
		if rv.IsNil() {
			return append(dst, "null"...), nil
		}
		key := visitKey{typ: rv.Type(), ptr: rv.Pointer()}
		if _, dup := seen[key]; dup {
			return nil, newErr(CodeBadSeal, "cyclic JSON pointer")
		}
		seen[key] = struct{}{}
		defer delete(seen, key)
		return appendCanonicalValue(dst, rv.Elem().Interface(), depth, seen)
	case reflect.Slice, reflect.Array:
		if rv.Kind() == reflect.Slice && rv.IsNil() {
			return append(dst, "null"...), nil
		}
		if depth+1 > MaxJSONDepth {
			return nil, newErr(CodeBadSeal, "JSON nesting too deep")
		}
		if rv.Kind() == reflect.Slice && rv.Len() > 0 {
			key := visitKey{typ: rv.Type(), ptr: rv.Pointer()}
			if _, dup := seen[key]; dup {
				return nil, newErr(CodeBadSeal, "cyclic JSON slice")
			}
			seen[key] = struct{}{}
			defer delete(seen, key)
		}
		dst = append(dst, '[')
		for i := 0; i < rv.Len(); i++ {
			if i > 0 {
				dst = append(dst, ',')
			}
			var err error
			if dst, err = appendCanonicalValue(dst, rv.Index(i).Interface(), depth+1, seen); err != nil {
				return nil, err
			}
		}
		return append(dst, ']'), nil
	case reflect.Map:
		if rv.IsNil() {
			return append(dst, "null"...), nil
		}
		if rv.Type().Key().Kind() != reflect.String {
			return nil, newErr(CodeBadSeal, "JSON object keys must be strings")
		}
		if depth+1 > MaxJSONDepth {
			return nil, newErr(CodeBadSeal, "JSON nesting too deep")
		}
		key := visitKey{typ: rv.Type(), ptr: rv.Pointer()}
		if _, dup := seen[key]; dup {
			return nil, newErr(CodeBadSeal, "cyclic JSON map")
		}
		seen[key] = struct{}{}
		defer delete(seen, key)
		keys := make([]string, 0, rv.Len())
		for _, k := range rv.MapKeys() {
			keys = append(keys, k.String())
		}
		slices.Sort(keys)
		dst = append(dst, '{')
		for i, k := range keys {
			if i > 0 {
				dst = append(dst, ',')
			}
			var err error
			if dst, err = appendCanonicalString(dst, k); err != nil {
				return nil, err
			}
			val := rv.MapIndex(reflect.ValueOf(k).Convert(rv.Type().Key())).Interface()
			if dst, err = appendCanonicalValue(append(dst, ':'), val, depth+1, seen); err != nil {
				return nil, err
			}
		}
		return append(dst, '}'), nil
	default:
		return nil, newErr(CodeBadSeal, "unsupported JSON value")
	}
}

func CanonicalJSON(v any) ([]byte, error) {
	return appendCanonicalValue(make([]byte, 0, 64), v, 0, make(map[visitKey]struct{}))
}

// Strict RFC 8259 JSON parser: rejects UTF-8 BOM, invalid UTF-8, lone surrogate escapes,
// duplicate keys, depth > MaxJSONDepth, unsafe numbers and trailing data.
type strictJSONParser struct {
	raw  []byte
	pos  int
	code string
}

func (p *strictJSONParser) skipWs() {
	for p.pos < len(p.raw) {
		switch p.raw[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *strictJSONParser) readHex4() (rune, error) {
	if p.pos+4 > len(p.raw) {
		return 0, newErr(p.code, "truncated unicode escape")
	}
	var v rune
	for i := 0; i < 4; i++ {
		c := p.raw[p.pos]
		p.pos++
		v <<= 4
		switch {
		case c >= '0' && c <= '9':
			v |= rune(c - '0')
		case c >= 'A' && c <= 'F':
			v |= rune(c - 'A' + 10)
		case c >= 'a' && c <= 'f':
			v |= rune(c - 'a' + 10)
		default:
			return 0, newErr(p.code, "invalid unicode escape")
		}
	}
	return v, nil
}

func (p *strictJSONParser) parseString() (string, error) {
	p.pos++ // skip opening '"'
	var b strings.Builder
	start := p.pos
	for p.pos < len(p.raw) {
		c := p.raw[p.pos]
		if c == '"' {
			b.Write(p.raw[start:p.pos])
			p.pos++
			return b.String(), nil
		}
		if c < 0x20 {
			return "", newErr(p.code, "unescaped control character in JSON string")
		}
		if c == '\\' {
			b.Write(p.raw[start:p.pos])
			p.pos++
			if p.pos >= len(p.raw) {
				return "", newErr(p.code, "truncated JSON escape")
			}
			esc := p.raw[p.pos]
			p.pos++
			switch esc {
			case '"', '\\', '/':
				b.WriteByte(esc)
			case 'b':
				b.WriteByte('\b')
			case 'f':
				b.WriteByte('\f')
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case 'u':
				u, err := p.readHex4()
				if err != nil {
					return "", err
				}
				if u >= 0xDC00 && u <= 0xDFFF {
					return "", newErr(p.code, "lone low surrogate in JSON")
				}
				if u >= 0xD800 && u <= 0xDBFF {
					if p.pos+2 > len(p.raw) || p.raw[p.pos] != '\\' || p.raw[p.pos+1] != 'u' {
						return "", newErr(p.code, "lone high surrogate in JSON")
					}
					p.pos += 2
					lo, err := p.readHex4()
					if err != nil || lo < 0xDC00 || lo > 0xDFFF {
						return "", newErr(p.code, "lone high surrogate in JSON")
					}
					b.WriteRune(utf16.DecodeRune(u, lo))
				} else {
					b.WriteRune(u)
				}
			default:
				return "", newErr(p.code, "invalid JSON escape")
			}
			start = p.pos
			continue
		}
		p.pos++
	}
	return "", newErr(p.code, "unterminated JSON string")
}

func (p *strictJSONParser) parseNumber() (float64, error) {
	start := p.pos
	if p.pos < len(p.raw) && p.raw[p.pos] == '-' {
		p.pos++
	}
	if p.pos >= len(p.raw) {
		return 0, newErr(p.code, "invalid JSON number")
	}
	if p.raw[p.pos] == '0' {
		p.pos++
	} else if p.raw[p.pos] >= '1' && p.raw[p.pos] <= '9' {
		p.pos++
		for p.pos < len(p.raw) && p.raw[p.pos] >= '0' && p.raw[p.pos] <= '9' {
			p.pos++
		}
	} else {
		return 0, newErr(p.code, "invalid JSON number")
	}
	if p.pos < len(p.raw) && p.raw[p.pos] == '.' {
		p.pos++
		if p.pos >= len(p.raw) || p.raw[p.pos] < '0' || p.raw[p.pos] > '9' {
			return 0, newErr(p.code, "invalid JSON fraction")
		}
		for p.pos < len(p.raw) && p.raw[p.pos] >= '0' && p.raw[p.pos] <= '9' {
			p.pos++
		}
	}
	if p.pos < len(p.raw) && (p.raw[p.pos] == 'e' || p.raw[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.raw) && (p.raw[p.pos] == '+' || p.raw[p.pos] == '-') {
			p.pos++
		}
		if p.pos >= len(p.raw) || p.raw[p.pos] < '0' || p.raw[p.pos] > '9' {
			return 0, newErr(p.code, "invalid JSON exponent")
		}
		for p.pos < len(p.raw) && p.raw[p.pos] >= '0' && p.raw[p.pos] <= '9' {
			p.pos++
		}
	}
	f, err := parseJSONNumber(string(p.raw[start:p.pos]))
	if err != nil {
		return 0, newErr(p.code, err.Error())
	}
	return f, nil
}

func (p *strictJSONParser) parseValue(depth int) (any, error) {
	p.skipWs()
	if p.pos >= len(p.raw) {
		return nil, newErr(p.code, "unexpected end of JSON")
	}
	switch c := p.raw[p.pos]; {
	case c == '{':
		if depth+1 > MaxJSONDepth {
			return nil, newErr(p.code, "JSON nesting too deep")
		}
		p.pos++
		p.skipWs()
		obj := make(map[string]any)
		if p.pos < len(p.raw) && p.raw[p.pos] == '}' {
			p.pos++
			return obj, nil
		}
		for {
			p.skipWs()
			if p.pos >= len(p.raw) || p.raw[p.pos] != '"' {
				return nil, newErr(p.code, "expected JSON string key")
			}
			k, err := p.parseString()
			if err != nil {
				return nil, err
			}
			if _, dup := obj[k]; dup {
				return nil, newErr(p.code, "duplicate JSON key")
			}
			p.skipWs()
			if p.pos >= len(p.raw) || p.raw[p.pos] != ':' {
				return nil, newErr(p.code, "expected ':' in JSON object")
			}
			p.pos++
			v, err := p.parseValue(depth + 1)
			if err != nil {
				return nil, err
			}
			obj[k] = v
			p.skipWs()
			if p.pos >= len(p.raw) {
				return nil, newErr(p.code, "unterminated JSON object")
			}
			sep := p.raw[p.pos]
			p.pos++
			if sep == '}' {
				return obj, nil
			}
			if sep != ',' {
				return nil, newErr(p.code, "expected ',' or '}' in JSON object")
			}
		}
	case c == '[':
		if depth+1 > MaxJSONDepth {
			return nil, newErr(p.code, "JSON nesting too deep")
		}
		p.pos++
		p.skipWs()
		arr := make([]any, 0)
		if p.pos < len(p.raw) && p.raw[p.pos] == ']' {
			p.pos++
			return arr, nil
		}
		for {
			v, err := p.parseValue(depth + 1)
			if err != nil {
				return nil, err
			}
			arr = append(arr, v)
			p.skipWs()
			if p.pos >= len(p.raw) {
				return nil, newErr(p.code, "unterminated JSON array")
			}
			sep := p.raw[p.pos]
			p.pos++
			if sep == ']' {
				return arr, nil
			}
			if sep != ',' {
				return nil, newErr(p.code, "expected ',' or ']' in JSON array")
			}
		}
	case c == '"':
		return p.parseString()
	case c == '-' || (c >= '0' && c <= '9'):
		return p.parseNumber()
	case c == 't' && bytes.HasPrefix(p.raw[p.pos:], []byte("true")):
		p.pos += 4
		return true, nil
	case c == 'f' && bytes.HasPrefix(p.raw[p.pos:], []byte("false")):
		p.pos += 5
		return false, nil
	case c == 'n' && bytes.HasPrefix(p.raw[p.pos:], []byte("null")):
		p.pos += 4
		return nil, nil
	default:
		return nil, newErr(p.code, "invalid JSON token")
	}
}

func decodeStrictJSONValueDepth(raw []byte, startDepth int, code string) (any, error) {
	if len(raw) >= 3 && raw[0] == 0xef && raw[1] == 0xbb && raw[2] == 0xbf {
		return nil, newErr(code, "UTF-8 BOM not allowed in JSON")
	}
	if !utf8.Valid(raw) {
		return nil, newErr(code, "invalid UTF-8 in JSON")
	}
	p := strictJSONParser{raw: raw, code: code}
	v, err := p.parseValue(startDepth)
	if err != nil {
		return nil, err
	}
	p.skipWs()
	if p.pos != len(p.raw) {
		return nil, newErr(code, "trailing data in JSON")
	}
	return v, nil
}

func decodeStrictJSONValue(raw []byte, code string) (any, error) {
	return decodeStrictJSONValueDepth(raw, 0, code)
}

func parseJSONObject(raw []byte, code string) (map[string]any, error) {
	v, err := decodeStrictJSONValue(raw, code)
	if err != nil {
		return nil, err
	}
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		return nil, newErr(code, "JSON must be an object")
	}
	return m, nil
}

// ---- Invite, prologue & pairing ----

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
	return append(append(append(append(append(out, "molty-pair/1"...), 0x00), dev...), 0x00), inviteID...), nil
}

func confirmTag(kConf, h, crid []byte) []byte {
	return hmacSHA256(kConf, []byte("molty/1 confirm"), h, crid)
}

func receiptTag(kRcpt, h, crid []byte, decision byte, kid []byte) []byte {
	return hmacSHA256(kRcpt, []byte("molty/1 receipt"), h, crid, []byte{decision}, kid)
}

type PairState struct {
	stage, deviceID, name, inviteID, kidHex string
	hs                                      *noiseState
	h, crid, kid, root, kRcpt               []byte
}

type PairFinishOpts struct {
	Relay    string
	PairedAt string
}

func initPairingNoise(invite, deviceID string) (*noiseState, string, error) {
	psk, err := ParseInvite(invite)
	if err != nil {
		return nil, "", err
	}
	defer Zeroize(psk)
	inviteID, _ := DeriveInviteID(psk)
	prologue, err := BuildPrologue(deviceID, inviteID)
	if err != nil {
		return nil, "", err
	}
	hs, err := noiseInit(psk, prologue)
	if err != nil {
		return nil, "", err
	}
	return hs, hex.EncodeToString(inviteID), nil
}

func pairStartWithKey(invite, deviceID, name string, ephemeralPriv []byte) (*PairState, string, string, error) {
	if err := validateAgentName(name); err != nil {
		return nil, "", "", err
	}
	hs, invHex, err := initPairingNoise(invite, deviceID)
	if err != nil {
		return nil, "", "", err
	}
	payload, err := CanonicalJSON(map[string]string{"name": name})
	if err != nil {
		hs.erase()
		return nil, "", "", err
	}
	m1Bytes, err := noiseWriteM1(hs, payload, ephemeralPriv)
	if err != nil {
		return nil, "", "", err
	}
	return &PairState{stage: "started", deviceID: deviceID, name: name, inviteID: invHex, hs: hs}, B64URLEncode(m1Bytes), invHex, nil
}

func PairStart(invite, deviceID, name string) (*PairState, string, string, error) {
	return pairStartWithKey(invite, deviceID, name, nil)
}

func pairOfferWithCRID(state *PairState, m2B64 string, cridOpt []byte) (*PairState, string, string, error) {
	if state == nil || state.stage != "started" || state.hs == nil {
		return nil, "", "", newErr(CodeBadInvite, "invalid pairing state")
	}
	hs := state.hs
	state.hs, state.stage = nil, "failed"
	defer hs.erase()

	m2Bytes, err := B64URLDecode(m2B64, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
	}
	res, err := noiseReadM2(hs, m2Bytes)
	if err != nil {
		return nil, "", "", err
	}
	defer Zeroize(res.K1)
	defer Zeroize(res.K2)

	parsed, err := parseJSONObject(res.Payload, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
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

	crid, err := pickRand(cridOpt, 16, CodeBadInvite)
	if err != nil {
		Zeroize(derived.Root)
		Zeroize(derived.KRcpt)
		return nil, "", "", err
	}
	confBuf := append(append(make([]byte, 0, 48), crid...), confirmTag(derived.KConf, res.H, crid)...)
	return &PairState{
		stage: "offered", deviceID: state.deviceID, name: state.name,
		h: res.H, crid: crid, kid: derived.Kid, kidHex: derived.KidHex, root: derived.Root, kRcpt: derived.KRcpt,
	}, B64URLEncode(confBuf), B64URLEncode(scBytes), nil
}

func PairOffer(state *PairState, m2B64 string) (*PairState, string, string, error) {
	return pairOfferWithCRID(state, m2B64, nil)
}

func PairFinish(state *PairState, receiptB64 string, opts ...PairFinishOpts) (Link, error) {
	if state == nil || state.stage != "offered" || len(state.kRcpt) != 32 || len(state.root) != 32 {
		return Link{}, newErr(CodeNotConfirmed, "invalid pairing state")
	}
	if receiptB64 == "" {
		return Link{}, newErr(CodeNotConfirmed, "missing receipt")
	}
	raw, err := decodeFixedB64(receiptB64, 33, CodeNotConfirmed)
	if err != nil || raw[0] != 0x01 {
		return Link{}, newErr(CodeNotConfirmed, "malformed or rejected receipt")
	}
	expected := receiptTag(state.kRcpt, state.h, state.crid, 0x01, state.kid)
	ok := subtle.ConstantTimeCompare(raw[1:], expected) == 1
	Zeroize(expected)
	if !ok {
		return Link{}, newErr(CodeNotConfirmed, "invalid receipt tag")
	}
	var opt PairFinishOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	if opt.PairedAt == "" {
		opt.PairedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	link := Link{
		V: 1, Relay: opt.Relay, DeviceID: state.deviceID, Kid: state.kidHex,
		Root: B64URLEncode(state.root), Name: state.name, PairedAt: opt.PairedAt,
	}
	Zeroize(state.kRcpt)
	Zeroize(state.h)
	Zeroize(state.crid)
	Zeroize(state.root)
	state.stage = "finished"
	return link, nil
}

type ResponderState struct {
	stage, deviceID, name, kidHex    string
	h, kid, root, kConf, kRcpt, crid []byte
}

func responderAcceptWithKey(invite, deviceID, m1B64 string, sc, ephemeralPriv []byte) (*ResponderState, string, string, error) {
	if len(sc) != 16 {
		return nil, "", "", newErr(CodeBadInvite, "sc must be 16 bytes")
	}
	hs, _, err := initPairingNoise(invite, deviceID)
	if err != nil {
		return nil, "", "", err
	}
	defer hs.erase()

	m1Bytes, err := B64URLDecode(m1B64, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
	}
	p1, err := noiseReadM1(hs, m1Bytes)
	if err != nil {
		return nil, "", "", err
	}
	parsed, err := parseJSONObject(p1, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
	}
	agentName, ok := parsed["name"].(string)
	if !ok {
		return nil, "", "", newErr(CodeBadInvite, "m1 missing name")
	}
	if err := validateAgentName(agentName); err != nil {
		return nil, "", "", err
	}
	p2, err := CanonicalJSON(map[string]string{"sc": B64URLEncode(sc)})
	if err != nil {
		return nil, "", "", err
	}
	res, err := noiseWriteM2(hs, p2, ephemeralPriv)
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
		stage: "offered", deviceID: deviceID, name: agentName, h: res.H,
		kid: derived.Kid, kidHex: derived.KidHex, root: derived.Root, kConf: derived.KConf, kRcpt: derived.KRcpt,
	}, agentName, B64URLEncode(res.M2), nil
}

func ResponderAccept(invite, deviceID, m1B64 string, sc []byte) (*ResponderState, string, string, error) {
	return responderAcceptWithKey(invite, deviceID, m1B64, sc, nil)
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
	out := append([]byte{decision}, receiptTag(state.kRcpt, state.h, state.crid, decision, state.kid)...)
	Zeroize(state.kRcpt)
	Zeroize(state.h)
	Zeroize(state.crid)
	if !approved {
		Zeroize(state.root)
	}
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

func scMac(rootBytes, devBytes, kidBytes, qBytes, scBytes []byte) []byte {
	kSc := hkdfSHA256(nil, rootBytes, "molty/1 sc", 32)
	defer Zeroize(kSc)
	return hmacSHA256(kSc, []byte("molty/1 sc"), []byte{byte(len(devBytes))}, devBytes, kidBytes, qBytes, scBytes)[:16]
}

func scQueryWithQ(link Link, qOpt []byte, at time.Time) (SCQueryMsg, error) {
	if _, _, _, err := parseLink(link, CodeBadSeal); err != nil {
		return SCQueryMsg{}, err
	}
	q, err := pickRand(qOpt, 16, CodeBadSeal)
	if err != nil {
		return SCQueryMsg{}, err
	}
	return SCQueryMsg{Kid: link.Kid, Q: B64URLEncode(q), At: at}, nil
}

func SCQuery(link Link) (SCQueryMsg, error) { return scQueryWithQ(link, nil, time.Now()) }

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
	t := scMac(rootBytes, devBytes, kidBytes, qBytes, sc)
	return SCReplyMsg{SC: B64URLEncode(sc), T: B64URLEncode(t)}, nil
}

func SCVerify(link Link, query SCQueryMsg, reply SCReplyMsg, nowOpt ...time.Time) (string, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return "", err
	}
	if query.At.IsZero() {
		return "", newErr(CodeBadSeal, "sc.get query missing timestamp")
	}
	if query.Kid != "" && query.Kid != link.Kid {
		return "", newErr(CodeBadSeal, "sc.get query kid mismatch")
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
	now := time.Now()
	if len(nowOpt) > 0 {
		if nowOpt[0].IsZero() {
			return "", newErr(CodeBadSeal, "sc.get invalid current time")
		}
		now = nowOpt[0]
	}
	if age := now.Sub(query.At); age < 0 || age > SCQueryTimeout {
		return "", newErr(CodeBadSeal, "sc.get reply expired")
	}
	expected := scMac(rootBytes, devBytes, kidBytes, qBytes, scBytes)
	ok := subtle.ConstantTimeCompare(tBytes, expected) == 1
	Zeroize(expected)
	if !ok {
		return "", newErr(CodeBadSeal, "invalid sc.get tag")
	}
	return B64URLEncode(scBytes), nil
}

func SCIsFresh(verifiedAt, now time.Time) bool {
	if verifiedAt.IsZero() || now.IsZero() {
		return false
	}
	age := now.Sub(verifiedAt)
	return age >= 0 && age < SCFreshWindow
}

// ---- Sealed blobs & notes ----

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
	return parseJSONObject(padded[:end], CodeBadSeal)
}

func trafficGCMEncrypt(kMsg, ad, padded []byte, dir, kind byte, name string) ([]byte, error) {
	observerMu.RLock()
	obs := trafficSealObserver
	observerMu.RUnlock()
	if obs != nil {
		obs(dir, kind, name)
	}
	return aesGCMEncrypt(kMsg, zeroNonce12, ad, padded, CodeBadSeal)
}

func BuildBlobHeader(kindByte byte, kid, sc, n []byte) []byte {
	h := make([]byte, BlobHeaderBytes)
	h[0], h[1] = BlobVersion, kindByte
	copy(h[2:10], kid)
	copy(h[10:26], sc)
	copy(h[26:42], n)
	return h
}

func BuildBlobAD(dirByte byte, devBytes, nameBytes, bindBytes, header []byte) []byte {
	out := make([]byte, 0, 10+len(devBytes)+len(nameBytes)+16+BlobHeaderBytes)
	out = append(out, "molty/1"...)
	out = append(out, dirByte, byte(len(devBytes)))
	out = append(out, devBytes...)
	out = append(out, byte(len(nameBytes)))
	out = append(out, nameBytes...)
	out = append(out, bindBytes...)
	return append(out, header...)
}

func BuildNotesAD(devBytes, kidBytes []byte) []byte {
	out := make([]byte, 0, len("molty/1 notes")+1+len(devBytes)+8)
	out = append(out, "molty/1 notes"...)
	out = append(out, byte(len(devBytes)))
	return append(append(out, devBytes...), kidBytes...)
}

func sealWithDir(link Link, scB64 string, dirByte, kindByte byte, name string, bind []byte, payload any, nOpt []byte) (string, error) {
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
	nBytes, err := pickRand(nOpt, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	header := BuildBlobHeader(kindByte, kidBytes, scBytes, nBytes)
	kMsg := deriveTrafficMsgKey(rootBytes, scBytes, dirByte, nBytes)
	defer Zeroize(kMsg)
	ct, err := trafficGCMEncrypt(kMsg, BuildBlobAD(dirByte, devBytes, nameBytes, bind, header), padded, dirByte, kindByte, name)
	if err != nil {
		return "", err
	}
	return B64URLEncode(append(append(make([]byte, 0, len(header)+len(ct)), header...), ct...)), nil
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
	kindByte := header[1]
	if header[0] != BlobVersion {
		return Opened{}, newErr(CodeBadSeal, "unsupported blob version")
	}
	if (expectedDir == DirA2D && kindByte != KindRequest) || (expectedDir != DirA2D && (kindByte < KindAck || kindByte > KindFinal)) {
		return Opened{}, newErr(CodeBadSeal, "invalid blob kind")
	}
	if subtle.ConstantTimeCompare(header[2:10], kidBytes) != 1 {
		return Opened{}, newErr(CodeBadSeal, "kid mismatch")
	}
	scBytes := header[10:26]
	kMsg := deriveTrafficMsgKey(rootBytes, scBytes, expectedDir, header[26:42])
	defer Zeroize(kMsg)
	padded, err := aesGCMDecrypt(kMsg, zeroNonce12, BuildBlobAD(expectedDir, devBytes, nameBytes, bind, header), raw[BlobHeaderBytes:], CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	data, err := unpadPlaintext(padded, MaxSealedPlaintext)
	if err != nil {
		return Opened{}, err
	}
	return Opened{Kind: kindToName[kindByte], KindByte: kindByte, SC: B64URLEncode(scBytes), Data: data}, nil
}

func sealWithRandom(link Link, scB64, name string, args map[string]any, ridOpt, nOpt []byte) (string, string, error) {
	if args == nil {
		args = map[string]any{}
	}
	ridBytes, err := pickRand(ridOpt, 16, CodeBadSeal)
	if err != nil {
		return "", "", err
	}
	rid := B64URLEncode(ridBytes)
	blob, err := sealWithDir(link, scB64, DirA2D, KindRequest, name, zeroBind16, map[string]any{"rid": rid, "args": args}, nOpt)
	if err != nil {
		return "", "", err
	}
	return blob, rid, nil
}

func Seal(link Link, scB64, name string, args map[string]any) (string, string, error) {
	return sealWithRandom(link, scB64, name, args, nil, nil)
}

func Open(link Link, name, blobB64, ridB64 string) (Opened, error) {
	ridBytes, err := decodeFixedB64(ridB64, 16, CodeBadSeal)
	if err != nil {
		return Opened{}, err
	}
	return openWithDir(link, DirD2A, name, blobB64, ridBytes)
}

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
	return OpenedRequest{Kind: opened.Kind, KindByte: opened.KindByte, SC: opened.SC, RID: ridStr, Args: args}, nil
}

func sealReplyWithRandom(link Link, scB64, kind, name, ridB64 string, data map[string]any, nOpt []byte) (string, error) {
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
	return sealWithDir(link, scB64, DirD2A, kindByte, name, ridBytes, data, nOpt)
}

func SealReply(link Link, scB64, kind, name, ridB64 string, data map[string]any) (string, error) {
	return sealReplyWithRandom(link, scB64, kind, name, ridB64, data, nil)
}

func notesSealWithRandom(link Link, doc map[string]any, nOpt []byte) (string, error) {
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
	nBytes, err := pickRand(nOpt, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	kMsg := deriveNotesMsgKey(rootBytes, nBytes)
	defer Zeroize(kMsg)
	ct, err := trafficGCMEncrypt(kMsg, BuildNotesAD(devBytes, kidBytes), padded, DirA2D, 0, "notes")
	if err != nil {
		return "", err
	}
	out := append(append(append(make([]byte, 0, 17+len(ct)), NotesVersion), nBytes...), ct...)
	return B64URLEncode(out), nil
}

func NotesSeal(link Link, doc map[string]any) (string, error) {
	return notesSealWithRandom(link, doc, nil)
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
	if len(raw) < NotesOverhead+PadBlock || len(raw) > MaxNotesRecord || (len(raw)-NotesOverhead)%PadBlock != 0 || raw[0] != NotesVersion {
		return nil, newErr(CodeBadSeal, "invalid notes record")
	}
	kMsg := deriveNotesMsgKey(rootBytes, raw[1:17])
	defer Zeroize(kMsg)
	padded, err := aesGCMDecrypt(kMsg, zeroNonce12, BuildNotesAD(devBytes, kidBytes), raw[17:], CodeBadSeal)
	if err != nil {
		return nil, err
	}
	return unpadPlaintext(padded, MaxNotesPlaintext)
}

// ---- Private client command validation, replay, retry, completion and subscriptions ----

func IsMutation(name string) bool       { return !readCommands[name] }
func IsPrivateAllowed(name string) bool { return privateSealedCommands[name] }

type PrivateCommandOpts struct {
	Layout        map[string]any
	ResolveLayout func(pkg, layout string) (map[string]any, bool)
}

func unwrapReflect(v reflect.Value) reflect.Value {
	for v.IsValid() && (v.Kind() == reflect.Interface || v.Kind() == reflect.Pointer) {
		if v.IsNil() {
			return reflect.Value{}
		}
		v = v.Elem()
	}
	return v
}

func asSlice(v any) ([]any, bool) {
	if v == nil {
		return nil, false
	}
	if s, ok := v.([]any); ok {
		return s, s != nil
	}
	rv := unwrapReflect(reflect.ValueOf(v))
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) {
		return nil, false
	}
	if rv.Kind() == reflect.Slice && rv.IsNil() {
		return nil, false
	}
	out := make([]any, rv.Len())
	for i := 0; i < rv.Len(); i++ {
		out[i] = rv.Index(i).Interface()
	}
	return out, true
}

func asStringMap(v any) (map[string]any, bool) {
	if v == nil {
		return nil, false
	}
	if m, ok := v.(map[string]any); ok {
		return m, m != nil
	}
	rv := unwrapReflect(reflect.ValueOf(v))
	if !rv.IsValid() || rv.Kind() != reflect.Map || rv.IsNil() || rv.Type().Key().Kind() != reflect.String {
		return nil, false
	}
	out := make(map[string]any, rv.Len())
	iter := rv.MapRange()
	for iter.Next() {
		out[iter.Key().String()] = iter.Value().Interface()
	}
	return out, true
}

func LayoutHasAtlasItem(layout map[string]any) bool {
	if layout == nil {
		return false
	}
	items, ok := asSlice(layout["items"])
	if !ok {
		return false
	}
	for _, it := range items {
		if m, ok := asStringMap(it); ok {
			if k, ok := m["k"].(string); ok && k == "atlas" {
				return true
			}
		}
	}
	return false
}

func asInt64InRange(v any, minVal, maxVal int64) (int64, bool) {
	switch n := v.(type) {
	case int:
		i := int64(n)
		return i, i >= minVal && i <= maxVal
	case int64:
		return n, n >= minVal && n <= maxVal
	case uint64:
		if n > uint64(MaxSafeJSONInt) {
			return 0, false
		}
		i := int64(n)
		return i, i >= minVal && i <= maxVal
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n || math.Abs(n) > float64(MaxSafeJSONInt) {
			return 0, false
		}
		i := int64(n)
		return i, i >= minVal && i <= maxVal
	case json.Number:
		f, err := parseJSONNumber(string(n))
		if err != nil || math.Trunc(f) != f {
			return 0, false
		}
		i := int64(f)
		return i, i >= minVal && i <= maxVal
	default:
		return 0, false
	}
}

func asFiniteFloatInRange(v any, minVal, maxVal float64) (float64, bool) {
	var f float64
	switch n := v.(type) {
	case int:
		f = float64(n)
	case int64:
		if n < -MaxSafeJSONInt || n > MaxSafeJSONInt {
			return 0, false
		}
		f = float64(n)
	case float64:
		f = n
	case json.Number:
		parsed, err := parseJSONNumber(string(n))
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) || f < minVal || f > maxVal {
		return 0, false
	}
	return f, true
}

func isPrintableASCII(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func isLowerHex(s string, exactLen int) bool {
	if len(s) != exactLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isValidIdent(s string, maxLen int, allowDash, allowUnderscore bool) bool {
	if len(s) < 1 || len(s) > maxLen || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			continue
		}
		if (allowDash && c == '-') || (allowUnderscore && c == '_') {
			continue
		}
		return false
	}
	return true
}

func isValidColor(v any) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	s = strings.ToLower(strings.TrimFunc(s, isJSTrimSpace))
	if colorNames[s] {
		return true
	}
	return len(s) == 7 && s[0] == '#' && isLowerHex(s[1:], 6)
}

func askLabelMax(count int) int {
	if count <= 2 {
		return 14
	}
	if count == 3 {
		return 10
	}
	return 8
}

func extractAskLabels(args map[string]any) ([]string, error) {
	opts, ok := asSlice(args["options"])
	if !ok || len(opts) < 1 || len(opts) > MaxAskOptions {
		return nil, newErr(CodeBadSeal, "ask.options must be 1..5 items")
	}
	maxLen := askLabelMax(len(opts))
	seen := make(map[string]bool, len(opts))
	labels := make([]string, 0, len(opts))
	for _, item := range opts {
		raw := item
		if m, isObj := asStringMap(item); isObj {
			if err := assertOnlyKeys(m, map[string]bool{"label": true, "color": true}); err != nil {
				return nil, err
			}
			raw = m["label"]
			if col, has := m["color"]; has && !isValidColor(col) {
				return nil, newErr(CodeBadSeal, "invalid ask option color")
			}
		}
		s, ok := raw.(string)
		if !ok {
			return nil, newErr(CodeBadSeal, "ask option must be a label")
		}
		label := strings.TrimFunc(s, isJSTrimSpace)
		if len(label) < 1 || len(label) > maxLen || !isPrintableASCII(label) {
			return nil, newErr(CodeBadSeal, "invalid ask option label")
		}
		lower := strings.ToLower(label)
		if seen[lower] {
			return nil, newErr(CodeBadSeal, "ask.options must be unique")
		}
		seen[lower] = true
		labels = append(labels, label)
	}
	return labels, nil
}

func isPkgInstallURLOk(url string) bool {
	if len(url) == 0 || len(url) > MaxPkgURLBytes || strings.IndexByte(url, 0) >= 0 || !strings.HasPrefix(url, PkgURLPrefix) {
		return false
	}
	rest := url[len(PkgURLPrefix):]
	if strings.Contains(rest, "..") {
		return false
	}
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '/' || c == '-') {
			return false
		}
	}
	segs := strings.Split(rest, "/")
	if len(segs) < 4 {
		return false
	}
	for _, s := range segs {
		if s == "" || s == "." {
			return false
		}
	}
	return strings.HasSuffix(segs[len(segs)-1], ".json")
}

func assertOnlyKeys(args map[string]any, allowed map[string]bool) error {
	for k := range args {
		if !allowed[k] {
			return newErr(CodeBadSeal, "unknown argument "+k)
		}
	}
	return nil
}

func validateShowMarks(v any) error {
	switch m := v.(type) {
	case []CueMark:
		if len(m) > MaxSayMarks {
			return newErr(CodeBadSeal, "show.marks exceeds max")
		}
		for _, item := range m {
			if item.Word < 0 || item.Word > MaxPrivateShowTextBytes || !cueNames[item.Name] {
				return newErr(CodeBadSeal, "invalid show mark")
			}
		}
		return nil
	default:
		items, ok := asSlice(v)
		if !ok || len(items) > MaxSayMarks {
			return newErr(CodeBadSeal, "show.marks must be an array of at most 16 marks")
		}
		for _, item := range items {
			if cm, ok := item.(CueMark); ok {
				if cm.Word < 0 || cm.Word > MaxPrivateShowTextBytes || !cueNames[cm.Name] {
					return newErr(CodeBadSeal, "invalid show mark")
				}
				continue
			}
			pair, ok := asSlice(item)
			if !ok || len(pair) != 2 {
				return newErr(CodeBadSeal, "invalid show mark")
			}
			if _, ok := asInt64InRange(pair[0], 0, MaxPrivateShowTextBytes); !ok {
				return newErr(CodeBadSeal, "invalid show mark word")
			}
			if s, ok := pair[1].(string); !ok || !cueNames[s] {
				return newErr(CodeBadSeal, "invalid show mark name")
			}
		}
		return nil
	}
}

func validateRhythmCommon(args map[string]any) error {
	if v, has := args["sync"]; has {
		if _, ok := asInt64InRange(v, -RhythmSyncMS, RhythmSyncMS); !ok {
			return newErr(CodeBadSeal, "invalid rhythm.sync")
		}
	}
	if v, has := args["mute"]; has {
		items, ok := asSlice(v)
		if !ok || len(items) > 4 {
			return newErr(CodeBadSeal, "invalid rhythm.mute")
		}
		for _, it := range items {
			s, ok := it.(string)
			if !ok || !isValidIdent(s, 16, true, false) {
				return newErr(CodeBadSeal, "invalid rhythm.mute entry")
			}
		}
	}
	if v, has := args["buzz"]; has {
		if _, ok := v.(bool); !ok {
			return newErr(CodeBadSeal, "rhythm.buzz must be a boolean")
		}
	}
	if v, has := args["paused"]; has {
		if _, ok := v.(bool); !ok {
			return newErr(CodeBadSeal, "rhythm.paused must be a boolean")
		}
	}
	return nil
}

func validateWaveCommon(args map[string]any, maxKinds int, allowExtraPitch bool) error {
	if v, has := args["note"]; has {
		if _, ok := asInt64InRange(v, 0, 11); !ok {
			return newErr(CodeBadSeal, "invalid wave.note")
		}
	}
	if v, has := args["pick"]; has {
		if _, ok := asInt64InRange(v, 0, int64(maxKinds-1)); !ok {
			return newErr(CodeBadSeal, "invalid wave.pick")
		}
	}
	pitchCount := 0
	for _, k := range []string{"midi", "hz"} {
		if _, has := args[k]; has {
			pitchCount++
		}
	}
	if allowExtraPitch {
		for _, k := range []string{"octave", "count"} {
			if _, has := args[k]; has {
				pitchCount++
			}
		}
	}
	if pitchCount > 1 {
		return newErr(CodeBadSeal, "wave pitch fields are mutually exclusive")
	}
	if v, has := args["midi"]; has {
		if _, ok := asFiniteFloatInRange(v, -36, 127); !ok {
			return newErr(CodeBadSeal, "invalid wave.midi")
		}
	}
	if v, has := args["hz"]; has {
		if _, ok := asFiniteFloatInRange(v, 1, 5760); !ok {
			return newErr(CodeBadSeal, "invalid wave.hz")
		}
	}
	if v, has := args["tuning"]; has {
		if s, ok := v.(string); !ok || (s != "just" && s != "equal") {
			return newErr(CodeBadSeal, "wave.tuning must be just or equal")
		}
	}
	if v, has := args["mute"]; has {
		items, ok := asSlice(v)
		if !ok || len(items) > 5 {
			return newErr(CodeBadSeal, "invalid wave.mute")
		}
		for _, it := range items {
			if _, ok := asInt64InRange(it, 1, 5); !ok {
				return newErr(CodeBadSeal, "invalid wave.mute entry")
			}
		}
	}
	if v, has := args["paused"]; has {
		if _, ok := v.(bool); !ok {
			return newErr(CodeBadSeal, "wave.paused must be a boolean")
		}
	}
	return nil
}

func ValidatePrivateCommand(name string, args map[string]any, opts ...PrivateCommandOpts) error {
	if !IsPrivateAllowed(name) {
		return newErr(CodePrivateMode, "command not allowed in private mode")
	}
	if zeroArgCmds[name] {
		return assertOnlyKeys(args, nil)
	}
	var opt PrivateCommandOpts
	if len(opts) > 0 {
		opt = opts[0]
	}
	switch name {
	case "show":
		if err := assertOnlyKeys(args, map[string]bool{"text": true, "marks": true, "wpm": true}); err != nil {
			return err
		}
		text, ok := args["text"].(string)
		if !ok || len(text) == 0 || strings.IndexByte(text, 0) >= 0 {
			return newErr(CodeBadSeal, "show.text must be a non-empty string without NUL")
		}
		if len(text) > MaxPrivateShowTextBytes {
			return newErr(CodeTooLarge, "show.text exceeds 4096 bytes")
		}
		if wpm, has := args["wpm"]; has {
			if _, ok := asInt64InRange(wpm, 100, 800); !ok {
				return newErr(CodeBadSeal, "show.wpm must be an integer 100..800")
			}
		}
		if marks, has := args["marks"]; has {
			return validateShowMarks(marks)
		}
	case "ask":
		if err := assertOnlyKeys(args, map[string]bool{"options": true, "title": true, "colors": true, "timeout_s": true, "timeout_ms": true}); err != nil {
			return err
		}
		labels, err := extractAskLabels(args)
		if err != nil {
			return err
		}
		if titleVal, has := args["title"]; has {
			ts, ok := titleVal.(string)
			if !ok {
				return newErr(CodeBadSeal, "ask.title must be a string")
			}
			t := strings.TrimFunc(ts, isJSTrimSpace)
			if len(t) < 1 || len(t) > MaxAskTitle || !isPrintableASCII(t) {
				return newErr(CodeBadSeal, "invalid ask.title")
			}
		}
		if colVal, has := args["colors"]; has {
			cols, ok := asSlice(colVal)
			if !ok || len(cols) != len(labels) {
				return newErr(CodeBadSeal, "ask.colors must match options length")
			}
			for _, c := range cols {
				if !isValidColor(c) {
					return newErr(CodeBadSeal, "invalid ask.colors entry")
				}
			}
		}
		_, hasS := args["timeout_s"]
		_, hasMS := args["timeout_ms"]
		if hasS && hasMS {
			return newErr(CodeBadSeal, "give timeout_s or timeout_ms, not both")
		}
		if hasS {
			if _, ok := asInt64InRange(args["timeout_s"], 1, MaxAskTimeoutS); !ok {
				return newErr(CodeBadSeal, "invalid ask.timeout_s")
			}
		}
		if hasMS {
			if _, ok := asInt64InRange(args["timeout_ms"], 1000, MaxAskTimeoutS*1000); !ok {
				return newErr(CodeBadSeal, "invalid ask.timeout_ms")
			}
		}
	case "progress":
		if err := assertOnlyKeys(args, map[string]bool{"pct": true, "step": true, "done": true}); err != nil {
			return err
		}
		if pct, has := args["pct"]; has {
			if _, ok := asFiniteFloatInRange(pct, 0, 100); !ok {
				return newErr(CodeBadSeal, "invalid progress.pct")
			}
		}
		if step, has := args["step"]; has {
			s, ok := step.(string)
			if !ok || len(s) == 0 || strings.IndexByte(s, 0) >= 0 || len(s) > MaxProgressStep {
				return newErr(CodeBadSeal, "invalid progress.step")
			}
		}
		if done, has := args["done"]; has {
			if _, ok := done.(bool); !ok {
				return newErr(CodeBadSeal, "progress.done must be a boolean")
			}
		}
	case "mood":
		if err := assertOnlyKeys(args, map[string]bool{"mood": true, "hold_s": true}); err != nil {
			return err
		}
		m, ok := args["mood"].(string)
		if !ok || !moodNames[m] {
			return newErr(CodeBadSeal, "invalid mood")
		}
		if h, has := args["hold_s"]; has {
			if _, ok := asFiniteFloatInRange(h, 0, MaxMoodHoldS); !ok {
				return newErr(CodeBadSeal, "invalid mood.hold_s")
			}
		}
	case "act":
		if err := assertOnlyKeys(args, map[string]bool{"action": true}); err != nil {
			return err
		}
		a, ok := args["action"].(string)
		if !ok || !isValidIdent(a, 24, false, true) {
			return newErr(CodeBadSeal, "invalid act.action")
		}
	case "buzz":
		if err := assertOnlyKeys(args, map[string]bool{"pattern": true, "ms": true, "strength": true}); err != nil {
			return err
		}
		pat, hasPat := args["pattern"]
		ms, hasMS := args["ms"]
		if hasPat == hasMS {
			return newErr(CodeBadSeal, "buzz requires pattern or ms, not both")
		}
		if hasMS {
			if _, ok := asInt64InRange(ms, 1, MaxBuzzMS); !ok {
				return newErr(CodeBadSeal, "invalid buzz.ms")
			}
		} else if s, ok := pat.(string); ok {
			if !isValidIdent(s, 16, false, true) {
				return newErr(CodeBadSeal, "invalid buzz.pattern")
			}
		} else if segs, ok := asSlice(pat); ok && len(segs) >= 1 && len(segs) <= MaxBuzzSegs {
			for _, seg := range segs {
				if _, ok := asInt64InRange(seg, 0, MaxBuzzMS); !ok {
					return newErr(CodeBadSeal, "invalid buzz.pattern segment")
				}
			}
		} else {
			return newErr(CodeBadSeal, "invalid buzz.pattern")
		}
		if st, has := args["strength"]; has {
			if _, ok := asInt64InRange(st, 0, 100); !ok {
				return newErr(CodeBadSeal, "invalid buzz.strength")
			}
		}
	case "volume":
		if err := assertOnlyKeys(args, map[string]bool{"volume": true}); err != nil {
			return err
		}
		if _, ok := asInt64InRange(args["volume"], 0, 21); !ok {
			return newErr(CodeBadSeal, "volume must be an integer 0..21")
		}
	case "gestures":
		if err := assertOnlyKeys(args, map[string]bool{"bindings": true}); err != nil {
			return err
		}
		bVal, has := args["bindings"]
		if !has {
			return nil
		}
		bindings, ok := asStringMap(bVal)
		if !ok || len(bindings) == 0 {
			return newErr(CodeBadSeal, "gestures.bindings must be a non-empty object")
		}
		for inp, actVal := range bindings {
			act, ok := actVal.(string)
			if !gestureInputs[inp] || !ok || !gestureActions[act] {
				return newErr(CodeBadSeal, "invalid gesture binding")
			}
		}
	case "scene.play", "scene.queue":
		if err := assertOnlyKeys(args, map[string]bool{"pkg": true, "layout": true, "params": true, "ttl_s": true}); err != nil {
			return err
		}
		pkgName, ok1 := args["pkg"].(string)
		layoutName, ok2 := args["layout"].(string)
		if !ok1 || !ok2 || !isValidPkgID(pkgName) || !isValidPkgID(layoutName) {
			return newErr(CodeBadSeal, "scene pkg and layout must be valid package identifiers")
		}
		resolved := opt.Layout
		if resolved == nil && opt.ResolveLayout != nil {
			if l, ok := opt.ResolveLayout(pkgName, layoutName); ok {
				resolved = l
			}
		}
		if (pkgName == "atlas" && layoutName == "atlas") || LayoutHasAtlasItem(resolved) {
			return newErr(CodePrivateMode, "atlas layouts are not allowed in private mode")
		}
		if params, has := args["params"]; has {
			pm, ok := asStringMap(params)
			if !ok {
				return newErr(CodeBadSeal, "scene params must be an object")
			}
			b, err := CanonicalJSON(pm)
			if err != nil {
				return err
			}
			if len(b) > MaxSceneParamsBytes {
				return newErr(CodeTooLarge, "scene params exceed 8192 bytes")
			}
		}
		if ttl, has := args["ttl_s"]; has {
			if _, ok := asInt64InRange(ttl, 1, MaxSceneTTLS); !ok {
				return newErr(CodeBadSeal, "scene ttl_s must be an integer 1..600")
			}
		}
	case "creature.select", "pkg.remove":
		if err := assertOnlyKeys(args, map[string]bool{"id": true}); err != nil {
			return err
		}
		if id, ok := args["id"].(string); !ok || !isValidPkgID(id) {
			return newErr(CodeBadSeal, "invalid id")
		}
	case "rhythm.play":
		if err := assertOnlyKeys(args, map[string]bool{"rhythms": true, "regions": true, "pick": true, "bpm": true, "mute": true, "buzz": true, "paused": true, "sync": true}); err != nil {
			return err
		}
		rhythms, ok := asSlice(args["rhythms"])
		if !ok || len(rhythms) < 1 || len(rhythms) > MaxRhythms {
			return newErr(CodeBadSeal, "invalid rhythm.play rhythms")
		}
		for _, r := range rhythms {
			if _, ok := asStringMap(r); !ok {
				return newErr(CodeBadSeal, "rhythm pattern must be an object")
			}
		}
		b, err := CanonicalJSON(args["rhythms"])
		if err != nil {
			return err
		}
		if len(b) > MaxRhythmBytes {
			return newErr(CodeTooLarge, "rhythms exceed limit")
		}
		if _, ok := asInt64InRange(args["pick"], 0, int64(len(rhythms)-1)); !ok {
			return newErr(CodeBadSeal, "invalid rhythm.pick")
		}
		if _, ok := asFiniteFloatInRange(args["bpm"], 40, 220); !ok {
			return newErr(CodeBadSeal, "invalid rhythm.bpm")
		}
		if regVal, has := args["regions"]; has {
			regs, ok := asSlice(regVal)
			if !ok || len(regs) < 1 || len(regs) > MaxRhythmRegions {
				return newErr(CodeBadSeal, "invalid rhythm.regions")
			}
			for _, g := range regs {
				if _, ok := asStringMap(g); !ok {
					return newErr(CodeBadSeal, "invalid rhythm.regions entry")
				}
			}
		}
		return validateRhythmCommon(args)
	case "rhythm.set":
		if err := assertOnlyKeys(args, map[string]bool{"bpm": true, "pick": true, "mute": true, "next": true, "buzz": true, "paused": true, "sync": true}); err != nil {
			return err
		}
		if len(args) == 0 {
			return newErr(CodeBadSeal, "rhythm.set requires at least one field")
		}
		if v, has := args["bpm"]; has {
			if _, ok := asFiniteFloatInRange(v, 40, 220); !ok {
				return newErr(CodeBadSeal, "invalid rhythm.bpm")
			}
		}
		if v, has := args["pick"]; has {
			if _, ok := asInt64InRange(v, 0, MaxRhythms-1); !ok {
				return newErr(CodeBadSeal, "invalid rhythm.pick")
			}
		}
		if v, has := args["next"]; has {
			if b, ok := v.(bool); !ok || !b {
				return newErr(CodeBadSeal, "rhythm.next must be true")
			}
		}
		return validateRhythmCommon(args)
	case "wave.play":
		if err := assertOnlyKeys(args, map[string]bool{"chords": true, "pick": true, "note": true, "midi": true, "hz": true, "tuning": true, "paused": true, "mute": true}); err != nil {
			return err
		}
		chords, ok := asSlice(args["chords"])
		if !ok || len(chords) < 1 || len(chords) > MaxWaveKinds {
			return newErr(CodeBadSeal, "invalid wave.play chords")
		}
		for _, c := range chords {
			if _, ok := asStringMap(c); !ok {
				return newErr(CodeBadSeal, "chord kind must be an object")
			}
		}
		b, err := CanonicalJSON(args["chords"])
		if err != nil {
			return err
		}
		if len(b) > MaxWaveBytes {
			return newErr(CodeTooLarge, "chords exceed limit")
		}
		if _, ok := asInt64InRange(args["pick"], 0, int64(len(chords)-1)); !ok {
			return newErr(CodeBadSeal, "invalid wave.pick")
		}
		return validateWaveCommon(args, len(chords), false)
	case "wave.set":
		if err := assertOnlyKeys(args, map[string]bool{"midi": true, "hz": true, "octave": true, "count": true, "note": true, "pick": true, "tuning": true, "mute": true, "paused": true}); err != nil {
			return err
		}
		if len(args) == 0 {
			return newErr(CodeBadSeal, "wave.set requires at least one field")
		}
		if err := validateWaveCommon(args, MaxWaveKinds, true); err != nil {
			return err
		}
		if v, has := args["octave"]; has {
			if _, ok := asInt64InRange(v, -3, 8); !ok {
				return newErr(CodeBadSeal, "invalid wave.octave")
			}
		}
		if v, has := args["count"]; has {
			if b, ok := v.(bool); !ok || !b {
				return newErr(CodeBadSeal, "wave.count must be true")
			}
		}
	case "pkg.install":
		if err := assertOnlyKeys(args, map[string]bool{"id": true, "url": true, "sha256": true, "size": true, "name": true}); err != nil {
			return err
		}
		if id, ok := args["id"].(string); !ok || !isValidPkgID(id) {
			return newErr(CodeBadSeal, "invalid pkg.install id")
		}
		if u, ok := args["url"].(string); !ok || !isPkgInstallURLOk(u) {
			return newErr(CodeBadSeal, "invalid pkg.install url")
		}
		if sha, ok := args["sha256"].(string); !ok || !isLowerHex(sha, 64) {
			return newErr(CodeBadSeal, "invalid pkg.install sha256")
		}
		if _, ok := asInt64InRange(args["size"], 1, MaxPkgBytes); !ok {
			return newErr(CodeBadSeal, "invalid pkg.install size")
		}
		if nm, ok := args["name"].(string); !ok || len(nm) < 1 || len(nm) > 32 || !isPrintableASCII(nm) {
			return newErr(CodeBadSeal, "invalid pkg.install name")
		}
	}
	return nil
}

func isValidResultError(data map[string]any) bool {
	okVal, hasOK := data["ok"].(bool)
	errStr, _ := data["error"].(string)
	return hasOK && !okVal && errStr != ""
}

func isValidAnswerPayload(data map[string]any, optionLabels []string) bool {
	maxOpts := MaxAskOptions
	if len(optionLabels) > 0 {
		maxOpts = len(optionLabels)
	}
	if idxVal, has := data["index"]; has && idxVal != nil {
		idx, ok := asInt64InRange(idxVal, 0, int64(maxOpts-1))
		if !ok {
			return false
		}
		if rVal, hasR := data["reason"]; hasR && rVal != nil {
			return false
		}
		if lVal, hasL := data["label"]; hasL {
			ls, ok := lVal.(string)
			if !ok {
				return false
			}
			if len(optionLabels) > 0 && ls != optionLabels[int(idx)] {
				return false
			}
		}
		return true
	}
	if lVal, hasL := data["label"]; hasL && lVal != nil {
		return false
	}
	reason, _ := data["reason"].(string)
	return reason == "timeout" || reason == "cancelled"
}

func isTerminalReplyWithOptions(op, kind, replyName string, data map[string]any, optionLabels []string) bool {
	switch op {
	case "ask":
		return (kind == "final" && replyName == "answer" && isValidAnswerPayload(data, optionLabels)) || (kind == "result" && replyName == "ask" && isValidResultError(data))
	case "pkg.install":
		if kind == "final" && replyName == "end" {
			st, _ := data["state"].(string)
			return st == "installed" || st == "declined" || st == "failed"
		}
		return kind == "result" && replyName == "pkg.install" && isValidResultError(data)
	default:
		okVal, hasOK := data["ok"].(bool)
		return kind == "result" && replyName == op && hasOK && (okVal || isValidResultError(data))
	}
}

func IsTerminalReply(op, kind, replyName string, data map[string]any) bool {
	return isTerminalReplyWithOptions(op, kind, replyName, data, nil)
}

func isNonTerminalReply(op, kind, replyName string) bool {
	return (op == "ask" || op == "pkg.install") && kind == "ack" && replyName == op
}

func IsSubscriptionEnd(kind, replyName string, data ...map[string]any) bool {
	if kind != "final" || replyName != "end" {
		return false
	}
	if len(data) == 0 {
		return true
	}
	st, _ := data[0]["state"].(string)
	return st == "done" || st == "replaced" || st == "cleared"
}

type sessionSet struct {
	sc   string
	rids map[string]struct{}
}

type ReplayWindow struct {
	mu      sync.Mutex
	current sessionSet
	prev    *sessionSet
}

func NewReplayWindow(initialSC string) (*ReplayWindow, error) {
	if _, err := decodeFixedB64(initialSC, 16, CodeBadSeal); err != nil {
		return nil, err
	}
	return &ReplayWindow{current: sessionSet{sc: initialSC, rids: make(map[string]struct{})}}, nil
}

func (w *ReplayWindow) Roll(newSC string) error {
	if _, err := decodeFixedB64(newSC, 16, CodeBadSeal); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if newSC == w.current.sc {
		return nil
	}
	if w.prev != nil && newSC == w.prev.sc {
		return newErr(CodeBadSeal, "cannot roll back to previous session")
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
	w.mu.Lock()
	defer w.mu.Unlock()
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

type SeqTracker struct {
	mu      sync.Mutex
	highest map[string]int64
}

func NewSeqTracker() *SeqTracker { return &SeqTracker{highest: make(map[string]int64)} }

func (s *SeqTracker) Accept(sc string, seq int64) error {
	if _, err := decodeFixedB64(sc, 16, CodeBadSeal); err != nil {
		return err
	}
	if seq < 1 || seq > MaxSafeJSONInt {
		return newErr(CodeBadSeal, "invalid event seq")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if seq <= s.highest[sc] {
		return newErr(CodeReplay, "replayed event seq")
	}
	s.highest[sc] = seq
	return nil
}

func (s *SeqTracker) Highest(sc string) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.highest[sc]
}

type Subscription struct {
	mu    sync.Mutex
	link  Link
	rid   string
	seq   *SeqTracker
	ended bool
}

type SubscriptionOutcome struct {
	Accepted, Duplicate, Ended bool
	Opened                     Opened
}

func NewSubscription(link Link, rid string, seq *SeqTracker) (*Subscription, error) {
	if _, err := decodeFixedB64(rid, 16, CodeBadSeal); err != nil {
		return nil, err
	}
	if seq == nil {
		seq = NewSeqTracker()
	}
	return &Subscription{link: link, rid: rid, seq: seq}, nil
}

func (s *Subscription) Ended() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ended
}

func (s *Subscription) AcceptEvent(eventName, blob string) (SubscriptionOutcome, error) {
	opened, err := Open(s.link, eventName, blob, s.rid)
	if err != nil {
		return SubscriptionOutcome{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return SubscriptionOutcome{Duplicate: true, Ended: true, Opened: opened}, nil
	}
	if opened.Kind == "event" {
		seqVal, ok := asInt64InRange(opened.Data["seq"], 1, MaxSafeJSONInt)
		if !ok {
			return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid event seq")
		}
		if err := s.seq.Accept(opened.SC, seqVal); err != nil {
			return SubscriptionOutcome{}, err
		}
		return SubscriptionOutcome{Accepted: true, Opened: opened}, nil
	}
	if opened.Kind == "final" && eventName == "end" {
		if !IsSubscriptionEnd(opened.Kind, eventName, opened.Data) {
			return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid subscription end state")
		}
		if rawSeq, has := opened.Data["seq"]; has {
			seqVal, ok := asInt64InRange(rawSeq, 1, MaxSafeJSONInt)
			if !ok {
				return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid event seq")
			}
			if err := s.seq.Accept(opened.SC, seqVal); err != nil {
				return SubscriptionOutcome{}, err
			}
		}
		s.ended = true
		return SubscriptionOutcome{Accepted: true, Ended: true, Opened: opened}, nil
	}
	return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid subscription message kind")
}

type PendingRequest struct {
	mu         sync.Mutex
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

	argsSnapshot map[string]any
	askOptions   []string
}

type ReplyOutcome struct {
	Accepted, Duplicate, Terminal bool
	Opened                        Opened
}

func snapshotArgsMap(args map[string]any) (map[string]any, error) {
	if args == nil {
		return map[string]any{}, nil
	}
	raw, err := CanonicalJSON(args)
	if err != nil {
		return nil, err
	}
	return parseJSONObject(raw, CodeBadSeal)
}

func NewPendingRequest(link Link, sc string, scVerifiedAt time.Time, name string, args map[string]any, opts ...PrivateCommandOpts) (*PendingRequest, error) {
	if err := ValidatePrivateCommand(name, args, opts...); err != nil {
		return nil, err
	}
	snapshot, err := snapshotArgsMap(args)
	if err != nil {
		return nil, err
	}
	publicCopy, err := snapshotArgsMap(snapshot)
	if err != nil {
		return nil, err
	}
	var askOpts []string
	if name == "ask" {
		askOpts, err = extractAskLabels(snapshot)
		if err != nil {
			return nil, err
		}
	}
	blob, rid, err := Seal(link, sc, name, snapshot)
	if err != nil {
		return nil, err
	}
	return &PendingRequest{
		Link: link, Name: name, Args: publicCopy, Mutation: IsMutation(name),
		SC: sc, SCVerified: scVerifiedAt, RID: rid, Blob: blob,
		argsSnapshot: snapshot, askOptions: askOpts,
	}, nil
}

func (p *PendingRequest) BlobForSend(now time.Time) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.Done {
		return "", newErr(CodeBadSeal, "request already completed")
	}
	if !SCIsFresh(p.SCVerified, now) {
		if p.Sent && p.Mutation {
			return "", newErr(CodeOutcomeUnknown, "mutation sc expired; refusing to reseal")
		}
		return "", newErr(CodeStaleSession, "sc is not fresh")
	}
	p.Sent = true
	return p.Blob, nil
}

func (p *PendingRequest) ResealRead(newSC string, newSCVerifiedAt time.Time) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.Done {
		return newErr(CodeBadSeal, "cannot reseal a completed request")
	}
	if p.Mutation && p.Sent {
		return newErr(CodeOutcomeUnknown, "never reseal a mutation after it may have left")
	}
	blob, rid, err := Seal(p.Link, newSC, p.Name, p.argsSnapshot)
	if err != nil {
		return err
	}
	p.SC, p.SCVerified, p.Blob, p.RID, p.Sent = newSC, newSCVerifiedAt, blob, rid, false
	return nil
}

func (p *PendingRequest) AcceptReply(replyName, replyBlob string) (ReplyOutcome, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	opened, err := Open(p.Link, replyName, replyBlob, p.RID)
	if err != nil {
		return ReplyOutcome{}, err
	}
	if p.Done {
		return ReplyOutcome{Duplicate: true, Opened: opened}, nil
	}
	terminal := isTerminalReplyWithOptions(p.Name, opened.Kind, replyName, opened.Data, p.askOptions)
	if !terminal && !isNonTerminalReply(p.Name, opened.Kind, replyName) {
		return ReplyOutcome{}, newErr(CodeBadSeal, "invalid "+opened.Kind+" reply for "+p.Name)
	}
	if terminal {
		p.Done = true
	}
	return ReplyOutcome{Accepted: true, Terminal: terminal, Opened: opened}, nil
}
