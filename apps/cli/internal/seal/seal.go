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
	"maps"
	"math"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molty/sealschema"
)

const (
	BlobVersion        byte  = 0x01
	NotesVersion       byte  = 0x01
	NotesKey                 = "sealed"
	DirA2D             byte  = 0x01
	DirD2A             byte  = 0x02
	KindRequest        byte  = 0x01
	KindAck            byte  = 0x02
	KindResult         byte  = 0x03
	KindEvent          byte  = 0x04
	KindFinal          byte  = 0x05
	PadBlock                 = 64
	BlobHeaderBytes          = 42
	GCMTagBytes              = 16
	BlobOverhead             = BlobHeaderBytes + GCMTagBytes // 58
	MaxSealedPlaintext       = 33792                         // 528 * 64
	MaxSealedBlob            = MaxSealedPlaintext + BlobOverhead
	NotesHeaderBytes         = 17
	NotesOverhead            = NotesHeaderBytes + GCMTagBytes // 33
	MaxNotesPlaintext        = 6080                           // 95 * 64
	MaxNotesRecord           = MaxNotesPlaintext + NotesOverhead
	MaxSafeJSONInt     int64 = 9007199254740991 // 2^53 - 1
	MaxJSONDepth             = 64
	SCQueryTimeout           = 10 * time.Second
	SCFreshWindow            = 4 * time.Minute
	ReplaySetMax             = 128
	invitePrefix             = "mi1."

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
	unixEpoch   = time.Unix(0, 0)

	kindToName = map[byte]string{KindRequest: "request", KindAck: "ack", KindResult: "result", KindEvent: "event", KindFinal: "final"}
	nameToKind = map[string]byte{"request": KindRequest, "ack": KindAck, "result": KindResult, "event": KindEvent, "final": KindFinal}

	cmdSchema      = loadCommandSchema()
	MaxPairM1Bytes = cmdSchema.maxPairM1Bytes
	MaxPairM1B64   = b64URLEncodedLen(cmdSchema.maxPairM1Bytes)
	MaxJSONValues  = cmdSchema.maxJSONValues
	MaxSCMsgBytes  = cmdSchema.maxSCMsgBytes

	observerMu          sync.RWMutex
	trafficSealObserver func(dir, kind byte, name string)
)

type Error struct {
	Code, Msg string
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
	Relay    string `json:"relay"`
	DeviceID string `json:"device_id"`
	Kid      string `json:"kid"`
	Root     string `json:"root"`
	Name     string `json:"name"`
	PairedAt string `json:"paired_at"`
}

func b64URLEncodedLen(n int) int {
	if rem := n % 3; rem != 0 {
		return (n/3)*4 + rem + 1
	}
	return (n / 3) * 4
}

func B64URLEncode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func B64URLDecode(s, code string) ([]byte, error) {
	if s == "" {
		return nil, newErr(code, "empty base64url")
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
	_, err := io.ReadFull(rand.Reader, b)
	return b, err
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

func checkByteRange(s string, minLen, maxLen int, lo, hi byte, code, msg string) error {
	if len(s) < minLen || len(s) > maxLen {
		return newErr(code, msg)
	}
	for i := 0; i < len(s); i++ {
		if s[i] < lo || s[i] > hi {
			return newErr(code, msg)
		}
	}
	return nil
}

func validateASCII(s, field, code string) ([]byte, error) {
	if err := checkByteRange(s, 1, 255, 0x01, 0x7f, code, "invalid "+field); err != nil {
		return nil, err
	}
	return []byte(s), nil
}

func validateAgentName(name string) error {
	return checkByteRange(name, 1, 32, 0x20, 0x7e, CodeBadInvite, "agent name must be 1..32 printable ASCII characters")
}

func unmarshalWith[T any](dst *T, data []byte, fn func([]byte) (T, error)) error {
	var zero T
	*dst = zero
	v, err := fn(data)
	if err == nil {
		*dst = v
	}
	return err
}

func zeroizeAll(bufs ...[]byte) {
	for _, b := range bufs {
		Zeroize(b)
	}
}

func requireExactStringKeys(obj map[string]any, code string, keys ...string) error {
	if len(obj) != len(keys) {
		return newErr(code, "unexpected JSON keys")
	}
	for _, k := range keys {
		if _, ok := obj[k].(string); !ok {
			return newErr(code, "missing or invalid "+k)
		}
	}
	return nil
}

func DecodeLink(raw []byte) (Link, error) {
	obj, err := parseJSONObject(raw, CodeBadSeal)
	if err != nil {
		return Link{}, err
	}
	l := Link{V: 1}
	strFields := map[string]*string{
		"relay": &l.Relay, "device_id": &l.DeviceID, "kid": &l.Kid,
		"root": &l.Root, "name": &l.Name, "paired_at": &l.PairedAt,
	}
	for k, v := range obj {
		if k == "v" {
			if _, ok := asInt64InRange(v, 1, 1); !ok {
				return Link{}, newErr(CodeBadSeal, "invalid link version")
			}
		} else if dst := strFields[k]; dst != nil {
			s, ok := v.(string)
			if !ok {
				return Link{}, newErr(CodeBadSeal, "invalid link field "+k)
			}
			*dst = s
		} else {
			return Link{}, newErr(CodeBadSeal, "unexpected link key "+k)
		}
	}
	if _, _, _, err := parseLink(l, CodeBadSeal); err != nil {
		return Link{}, err
	}
	return l, nil
}

// EncodeLink is the only way to save a link: encoding/json would HTML-escape it, so Link refuses json.Marshal.
func EncodeLink(l Link) ([]byte, error) {
	if l.V == 0 {
		l.V = 1
	} else if l.V != 1 {
		return nil, newErr(CodeBadSeal, "invalid link version")
	}
	if _, _, _, err := parseLink(l, CodeBadSeal); err != nil {
		return nil, err
	}
	return CanonicalJSON(map[string]any{
		"v": l.V, "relay": l.Relay, "device_id": l.DeviceID,
		"kid": l.Kid, "root": l.Root, "name": l.Name, "paired_at": l.PairedAt,
	})
}

func (l Link) MarshalJSON() ([]byte, error) {
	return nil, newErr(CodeBadSeal, "save links with EncodeLink")
}
func (l *Link) UnmarshalJSON(data []byte) error { return unmarshalWith(l, data, DecodeLink) }

func parseLink(link Link, code string) (devBytes, kidBytes, rootBytes []byte, err error) {
	if devBytes, err = validateASCII(link.DeviceID, "device_id", code); err != nil {
		return nil, nil, nil, err
	}
	kidBytes, err = hex.DecodeString(link.Kid)
	if err != nil || len(kidBytes) != 8 || hex.EncodeToString(kidBytes) != link.Kid {
		return nil, nil, nil, newErr(code, "kid must be 16 lowercase hex chars")
	}
	rootBytes, err = decodeFixedB64(link.Root, 32, code)
	return devBytes, kidBytes, rootBytes, err
}

// ---- Canonical JSON (UTF-8 key order, valid Unicode scalar strings, safe IEEE-754 numbers) ----

const hexDigits = "0123456789abcdef"

var (
	jsonEncEsc = map[byte]byte{'"': '"', '\\': '\\', '\b': 'b', '\f': 'f', '\n': 'n', '\r': 'r', '\t': 't'}
	jsonDecEsc = map[byte]byte{'"': '"', '\\': '\\', '/': '/', 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t'}
)

func appendCanonicalString(dst []byte, s string) ([]byte, error) {
	if !utf8.ValidString(s) {
		return nil, newErr(CodeBadSeal, "invalid UTF-8 in JSON string")
	}
	dst = append(dst, '"')
	for i := 0; i < len(s); i++ {
		if c := s[i]; jsonEncEsc[c] != 0 {
			dst = append(dst, '\\', jsonEncEsc[c])
		} else if c < 0x20 {
			dst = append(dst, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0x0f])
		} else {
			dst = append(dst, c)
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

func scanDigits(raw []byte, i int) int {
	for i < len(raw) && raw[i] >= '0' && raw[i] <= '9' {
		i++
	}
	return i
}

func scanJSONNumber(raw []byte, i int) (int, bool) {
	n := len(raw)
	if i < n && raw[i] == '-' {
		i++
	}
	if i >= n || raw[i] < '0' || raw[i] > '9' {
		return i, false
	}
	if raw[i] == '0' {
		i++
	} else {
		i = scanDigits(raw, i+1)
	}
	if i < n && raw[i] == '.' {
		next := scanDigits(raw, i+1)
		if next == i+1 {
			return next, false
		}
		i = next
	}
	if i < n && (raw[i] == 'e' || raw[i] == 'E') {
		i++
		if i < n && (raw[i] == '+' || raw[i] == '-') {
			i++
		}
		next := scanDigits(raw, i)
		if next == i {
			return next, false
		}
		i = next
	}
	return i, true
}

func parseJSONNumber(numStr, code string) (float64, error) {
	if end, ok := scanJSONNumber([]byte(numStr), 0); !ok || end != len(numStr) {
		return 0, newErr(code, "invalid JSON number")
	}
	if !strings.ContainsAny(numStr, ".eE") {
		n, err := strconv.ParseInt(numStr, 10, 64)
		if err != nil || n < -MaxSafeJSONInt || n > MaxSafeJSONInt {
			return 0, newErr(code, "JSON integer out of safe range")
		}
		return float64(n), nil
	}
	f, err := strconv.ParseFloat(numStr, 64)
	if (err != nil && !(errors.Is(err, strconv.ErrRange) && f == 0)) || math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > float64(MaxSafeJSONInt) {
		return 0, newErr(code, "JSON number out of safe range")
	}
	if f == 0 {
		return 0, nil
	}
	return f, nil
}

type visitKey struct {
	typ    reflect.Type
	ptr    uintptr
	length int
}

func consumeJSONValue(values *int) error {
	*values++
	if *values > MaxJSONValues {
		return newErr(CodeTooLarge, "JSON value limit exceeded")
	}
	return nil
}

func appendCanonicalJSONBytes(dst, raw []byte, depth int, seen map[visitKey]struct{}, values *int) ([]byte, error) {
	rem := MaxJSONValues - *values
	if rem <= 0 {
		return nil, newErr(CodeTooLarge, "JSON value limit exceeded")
	}
	decoded, err := decodeStrictJSONValueDepth(raw, depth, rem, CodeBadSeal)
	if err != nil {
		return nil, err
	}
	return appendCanonicalValue(dst, decoded, depth, seen, values)
}

func enterCycle(seen map[visitKey]struct{}, key visitKey) (func(), error) {
	if _, dup := seen[key]; dup {
		return nil, newErr(CodeBadSeal, "cyclic JSON value")
	}
	seen[key] = struct{}{}
	return func() { delete(seen, key) }, nil
}

func appendCanonicalValue(dst []byte, v any, depth int, seen map[visitKey]struct{}, values *int) ([]byte, error) {
	if v == nil {
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return append(dst, "null"...), nil
	}
	rv := reflect.ValueOf(v)
	if rv.Kind() == reflect.Pointer && rv.IsNil() {
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return append(dst, "null"...), nil
	}
	switch x := v.(type) {
	case json.Number:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		f, err := parseJSONNumber(string(x), CodeBadSeal)
		if err != nil {
			return nil, err
		}
		return appendCanonicalFloat(dst, f)
	case Link:
		raw, err := EncodeLink(x)
		if err != nil {
			return nil, err
		}
		return appendCanonicalJSONBytes(dst, raw, depth, seen, values)
	case json.Marshaler:
		raw, err := x.MarshalJSON()
		if err != nil {
			return nil, newErr(CodeBadSeal, err.Error())
		}
		return appendCanonicalJSONBytes(dst, raw, depth, seen, values)
	}
	switch rv.Kind() {
	case reflect.Bool:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return strconv.AppendBool(dst, rv.Bool()), nil
	case reflect.String:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return appendCanonicalString(dst, rv.String())
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		n := rv.Int()
		if n < -MaxSafeJSONInt || n > MaxSafeJSONInt {
			return nil, newErr(CodeBadSeal, "JSON integer out of safe range")
		}
		return strconv.AppendInt(dst, n, 10), nil
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		n := rv.Uint()
		if n > uint64(MaxSafeJSONInt) {
			return nil, newErr(CodeBadSeal, "JSON integer out of safe range")
		}
		return strconv.AppendUint(dst, n, 10), nil
	case reflect.Float32, reflect.Float64:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return appendCanonicalFloat(dst, rv.Float())
	case reflect.Pointer:
		leave, err := enterCycle(seen, visitKey{typ: rv.Type(), ptr: rv.Pointer()})
		if err != nil {
			return nil, err
		}
		defer leave()
		return appendCanonicalValue(dst, rv.Elem().Interface(), depth, seen, values)
	case reflect.Slice, reflect.Array:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		if rv.Kind() == reflect.Slice && rv.IsNil() {
			return append(dst, "null"...), nil
		}
		if depth+1 > MaxJSONDepth {
			return nil, newErr(CodeBadSeal, "JSON nesting too deep")
		}
		if rv.Kind() == reflect.Slice && rv.Len() > 0 {
			leave, err := enterCycle(seen, visitKey{typ: rv.Type(), ptr: rv.Pointer(), length: rv.Len()})
			if err != nil {
				return nil, err
			}
			defer leave()
		}
		dst = append(dst, '[')
		for i := 0; i < rv.Len(); i++ {
			if i > 0 {
				dst = append(dst, ',')
			}
			var err error
			if dst, err = appendCanonicalValue(dst, rv.Index(i).Interface(), depth+1, seen, values); err != nil {
				return nil, err
			}
		}
		return append(dst, ']'), nil
	case reflect.Map:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		if rv.IsNil() {
			return append(dst, "null"...), nil
		}
		if rv.Type().Key().Kind() != reflect.String {
			return nil, newErr(CodeBadSeal, "JSON object keys must be strings")
		}
		if depth+1 > MaxJSONDepth {
			return nil, newErr(CodeBadSeal, "JSON nesting too deep")
		}
		leave, err := enterCycle(seen, visitKey{typ: rv.Type(), ptr: rv.Pointer()})
		if err != nil {
			return nil, err
		}
		defer leave()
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
			if dst, err = appendCanonicalString(dst, k); err != nil {
				return nil, err
			}
			val := rv.MapIndex(reflect.ValueOf(k).Convert(rv.Type().Key())).Interface()
			if dst, err = appendCanonicalValue(append(dst, ':'), val, depth+1, seen, values); err != nil {
				return nil, err
			}
		}
		return append(dst, '}'), nil
	case reflect.Struct:
		raw, err := json.Marshal(v)
		if err != nil {
			return nil, newErr(CodeBadSeal, err.Error())
		}
		return appendCanonicalJSONBytes(dst, raw, depth, seen, values)
	default:
		if err := consumeJSONValue(values); err != nil {
			return nil, err
		}
		return nil, newErr(CodeBadSeal, "unsupported JSON value")
	}
}

func CanonicalJSON(v any) ([]byte, error) {
	values := 0
	return appendCanonicalValue(make([]byte, 0, 64), v, 0, make(map[visitKey]struct{}), &values)
}

// Strict RFC 8259 JSON parser: rejects UTF-8 BOM, invalid UTF-8, lone surrogate escapes,
// duplicate keys, depth > MaxJSONDepth, values > MaxJSONValues, unsafe numbers and trailing data.
// Error-precedence rule (shared by Node, Go and C):
//  1. Leading UTF-8 BOM and full-input UTF-8 validity are checked first (code, e.g. bad_seal).
//  2. Tokens are scanned in input order; on entering each value, the value cap (maxValues -> too_large)
//     is checked before nesting depth and token/number/string syntax (code).
//  3. Duplicate object keys are reported when that object closes ('}'), after its members' values
//     have been parsed (code).
//  4. Trailing data and root-type checks run after the root value closes (code).
type strictJSONParser struct {
	raw       []byte
	pos       int
	values    int
	maxValues int
	code      string
}

func (p *strictJSONParser) skipWs() {
	for p.pos < len(p.raw) && (p.raw[p.pos] == ' ' || p.raw[p.pos] == '\t' || p.raw[p.pos] == '\n' || p.raw[p.pos] == '\r') {
		p.pos++
	}
}

func (p *strictJSONParser) readHex4() (rune, error) {
	if p.pos+4 > len(p.raw) {
		return 0, newErr(p.code, "truncated unicode escape")
	}
	var buf [2]byte
	if _, err := hex.Decode(buf[:], p.raw[p.pos:p.pos+4]); err != nil {
		return 0, newErr(p.code, "invalid unicode escape")
	}
	p.pos += 4
	return rune(buf[0])<<8 | rune(buf[1]), nil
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
		if c != '\\' {
			p.pos++
			continue
		}
		b.Write(p.raw[start:p.pos])
		p.pos++
		if p.pos >= len(p.raw) {
			return "", newErr(p.code, "truncated JSON escape")
		}
		esc := p.raw[p.pos]
		p.pos++
		if rep, ok := jsonDecEsc[esc]; ok {
			b.WriteByte(rep)
		} else if esc == 'u' {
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
		} else {
			return "", newErr(p.code, "invalid JSON escape")
		}
		start = p.pos
	}
	return "", newErr(p.code, "unterminated JSON string")
}

func (p *strictJSONParser) parseNumber() (float64, error) {
	end, ok := scanJSONNumber(p.raw, p.pos)
	if !ok {
		return 0, newErr(p.code, "invalid JSON number")
	}
	start := p.pos
	p.pos = end
	return parseJSONNumber(string(p.raw[start:end]), p.code)
}

func (p *strictJSONParser) nextDelim(closeByte byte) (bool, error) {
	p.skipWs()
	if p.pos >= len(p.raw) {
		return false, newErr(p.code, "unterminated JSON container")
	}
	sep := p.raw[p.pos]
	p.pos++
	if sep == closeByte {
		return true, nil
	}
	if sep != ',' {
		return false, newErr(p.code, "expected ',' or closing delimiter")
	}
	return false, nil
}

func (p *strictJSONParser) parseValue(depth int) (any, error) {
	p.skipWs()
	if p.pos >= len(p.raw) {
		return nil, newErr(p.code, "unexpected end of JSON")
	}
	if p.maxValues > 0 {
		p.values++
		if p.values > p.maxValues {
			return nil, newErr(CodeTooLarge, "JSON value limit exceeded")
		}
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
		hasDup := false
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
				hasDup = true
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
			if !hasDup {
				obj[k] = v
			}
			done, err := p.nextDelim('}')
			if err != nil {
				return nil, err
			}
			if done {
				if hasDup {
					return nil, newErr(p.code, "duplicate JSON key")
				}
				return obj, nil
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
			if done, err := p.nextDelim(']'); err != nil || done {
				return arr, err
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

func decodeStrictJSONValueDepth(raw []byte, startDepth, maxValues int, code string) (any, error) {
	if bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}) || !utf8.Valid(raw) {
		return nil, newErr(code, "invalid UTF-8 or BOM in JSON")
	}
	p := strictJSONParser{raw: raw, maxValues: maxValues, code: code}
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
	return decodeStrictJSONValueDepth(raw, 0, MaxJSONValues, code)
}
func DecodeStrictJSON(raw []byte) (any, error) { return decodeStrictJSONValue(raw, CodeBadSeal) }
func DecodeStrictJSONObject(raw []byte) (map[string]any, error) {
	return parseJSONObject(raw, CodeBadSeal)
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

func decodeExactSingle(raw []byte, code, key string) (string, error) {
	obj, err := parseJSONObject(raw, code)
	if err != nil {
		return "", err
	}
	if err := requireExactStringKeys(obj, code, key); err != nil {
		return "", err
	}
	return obj[key].(string), nil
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
	defer zeroizeAll(res.K1, res.K2)

	scStr, err := decodeExactSingle(res.Payload, CodeBadInvite, "sc")
	if err != nil {
		return nil, "", "", err
	}
	scBytes, err := decodeFixedB64(scStr, 16, CodeBadInvite)
	if err != nil {
		return nil, "", "", err
	}
	derived, err := DeriveRootAndSubkeys(res.H, res.K1, res.K2)
	if err != nil {
		return nil, "", "", err
	}
	zeroizeAll(derived.KSc, derived.KNotes)
	defer Zeroize(derived.KConf)

	crid, err := pickRand(cridOpt, 16, CodeBadInvite)
	if err != nil {
		zeroizeAll(derived.Root, derived.KRcpt)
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
	zeroizeAll(state.kRcpt, state.h, state.crid, state.root)
	state.stage = "finished"
	return link, nil
}

type ResponderState struct {
	stage, deviceID, name, kidHex    string
	h, kid, root, kConf, kRcpt, crid []byte
}

func responderAcceptWithKey(invite, deviceID, m1B64 string, sc, ephemeralPriv []byte) (*ResponderState, string, string, error) {
	if len(m1B64) == 0 || len(m1B64) > MaxPairM1B64 {
		return nil, "", "", newErr(CodeBadInvite, "invalid m1 length")
	}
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
	agentName, err := decodeExactSingle(p1, CodeBadInvite, "name")
	if err != nil {
		return nil, "", "", err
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
	defer zeroizeAll(res.K1, res.K2)

	derived, err := DeriveRootAndSubkeys(res.H, res.K1, res.K2)
	if err != nil {
		return nil, "", "", err
	}
	zeroizeAll(derived.KSc, derived.KNotes)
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
	zeroizeAll(state.kRcpt, state.h, state.crid)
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

func (q SCQueryMsg) MarshalJSON() ([]byte, error) {
	return CanonicalJSON(map[string]any{"kid": q.Kid, "q": q.Q})
}
func (r SCReplyMsg) MarshalJSON() ([]byte, error) {
	return CanonicalJSON(map[string]any{"sc": r.SC, "t": r.T})
}

func decodeExactPair(raw []byte, k1, k2 string) (string, string, error) {
	if len(raw) > MaxSCMsgBytes {
		return "", "", newErr(CodeTooLarge, "sc message exceeds size limit")
	}
	obj, err := parseJSONObject(raw, CodeBadSeal)
	if err != nil {
		return "", "", err
	}
	if err := requireExactStringKeys(obj, CodeBadSeal, k1, k2); err != nil {
		return "", "", err
	}
	return obj[k1].(string), obj[k2].(string), nil
}

func DecodeSCQuery(raw []byte) (SCQueryMsg, error) {
	kid, q, err := decodeExactPair(raw, "kid", "q")
	return SCQueryMsg{Kid: kid, Q: q}, err
}
func (q *SCQueryMsg) UnmarshalJSON(data []byte) error { return unmarshalWith(q, data, DecodeSCQuery) }

func DecodeSCReply(raw []byte) (SCReplyMsg, error) {
	sc, t, err := decodeExactPair(raw, "sc", "t")
	return SCReplyMsg{SC: sc, T: t}, err
}
func (r *SCReplyMsg) UnmarshalJSON(data []byte) error { return unmarshalWith(r, data, DecodeSCReply) }

func decodeSCReplyAny(reply any) (SCReplyMsg, error) {
	switch v := reply.(type) {
	case SCReplyMsg:
		return v, nil
	case *SCReplyMsg:
		if v == nil {
			return SCReplyMsg{}, newErr(CodeBadSeal, "nil sc.get reply")
		}
		return *v, nil
	case []byte:
		return DecodeSCReply(v)
	case json.RawMessage:
		return DecodeSCReply(v)
	case map[string]any:
		raw, err := CanonicalJSON(v)
		if err != nil {
			return SCReplyMsg{}, err
		}
		return DecodeSCReply(raw)
	default:
		return SCReplyMsg{}, newErr(CodeBadSeal, "invalid sc.get reply")
	}
}

func scMac(rootBytes, devBytes, kidBytes, qBytes, scBytes []byte) []byte {
	kSc := hkdfSHA256(nil, rootBytes, "molty/1 sc", 32)
	defer Zeroize(kSc)
	return hmacSHA256(kSc, []byte("molty/1 sc"), []byte{byte(len(devBytes))}, devBytes, kidBytes, qBytes, scBytes)[:16]
}

func isValidTimestamp(t time.Time) bool { return !t.IsZero() && t.After(unixEpoch) }

func scQueryWithQ(link Link, qOpt []byte, at time.Time) (SCQueryMsg, error) {
	if _, _, _, err := parseLink(link, CodeBadSeal); err != nil {
		return SCQueryMsg{}, err
	}
	if !isValidTimestamp(at) {
		return SCQueryMsg{}, newErr(CodeBadSeal, "invalid query timestamp")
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

func SCVerify(link Link, query SCQueryMsg, reply any, nowOpt ...time.Time) (string, error) {
	devBytes, kidBytes, rootBytes, err := parseLink(link, CodeBadSeal)
	if err != nil {
		return "", err
	}
	if !isValidTimestamp(query.At) || query.Kid != link.Kid {
		return "", newErr(CodeBadSeal, "invalid sc.get query")
	}
	qBytes, err := decodeFixedB64(query.Q, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	rep, err := decodeSCReplyAny(reply)
	if err != nil {
		return "", err
	}
	scBytes, err := decodeFixedB64(rep.SC, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	tBytes, err := decodeFixedB64(rep.T, 16, CodeBadSeal)
	if err != nil {
		return "", err
	}
	now := time.Now()
	if len(nowOpt) > 0 {
		now = nowOpt[0]
	}
	if age := now.Sub(query.At); !isValidTimestamp(now) || age < 0 || age > SCQueryTimeout {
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
	age := now.Sub(verifiedAt)
	return isValidTimestamp(verifiedAt) && isValidTimestamp(now) && age >= 0 && age < SCFreshWindow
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
	if bytes.IndexByte(padded[:end], 0x00) >= 0 {
		return nil, newErr(CodeBadSeal, "embedded NUL byte in plaintext")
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
	out = append(append(append(out, "molty/1"...), dirByte, byte(len(devBytes))), devBytes...)
	return append(append(append(append(out, byte(len(nameBytes))), nameBytes...), bindBytes...), header...)
}

func BuildNotesAD(devBytes, kidBytes []byte) []byte {
	out := make([]byte, 0, len("molty/1 notes")+1+len(devBytes)+8)
	out = append(out, "molty/1 notes"...)
	out = append(out, byte(len(devBytes)))
	return append(append(out, devBytes...), kidBytes...)
}

func canonicalPadded(v any, maxPadded int) ([]byte, error) {
	raw, err := CanonicalJSON(v)
	if err != nil {
		return nil, err
	}
	return padPlaintext(raw, maxPadded)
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
	padded, err := canonicalPadded(payload, MaxSealedPlaintext)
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
	Kind, SC string
	KindByte byte
	Data     map[string]any
}

type OpenedRequest struct {
	Kind, SC, RID string
	KindByte      byte
	Args          map[string]any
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
	if header[0] != BlobVersion || (expectedDir == DirA2D && kindByte != KindRequest) || (expectedDir != DirA2D && (kindByte < KindAck || kindByte > KindFinal)) {
		return Opened{}, newErr(CodeBadSeal, "unsupported blob version or kind")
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
		return "", "", newErr(CodeBadSeal, "args must be an object")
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

func Seal(link Link, scB64, name string, args map[string]any, opts ...PrivateCommandOpts) (string, string, error) {
	snapshot, _, err := preparePrivateCommand(name, args, opts...)
	if err != nil {
		return "", "", err
	}
	return sealWithRandom(link, scB64, name, snapshot, nil, nil)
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
	ridStr, ok1 := opened.Data["rid"].(string)
	args, ok2 := opened.Data["args"].(map[string]any)
	if len(opened.Data) != 2 || !ok1 || !ok2 || args == nil {
		return OpenedRequest{}, newErr(CodeBadSeal, "invalid request plaintext")
	}
	if _, err := decodeFixedB64(ridStr, 16, CodeBadSeal); err != nil {
		return OpenedRequest{}, err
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
	padded, err := canonicalPadded(doc, MaxNotesPlaintext)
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

// ---- Shared command schema and private client validation ----

type fieldRule struct {
	Type, MaxIndexOf, Pattern, Enum, Prefix, SameLenAs, KeyEnum, ValEnum string
	Required, MustBeTrue, NoNul, TooLarge, Trim                          bool
	Min, Max                                                             *float64
	MinLen, MaxLen, MinBytes, MaxBytes, MaxJSONBytes, MinKeys            *int
	Items                                                                *fieldRule
	Tuple, AnyOf                                                         []fieldRule
	MaxByCount                                                           []int
}

type cmdRule struct {
	Alias, Extends string
	AtlasCheck     bool
	MinKeys        int
	Required       []string
	OneOf          [][]string
	MaxOneOf       [][]string
	Fields         map[string]fieldRule
	fieldNames     []string
}

type compiledSchema struct {
	maxPairM1Bytes   int
	maxJSONValues    int
	maxSCMsgBytes    int
	readCommands     map[string]bool
	unsealedCommands map[string]bool
	enums            map[string]map[string]bool
	patterns         map[string]*regexp.Regexp
	commands         map[string]*cmdRule
	maxAskOpts       int
}

func stringSet(list []string) map[string]bool {
	m := make(map[string]bool, len(list))
	for _, s := range list {
		m[s] = true
	}
	return m
}

func loadCommandSchema() *compiledSchema {
	var raw struct {
		Limits struct {
			MaxPairM1Bytes int `json:"maxPairM1Bytes"`
			MaxJSONValues  int `json:"maxJsonValues"`
			MaxSCMsgBytes  int `json:"maxScMsgBytes"`
		} `json:"limits"`
		ReadCommands     []string                        `json:"readCommands"`
		UnsealedCommands []string                        `json:"unsealedCommands"`
		Enums            map[string][]string             `json:"enums"`
		Patterns         map[string]string               `json:"patterns"`
		Shared           map[string]map[string]fieldRule `json:"shared"`
		Commands         map[string]*cmdRule             `json:"commands"`
	}
	if err := json.Unmarshal(sealschema.CommandSchemaJSON, &raw); err != nil {
		panic("invalid embedded command schema: " + err.Error())
	}
	if raw.Limits.MaxPairM1Bytes < 48 || raw.Limits.MaxJSONValues < 1 || raw.Limits.MaxSCMsgBytes < 64 {
		panic("invalid embedded command schema limits")
	}
	s := &compiledSchema{
		maxPairM1Bytes:   raw.Limits.MaxPairM1Bytes,
		maxJSONValues:    raw.Limits.MaxJSONValues,
		maxSCMsgBytes:    raw.Limits.MaxSCMsgBytes,
		readCommands:     stringSet(raw.ReadCommands),
		unsealedCommands: stringSet(raw.UnsealedCommands),
		enums:            make(map[string]map[string]bool, len(raw.Enums)+1),
		patterns:         make(map[string]*regexp.Regexp, len(raw.Patterns)),
		commands:         make(map[string]*cmdRule, len(raw.Commands)),
	}
	for k, list := range raw.Enums {
		s.enums[k] = stringSet(list)
	}
	s.enums["cue"] = stringSet(append(append([]string(nil), raw.Enums["mood"]...), raw.Enums["action"]...))
	for k, pat := range raw.Patterns {
		s.patterns[k] = regexp.MustCompile(pat)
	}
	for name, rule := range raw.Commands {
		if rule.Alias != "" {
			rule = raw.Commands[rule.Alias]
		}
		if rule.fieldNames == nil {
			merged := make(map[string]fieldRule, len(rule.Fields)+8)
			maps.Copy(merged, raw.Shared[rule.Extends])
			maps.Copy(merged, rule.Fields)
			for _, k := range rule.Required {
				r := merged[k]
				r.Required = true
				merged[k] = r
			}
			rule.Fields = merged
			rule.fieldNames = slices.Sorted(maps.Keys(merged))
		}
		s.commands[name] = rule
	}
	s.maxAskOpts = len(s.commands["ask"].Fields["options"].MaxByCount)
	return s
}

func IsMutation(name string) bool               { return !cmdSchema.readCommands[name] }
func IsPrivateAllowed(name string) bool         { _, ok := cmdSchema.commands[name]; return ok }
func IsPrivateUnsealedAllowed(name string) bool { return cmdSchema.unsealedCommands[name] }

type PrivateCommandOpts struct {
	Layout        map[string]any
	ResolveLayout func(pkg, layout string) (map[string]any, bool)
}

func normalizeJSONObject(m map[string]any) (map[string]any, error) {
	if m == nil {
		return nil, newErr(CodeBadSeal, "JSON must be an object")
	}
	raw, err := CanonicalJSON(m)
	if err != nil {
		return nil, err
	}
	return parseJSONObject(raw, CodeBadSeal)
}

func layoutHasAtlasItemPlain(layout map[string]any) bool {
	items, _ := layout["items"].([]any)
	return slices.ContainsFunc(items, func(it any) bool { m, ok := it.(map[string]any); return ok && m["k"] == "atlas" })
}

func LayoutHasAtlasItem(layout map[string]any) bool {
	plain, err := normalizeJSONObject(layout)
	return err == nil && layoutHasAtlasItemPlain(plain)
}

func asInt64InRange(v any, minVal, maxVal int64) (int64, bool) {
	f, ok := v.(float64)
	if !ok || math.Trunc(f) != f || math.Abs(f) > float64(MaxSafeJSONInt) {
		return 0, false
	}
	i := int64(f)
	return i, i >= minVal && i <= maxVal
}

func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

func checkColor(v any) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	s = asciiLower(strings.TrimFunc(s, isJSTrimSpace))
	return cmdSchema.enums["color"][s] || cmdSchema.patterns["hexColor"].MatchString(s)
}

func checkPkgURL(url, prefix string, maxBytes int) bool {
	if len(url) == 0 || len(url) > maxBytes || strings.IndexByte(url, 0) >= 0 || !strings.HasPrefix(url, prefix) {
		return false
	}
	rest := url[len(prefix):]
	if strings.Contains(rest, "..") || !cmdSchema.patterns["pkgUrlPath"].MatchString(rest) {
		return false
	}
	segs := strings.Split(rest, "/")
	if len(segs) < 4 || !strings.HasSuffix(segs[len(segs)-1], ".json") {
		return false
	}
	return !slices.Contains(segs, "") && !slices.Contains(segs, ".")
}

func extractAskLabels(val any, maxByCount []int) ([]string, bool) {
	opts, ok := val.([]any)
	if !ok || len(opts) < 1 || len(opts) > len(maxByCount) {
		return nil, false
	}
	maxLen, seen, labels := maxByCount[len(opts)-1], make(map[string]bool, len(opts)), make([]string, 0, len(opts))
	for _, item := range opts {
		raw := item
		if m, isObj := item.(map[string]any); isObj && m != nil {
			for k := range m {
				if k != "label" && k != "color" {
					return nil, false
				}
			}
			if col, has := m["color"]; has && !checkColor(col) {
				return nil, false
			}
			raw = m["label"]
		}
		s, ok := raw.(string)
		if !ok {
			return nil, false
		}
		label := strings.TrimFunc(s, isJSTrimSpace)
		if len(label) < 1 || len(label) > maxLen || !cmdSchema.patterns["printableAscii"].MatchString(label) {
			return nil, false
		}
		lower := asciiLower(label)
		if seen[lower] {
			return nil, false
		}
		seen[lower] = true
		labels = append(labels, label)
	}
	return labels, true
}

func checkRuleOK(val any, rule fieldRule, allArgs map[string]any) bool {
	switch rule.Type {
	case "int", "num":
		f, ok := val.(float64)
		if !ok || (rule.Type == "int" && math.Trunc(f) != f) {
			return false
		}
		maxVal := rule.Max
		if rule.MaxIndexOf != "" {
			peer, ok := allArgs[rule.MaxIndexOf].([]any)
			if !ok {
				return false
			}
			hi := float64(len(peer) - 1)
			maxVal = &hi
		}
		return (rule.Min == nil || f >= *rule.Min) && (maxVal == nil || f <= *maxVal)
	case "bool":
		b, ok := val.(bool)
		return ok && (!rule.MustBeTrue || b)
	case "str":
		s, ok := val.(string)
		if !ok || (rule.NoNul && strings.IndexByte(s, 0) >= 0) {
			return false
		}
		if rule.Trim {
			s = strings.TrimFunc(s, isJSTrimSpace)
		}
		return (rule.MinBytes == nil || len(s) >= *rule.MinBytes) &&
			(rule.MaxBytes == nil || rule.TooLarge || len(s) <= *rule.MaxBytes) &&
			(rule.MinLen == nil || utf8.RuneCountInString(s) >= *rule.MinLen) &&
			(rule.MaxLen == nil || utf8.RuneCountInString(s) <= *rule.MaxLen) &&
			(rule.Enum == "" || cmdSchema.enums[rule.Enum][s]) &&
			(rule.Pattern == "" || cmdSchema.patterns[rule.Pattern].MatchString(s))
	case "color":
		return checkColor(val)
	case "pkg_url":
		s, ok := val.(string)
		return ok && rule.MaxBytes != nil && checkPkgURL(s, rule.Prefix, *rule.MaxBytes)
	case "obj":
		_, ok := val.(map[string]any)
		return ok
	case "map":
		m, ok := val.(map[string]any)
		if !ok || (rule.MinKeys != nil && len(m) < *rule.MinKeys) {
			return false
		}
		for k, v := range m {
			vs, ok := v.(string)
			if (rule.KeyEnum != "" && !cmdSchema.enums[rule.KeyEnum][k]) || !ok || (rule.ValEnum != "" && !cmdSchema.enums[rule.ValEnum][vs]) {
				return false
			}
		}
		return true
	case "arr":
		arr, ok := val.([]any)
		if !ok || (rule.MinLen != nil && len(arr) < *rule.MinLen) || (rule.MaxLen != nil && len(arr) > *rule.MaxLen) {
			return false
		}
		if rule.SameLenAs != "" {
			if peer, ok := allArgs[rule.SameLenAs].([]any); !ok || len(arr) != len(peer) {
				return false
			}
		}
		return rule.Items == nil || !slices.ContainsFunc(arr, func(it any) bool { return !checkRuleOK(it, *rule.Items, allArgs) })
	case "tuple":
		arr, ok := val.([]any)
		if !ok || len(arr) != len(rule.Tuple) {
			return false
		}
		for i, sub := range rule.Tuple {
			if !checkRuleOK(arr[i], sub, allArgs) {
				return false
			}
		}
		return true
	case "anyOf":
		return slices.ContainsFunc(rule.AnyOf, func(br fieldRule) bool { return checkRuleOK(val, br, allArgs) })
	default:
		return false
	}
}

func countPresent(m map[string]any, keys []string) int {
	n := 0
	for _, k := range keys {
		if _, has := m[k]; has {
			n++
		}
	}
	return n
}

func preparePrivateCommand(name string, args map[string]any, opts ...PrivateCommandOpts) (map[string]any, []string, error) {
	spec, ok := cmdSchema.commands[name]
	if !ok {
		return nil, nil, newErr(CodePrivateMode, "command not allowed in private mode")
	}
	snapshot, err := normalizeJSONObject(args)
	if err != nil {
		return nil, nil, err
	}
	for k := range snapshot {
		if _, allowed := spec.Fields[k]; !allowed {
			return nil, nil, newErr(CodeBadSeal, "unknown argument "+k)
		}
	}
	if spec.MinKeys > 0 && len(snapshot) < spec.MinKeys {
		return nil, nil, newErr(CodeBadSeal, name+" requires at least one field")
	}
	for _, grp := range spec.OneOf {
		if countPresent(snapshot, grp) != 1 {
			return nil, nil, newErr(CodeBadSeal, "invalid "+name+" arguments")
		}
	}
	for _, grp := range spec.MaxOneOf {
		if countPresent(snapshot, grp) > 1 {
			return nil, nil, newErr(CodeBadSeal, "invalid "+name+" arguments")
		}
	}
	var askLabels []string
	for _, k := range spec.fieldNames {
		rule := spec.Fields[k]
		val, has := snapshot[k]
		if !has {
			if rule.Required {
				return nil, nil, newErr(CodeBadSeal, name+"."+k+" is required")
			}
			continue
		}
		if rule.Type == "ask_options" {
			if askLabels, ok = extractAskLabels(val, rule.MaxByCount); !ok {
				return nil, nil, newErr(CodeBadSeal, "invalid "+name+"."+k)
			}
		} else if !checkRuleOK(val, rule, snapshot) {
			return nil, nil, newErr(CodeBadSeal, "invalid "+name+"."+k)
		}
	}
	if spec.AtlasCheck {
		var opt PrivateCommandOpts
		if len(opts) > 0 {
			opt = opts[0]
		}
		pkgName, _ := snapshot["pkg"].(string)
		layoutName, _ := snapshot["layout"].(string)
		resolved := opt.Layout
		if resolved == nil && opt.ResolveLayout != nil {
			resolved, _ = opt.ResolveLayout(pkgName, layoutName)
		}
		if pkgName == "atlas" && layoutName == "atlas" {
			return nil, nil, newErr(CodePrivateMode, "atlas layouts are not allowed in private mode")
		}
		if resolved != nil {
			plainLayout, err := normalizeJSONObject(resolved)
			if err != nil {
				return nil, nil, err
			}
			if layoutHasAtlasItemPlain(plainLayout) {
				return nil, nil, newErr(CodePrivateMode, "atlas layouts are not allowed in private mode")
			}
		}
	}
	for _, k := range spec.fieldNames {
		val, has := snapshot[k]
		if !has {
			continue
		}
		rule := spec.Fields[k]
		if rule.TooLarge && rule.MaxBytes != nil {
			if s, ok := val.(string); ok && len(s) > *rule.MaxBytes {
				return nil, nil, newErr(CodeTooLarge, name+"."+k+" exceeds byte limit")
			}
		}
		if rule.MaxJSONBytes != nil {
			b, err := CanonicalJSON(val)
			if err != nil {
				return nil, nil, err
			}
			if len(b) > *rule.MaxJSONBytes {
				return nil, nil, newErr(CodeTooLarge, name+"."+k+" exceeds byte limit")
			}
		}
	}
	return snapshot, askLabels, nil
}

func ValidatePrivateCommand(name string, args map[string]any, opts ...PrivateCommandOpts) error {
	_, _, err := preparePrivateCommand(name, args, opts...)
	return err
}

func isValidResultError(data map[string]any) bool {
	okVal, hasOK := data["ok"].(bool)
	errStr, _ := data["error"].(string)
	return hasOK && !okVal && errStr != ""
}

func isValidAnswerPayload(data map[string]any, optionLabels []string) bool {
	maxOpts := cmdSchema.maxAskOpts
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
			if ls, ok := lVal.(string); !ok || (len(optionLabels) > 0 && ls != optionLabels[int(idx)]) {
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
		st, _ := data["state"].(string)
		return (kind == "final" && replyName == "end" && (st == "installed" || st == "declined" || st == "failed")) ||
			(kind == "result" && replyName == "pkg.install" && isValidResultError(data))
	default:
		okVal, hasOK := data["ok"].(bool)
		return kind == "result" && replyName == op && hasOK && (okVal || isValidResultError(data))
	}
}

func IsTerminalReply(op, kind, replyName string, data map[string]any) bool {
	plain, err := normalizeJSONObject(data)
	return err == nil && isTerminalReplyWithOptions(op, kind, replyName, plain, nil)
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
	plain, err := normalizeJSONObject(data[0])
	if err != nil {
		return false
	}
	st, _ := plain["state"].(string)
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
type SeqTracker struct {
	mu      sync.Mutex
	highest map[string]int64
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
	w.prev, w.current = &prev, sessionSet{sc: newSC, rids: make(map[string]struct{})}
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
	if _, dup := w.current.rids[rid]; dup || (w.prev != nil && func() bool { _, d := w.prev.rids[rid]; return d }()) {
		return newErr(CodeReplay, "duplicate request id")
	}
	if len(target.rids) >= ReplaySetMax {
		return newErr(CodeBusy, "replay set full")
	}
	target.rids[rid] = struct{}{}
	return nil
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

func (s *SeqTracker) Highest(sc string) (int64, error) {
	if _, err := decodeFixedB64(sc, 16, CodeBadSeal); err != nil {
		return 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.highest[sc], nil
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

func (s *Subscription) Ended() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.ended }

func (s *Subscription) acceptSeq(sc string, raw any) error {
	seqVal, ok := asInt64InRange(raw, 1, MaxSafeJSONInt)
	if !ok {
		return newErr(CodeBadSeal, "invalid event seq")
	}
	return s.seq.Accept(sc, seqVal)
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
		if err := s.acceptSeq(opened.SC, opened.Data["seq"]); err != nil {
			return SubscriptionOutcome{}, err
		}
		return SubscriptionOutcome{Accepted: true, Opened: opened}, nil
	}
	if opened.Kind == "final" && eventName == "end" {
		if !IsSubscriptionEnd(opened.Kind, eventName, opened.Data) {
			return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid subscription end state")
		}
		if rawSeq, has := opened.Data["seq"]; has {
			if err := s.acceptSeq(opened.SC, rawSeq); err != nil {
				return SubscriptionOutcome{}, err
			}
		}
		s.ended = true
		return SubscriptionOutcome{Accepted: true, Ended: true, Opened: opened}, nil
	}
	return SubscriptionOutcome{}, newErr(CodeBadSeal, "invalid subscription message kind")
}

type PendingRequest struct {
	mu                   sync.Mutex
	Link                 Link
	Name, SC, RID, Blob  string
	Args                 map[string]any
	Mutation, Sent, Done bool
	SCVerified           time.Time

	link                 Link
	name, sc, rid, blob  string
	mutation, sent, done bool
	scVerified           time.Time
	argsSnapshot         map[string]any
	askOptions           []string
}

type ReplyOutcome struct {
	Accepted, Duplicate, Terminal bool
	Opened                        Opened
}

func NewPendingRequest(link Link, sc string, scVerifiedAt time.Time, name string, args map[string]any, opts ...PrivateCommandOpts) (*PendingRequest, error) {
	snapshot, askOpts, err := preparePrivateCommand(name, args, opts...)
	if err != nil {
		return nil, err
	}
	publicCopy, err := normalizeJSONObject(snapshot)
	if err != nil {
		return nil, err
	}
	blob, rid, err := sealWithRandom(link, sc, name, snapshot, nil, nil)
	if err != nil {
		return nil, err
	}
	mut := IsMutation(name)
	return &PendingRequest{
		Link: link, Name: name, Args: publicCopy, Mutation: mut,
		SC: sc, SCVerified: scVerifiedAt, RID: rid, Blob: blob,
		link: link, name: name, mutation: mut, sc: sc, scVerified: scVerifiedAt,
		rid: rid, blob: blob, argsSnapshot: snapshot, askOptions: askOpts,
	}, nil
}

func (p *PendingRequest) BlobForSend(now time.Time) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.name == "" || p.done {
		return "", newErr(CodeBadSeal, "request already completed")
	}
	if !SCIsFresh(p.scVerified, now) {
		if p.sent && p.mutation {
			return "", newErr(CodeOutcomeUnknown, "mutation sc expired; refusing to reseal")
		}
		return "", newErr(CodeStaleSession, "sc is not fresh")
	}
	p.sent, p.Sent = true, true
	return p.blob, nil
}

func (p *PendingRequest) ResealRead(newSC string, newSCVerifiedAt time.Time) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.name == "" || p.Name != p.name {
		return newErr(CodeBadSeal, "cannot reseal under a different command name")
	}
	if p.done {
		return newErr(CodeBadSeal, "cannot reseal a completed request")
	}
	if p.mutation && p.sent {
		return newErr(CodeOutcomeUnknown, "never reseal a mutation after it may have left")
	}
	blob, rid, err := sealWithRandom(p.link, newSC, p.name, p.argsSnapshot, nil, nil)
	if err != nil {
		return err
	}
	p.sc, p.scVerified, p.blob, p.rid, p.sent = newSC, newSCVerifiedAt, blob, rid, false
	p.SC, p.SCVerified, p.Blob, p.RID, p.Sent = newSC, newSCVerifiedAt, blob, rid, false
	return nil
}

func (p *PendingRequest) AcceptReply(replyName, replyBlob string) (ReplyOutcome, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.name == "" {
		return ReplyOutcome{}, newErr(CodeBadSeal, "uninitialized pending request")
	}
	opened, err := Open(p.link, replyName, replyBlob, p.rid)
	if err != nil {
		return ReplyOutcome{}, err
	}
	if p.done {
		return ReplyOutcome{Duplicate: true, Opened: opened}, nil
	}
	terminal := isTerminalReplyWithOptions(p.name, opened.Kind, replyName, opened.Data, p.askOptions)
	if !terminal && !isNonTerminalReply(p.name, opened.Kind, replyName) {
		return ReplyOutcome{}, newErr(CodeBadSeal, "invalid "+opened.Kind+" reply for "+p.name)
	}
	if terminal {
		p.done, p.Done = true, true
	}
	return ReplyOutcome{Accepted: true, Terminal: terminal, Opened: opened}, nil
}
