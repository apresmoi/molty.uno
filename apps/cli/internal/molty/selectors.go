package molty

import (
	"fmt"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/molty/cli/internal/seal"
)

const (
	deviceIDPattern = `molty-(?:[a-z2-9]{10}|[0-9a-f]{32})`
	maxSealedB64    = 45134
)

var (
	deviceIDRe      = regexp.MustCompile(`^` + deviceIDPattern + `$`)
	tokenRe         = regexp.MustCompile(`^` + deviceIDPattern + `\.[A-Za-z0-9_-]{43}$`)
	kidRe           = regexp.MustCompile(`^[0-9a-f]{16}$`)
	inviteIDRe      = regexp.MustCompile(`^[0-9a-f]{16}$`)
	legacyCodeRe    = regexp.MustCompile(`^[A-Z2-9]{8}$`)
	b64urlRe        = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	scQRe           = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	pairIDRe        = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	dnsLabelRe      = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	allDigitsRe     = regexp.MustCompile(`^[0-9]+$`)
	portDigitsRe    = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)
	jobIDRe         = regexp.MustCompile(`^` + deviceIDPattern + `\.j_[A-Za-z0-9_-]{1,32}$`)
	jobPathRe       = regexp.MustCompile(`^/v1/jobs/` + deviceIDPattern + `\.j_[A-Za-z0-9_-]{1,32}$`)
	devEventsRe     = regexp.MustCompile(`^/v1/devices/` + deviceIDPattern + `/events$`)
	devUpdatesRe    = regexp.MustCompile(`^/v1/devices/` + deviceIDPattern + `/updates$`)
	devCmdRe        = regexp.MustCompile(`^/v1/devices/` + deviceIDPattern + `/cmd$`)
	devAskRe        = regexp.MustCompile(`^/v1/devices/` + deviceIDPattern + `/ask$`)
	queryKeyRe      = regexp.MustCompile(`^[a-z_]{1,16}$`)
	uintRe          = regexp.MustCompile(`^(?:0|[1-9][0-9]*)$`)
	eventSinceRe    = regexp.MustCompile(`^e?[0-9]{1,15}$`)
	activitySinceRe = regexp.MustCompile(`^(?:a[0-9]{1,12}|[0-9]{1,15})$`)
	activityKinds   = map[string]bool{
		"call": true, "job": true, "device": true, "device_log": true,
		"pair": true, "voice_box": true, "settings": true, "trace": true,
	}
)

func isValidDeviceID(s string) bool   { return deviceIDRe.MatchString(s) }
func isValidToken(s string) bool      { return tokenRe.MatchString(s) }
func isValidKid(s string) bool        { return kidRe.MatchString(s) }
func isValidLegacyCode(s string) bool { return legacyCodeRe.MatchString(s) }

func validateDeviceID(s string) error {
	if !isValidDeviceID(s) {
		return &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid device ID %q", s)}
	}
	return nil
}

func validateToken(s string) error {
	if !isValidToken(s) {
		return &ResolveError{Code: "invalid_args", Message: "invalid agent token format"}
	}
	return nil
}

func validateKid(s string) error {
	if !isValidKid(s) {
		return &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid kid %q", s)}
	}
	return nil
}

// trimSingleLineEnding strips one trailing LF (or CRLF) from a saved token file
// without stripping spaces or tabs that would mask a malformed credential.
func trimSingleLineEnding(s string) string {
	s = strings.TrimSuffix(s, "\n")
	s = strings.TrimSuffix(s, "\r")
	return s
}

// formatIPv6PureHex formats a 16-byte IPv6 address in canonical RFC 5952
// lowercase hex compression (matching WHATWG URL serialization in Node).
func formatIPv6PureHex(b [16]byte) string {
	var groups [8]uint16
	for i := 0; i < 8; i++ {
		groups[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
	}
	bestStart, bestLen := -1, 0
	for i := 0; i < 8; {
		if groups[i] != 0 {
			i++
			continue
		}
		j := i
		for j < 8 && groups[j] == 0 {
			j++
		}
		if j-i > 1 && j-i > bestLen {
			bestStart, bestLen = i, j-i
		}
		i = j
	}
	var out strings.Builder
	for i := 0; i < 8; {
		if i == bestStart {
			out.WriteString("::")
			i += bestLen
			continue
		}
		if i > 0 && i != bestStart+bestLen {
			out.WriteByte(':')
		}
		out.WriteString(strconv.FormatUint(uint64(groups[i]), 16))
		i++
	}
	return out.String()
}

// canonicalizeRelayURL validates and canonicalizes a relay origin URL.
// It never trims whitespace: any whitespace, control char, non-ASCII char,
// userinfo, non-root path, query, or fragment is rejected with invalid_args.
func canonicalizeRelayURL(raw string) (string, error) {
	if raw == "" {
		return "", &ResolveError{Code: "invalid_args", Message: "invalid relay URL"}
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c < 0x21 || c >= 0x7f || c == '?' || c == '#' || c == '@' || c == '\\' {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
	}
	schemeIdx := strings.Index(raw, "://")
	if schemeIdx <= 0 {
		return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
	}
	scheme := strings.ToLower(raw[:schemeIdx])
	if scheme != "http" && scheme != "https" {
		return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
	}
	rest := raw[schemeIdx+3:]
	if slashIdx := strings.IndexByte(rest, '/'); slashIdx >= 0 {
		if slashIdx != len(rest)-1 {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		rest = rest[:slashIdx]
	}
	if rest == "" {
		return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
	}

	var canonicalHost, portStr string
	hasPort := false
	if rest[0] == '[' {
		closeIdx := strings.IndexByte(rest, ']')
		if closeIdx <= 1 {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		inner := rest[1:closeIdx]
		if strings.ContainsRune(inner, '%') {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		addr, err := netip.ParseAddr(inner)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		canonicalHost = "[" + formatIPv6PureHex(addr.As16()) + "]"
		after := rest[closeIdx+1:]
		if after != "" {
			if after[0] != ':' || len(after) == 1 {
				return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
			}
			hasPort = true
			portStr = after[1:]
		}
	} else {
		if strings.ContainsAny(rest, "[]") {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		hostPart := rest
		if colonIdx := strings.IndexByte(rest, ':'); colonIdx >= 0 {
			if strings.IndexByte(rest[colonIdx+1:], ':') >= 0 || colonIdx == len(rest)-1 {
				return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
			}
			hostPart = rest[:colonIdx]
			portStr = rest[colonIdx+1:]
			hasPort = true
		}
		hostPart = strings.ToLower(hostPart)
		hadDot := strings.HasSuffix(hostPart, ".")
		if hadDot {
			hostPart = hostPart[:len(hostPart)-1]
		}
		if hostPart == "" || len(hostPart) > 253 || strings.HasPrefix(hostPart, ".") || strings.HasSuffix(hostPart, ".") || strings.Contains(hostPart, "..") {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		labels := strings.Split(hostPart, ".")
		for _, lbl := range labels {
			if !dnsLabelRe.MatchString(lbl) {
				return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
			}
		}
		if allDigitsRe.MatchString(labels[len(labels)-1]) {
			if hadDot || len(labels) != 4 {
				return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
			}
			for _, lbl := range labels {
				if len(lbl) > 1 && lbl[0] == '0' {
					return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
				}
				v, err := strconv.Atoi(lbl)
				if err != nil || v < 0 || v > 255 {
					return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
				}
			}
		}
		canonicalHost = hostPart
	}

	portSuffix := ""
	if hasPort {
		if !portDigitsRe.MatchString(portStr) {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "", &ResolveError{Code: "invalid_args", Message: fmt.Sprintf("invalid relay URL %q", raw)}
		}
		if !((scheme == "http" && port == 80) || (scheme == "https" && port == 443)) {
			portSuffix = ":" + strconv.Itoa(port)
		}
	}
	return scheme + "://" + canonicalHost + portSuffix, nil
}

func isValidSealedBlob(v any) bool {
	s, ok := v.(string)
	return ok && len(s) > 0 && len(s) <= maxSealedB64 && b64urlRe.MatchString(s)
}

func isIntInRange(v any, minVal, maxVal int) bool {
	switch n := v.(type) {
	case float64:
		return !math.IsNaN(n) && !math.IsInf(n, 0) && math.Trunc(n) == n && n >= float64(minVal) && n <= float64(maxVal)
	case int:
		return n >= minVal && n <= maxVal
	case int64:
		return n >= int64(minVal) && n <= int64(maxVal)
	default:
		return false
	}
}

func isValidOptionalWaitS(obj map[string]any) bool {
	raw, has := obj["wait_s"]
	if !has {
		return true
	}
	return isIntInRange(raw, 0, 120)
}

func isValidPrivatePairBody(obj map[string]any) bool {
	dev, ok := obj["device_id"].(string)
	if !ok || !isValidDeviceID(dev) || !isValidOptionalWaitS(obj) {
		return false
	}
	if _, hasM1 := obj["m1"]; hasM1 {
		if !onlyAllowedKeys(obj, map[string]bool{"device_id": true, "invite_id": true, "m1": true, "wait_s": true}) {
			return false
		}
		inv, ok1 := obj["invite_id"].(string)
		m1, ok2 := obj["m1"].(string)
		return ok1 && inviteIDRe.MatchString(inv) && ok2 && len(m1) > 0 && len(m1) <= 1366 && b64urlRe.MatchString(m1)
	}
	if _, hasConfirm := obj["confirm"]; hasConfirm {
		if !onlyAllowedKeys(obj, map[string]bool{"device_id": true, "pair_id": true, "confirm": true, "wait_s": true}) {
			return false
		}
		pid, ok1 := obj["pair_id"].(string)
		conf, ok2 := obj["confirm"].(string)
		return ok1 && pairIDRe.MatchString(pid) && ok2 && len(conf) > 0 && len(conf) <= 128 && b64urlRe.MatchString(conf)
	}
	if _, hasPairID := obj["pair_id"]; hasPairID {
		if !onlyAllowedKeys(obj, map[string]bool{"device_id": true, "pair_id": true, "wait_s": true}) {
			return false
		}
		pid, ok1 := obj["pair_id"].(string)
		return ok1 && pairIDRe.MatchString(pid)
	}
	return false
}

func isValidUnsealedMetadataCmd(name string, args map[string]any) bool {
	if !seal.IsPrivateUnsealedAllowed(name) {
		return false
	}
	if name == "sc.get" {
		if args == nil || len(args) != 2 || !onlyAllowedKeys(args, map[string]bool{"kid": true, "q": true}) {
			return false
		}
		kid, ok1 := args["kid"].(string)
		q, ok2 := args["q"].(string)
		return ok1 && isValidKid(kid) && ok2 && scQRe.MatchString(q)
	}
	if args == nil {
		args = map[string]any{}
	}
	// Unsealed progress is metadata-only: never allow plaintext step text.
	if name == "progress" {
		if _, hasStep := args["step"]; hasStep {
			return false
		}
	}
	return seal.ValidatePrivateCommand(name, args) == nil
}

func parseStrictPathAndQuery(rawPath string) (cleanPath string, params map[string]string, ok bool) {
	if rawPath == "" || rawPath[0] != '/' {
		return "", nil, false
	}
	for i := 0; i < len(rawPath); i++ {
		c := rawPath[i]
		if c < 0x21 || c >= 0x7f || c == '#' || c == '\\' {
			return "", nil, false
		}
	}
	qIdx := strings.IndexByte(rawPath, '?')
	if qIdx < 0 {
		return rawPath, nil, true
	}
	cleanPath = rawPath[:qIdx]
	queryStr := rawPath[qIdx+1:]
	if queryStr == "" || strings.ContainsRune(queryStr, '?') {
		return "", nil, false
	}
	params = make(map[string]string)
	for _, seg := range strings.Split(queryStr, "&") {
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			return "", nil, false
		}
		rawKey := seg[:eq]
		rawVal := seg[eq+1:]
		if !queryKeyRe.MatchString(rawKey) || rawVal == "" {
			return "", nil, false
		}
		if _, dup := params[rawKey]; dup {
			return "", nil, false
		}
		decodedVal, err := url.PathUnescape(rawVal)
		if err != nil || decodedVal == "" {
			return "", nil, false
		}
		for i := 0; i < len(decodedVal); i++ {
			c := decodedVal[i]
			if c < 0x20 || c >= 0x7f {
				return "", nil, false
			}
		}
		params[rawKey] = decodedVal
	}
	return cleanPath, params, true
}

func isMetadataReadRequest(rawPath string) bool {
	cleanPath, params, ok := parseStrictPathAndQuery(rawPath)
	if !ok {
		return false
	}
	if devUpdatesRe.MatchString(cleanPath) {
		return params == nil
	}
	if devEventsRe.MatchString(cleanPath) {
		for k, v := range params {
			switch k {
			case "wait_s":
				if !uintRe.MatchString(v) {
					return false
				}
				n, err := strconv.Atoi(v)
				if err != nil || n < 0 || n > 25 {
					return false
				}
			case "since":
				if !eventSinceRe.MatchString(v) {
					return false
				}
			default:
				return false
			}
		}
		return true
	}
	if jobPathRe.MatchString(cleanPath) {
		for k, v := range params {
			if k != "wait_s" || !uintRe.MatchString(v) {
				return false
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 0 || n > 8 {
				return false
			}
		}
		return true
	}
	if cleanPath == "/v1/activity" {
		for k, v := range params {
			switch k {
			case "since":
				if !activitySinceRe.MatchString(v) {
					return false
				}
			case "limit":
				if !uintRe.MatchString(v) {
					return false
				}
				n, err := strconv.Atoi(v)
				if err != nil || n < 1 || n > 500 {
					return false
				}
			case "kind":
				parts := strings.Split(v, ",")
				if len(parts) == 0 || len(parts) > len(activityKinds) {
					return false
				}
				for _, p := range parts {
					if !activityKinds[p] {
						return false
					}
				}
			case "job":
				if !jobIDRe.MatchString(v) {
					return false
				}
			case "errors":
				if v != "true" && v != "false" && v != "1" && v != "0" {
					return false
				}
			default:
				return false
			}
		}
		return true
	}
	return false
}

func isPlaintextExempt(method, rawPath string, rawBody []byte, obj map[string]any) (bool, error) {
	m := strings.ToUpper(method)
	if m == "GET" || m == "HEAD" {
		// Reject any nonempty serialized body on reads (including non-object JSON) before granting exemption.
		if len(rawBody) > 0 {
			return false, nil
		}
		return isMetadataReadRequest(rawPath), nil
	}
	cleanPath, params, ok := parseStrictPathAndQuery(rawPath)
	if !ok || obj == nil {
		return false, nil
	}
	if m == "POST" && cleanPath == "/v1/pair" {
		if rawCode, hasCode := obj["link_code"]; hasCode {
			code, _ := rawCode.(string)
			if !isValidLegacyCode(code) {
				return false, &ResolveError{Code: "invalid_args", Message: "link code must be 8 characters A-Z or 2-9"}
			}
			return false, nil
		}
		if params != nil {
			return false, nil
		}
		if _, hasName := obj["agent_name"]; hasName {
			return false, nil
		}
		return isValidPrivatePairBody(obj), nil
	}
	if params != nil {
		return false, nil
	}
	if m == "POST" && devCmdRe.MatchString(cleanPath) {
		if !onlyAllowedKeys(obj, map[string]bool{"name": true, "args": true}) {
			return false, nil
		}
		name, ok := obj["name"].(string)
		if !ok || name == "" {
			return false, nil
		}
		rawArgs, hasArgs := obj["args"]
		var args map[string]any
		if hasArgs {
			args, ok = rawArgs.(map[string]any)
			if !ok {
				return false, nil
			}
		}
		if args != nil {
			if _, hasSealed := args["sealed"]; hasSealed {
				if !seal.IsPrivateAllowed(name) || !isValidSealedBlob(args["sealed"]) {
					return false, nil
				}
				if name == "ask" {
					if !onlyAllowedKeys(args, map[string]bool{"sealed": true, "timeout_s": true}) {
						return false, nil
					}
					if rawTimeout, hasTimeout := args["timeout_s"]; hasTimeout && !isIntInRange(rawTimeout, 1, 120) {
						return false, nil
					}
					return true, nil
				}
				return onlyAllowedKeys(args, map[string]bool{"sealed": true}), nil
			}
		}
		return isValidUnsealedMetadataCmd(name, args), nil
	}
	if m == "POST" && devAskRe.MatchString(cleanPath) {
		if !onlyAllowedKeys(obj, map[string]bool{"sealed": true, "timeout_s": true}) {
			return false, nil
		}
		if !isValidSealedBlob(obj["sealed"]) {
			return false, nil
		}
		if rawTimeout, hasTimeout := obj["timeout_s"]; hasTimeout && !isIntInRange(rawTimeout, 1, 120) {
			return false, nil
		}
		return true, nil
	}
	return false, nil
}
