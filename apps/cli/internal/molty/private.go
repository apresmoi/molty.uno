package molty

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/molty/cli/internal/seal"
)

// AskOptions configures a question shown on Molty and answered by a tap.
type AskOptions struct {
	Title     string
	Options   []string
	TimeoutMS int
}

type privateLinkState struct {
	SC             string `json:"sc,omitempty"`
	SCVerifiedAtMS int64  `json:"sc_verified_at_ms"`
}

func configDir() (string, error) {
	if d := os.Getenv("MOLTY_CONFIG_DIR"); d != "" {
		return d, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "molty"), nil
}

// PrivateLinksDir returns the directory holding private link files (<device_id>-<kid>.json).
func PrivateLinksDir() (string, error) {
	d, err := configDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "links"), nil
}

func atomicWrite0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0700)
	f, err := os.CreateTemp(dir, ".molty-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func privateLinkPaths(deviceID, kid string) (linkPath, tokenPath, statePath string, err error) {
	dir, err := PrivateLinksDir()
	if err != nil {
		return "", "", "", err
	}
	base := filepath.Join(dir, deviceID+"-"+kid)
	return base + ".json", base + ".token", base + ".state.json", nil
}

type selectedTargetFile struct {
	DeviceID string `json:"device_id"`
}

func saveSelectedDevice(cfgDir, deviceID string) error {
	if err := validateDeviceID(deviceID); err != nil {
		return err
	}
	raw, err := json.Marshal(selectedTargetFile{DeviceID: deviceID})
	if err != nil {
		return err
	}
	return atomicWrite0600(filepath.Join(cfgDir, "target.json"), append(raw, '\n'))
}

func readSelectedDevice(cfgDir string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(cfgDir, "target.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	var st selectedTargetFile
	if err := json.Unmarshal(raw, &st); err != nil {
		return "", &ResolveError{Code: "invalid_link", Message: fmt.Sprintf("read selected target: %v", err)}
	}
	if err := validateDeviceID(st.DeviceID); err != nil {
		return "", &ResolveError{Code: "invalid_link", Message: fmt.Sprintf("read selected target: %v", err)}
	}
	return st.DeviceID, nil
}

// SavePrivateLink atomically saves a verified private link (0600) and its sibling agent token.
func SavePrivateLink(link seal.Link, token, initialSC string, verifiedAt time.Time) error {
	if link.Relay != "" {
		canonRelay, err := canonicalizeRelayURL(link.Relay)
		if err != nil {
			return err
		}
		link.Relay = canonRelay
	}
	if err := validateDeviceID(link.DeviceID); err != nil {
		return err
	}
	if err := validateKid(link.Kid); err != nil {
		return err
	}
	canonical, err := seal.EncodeLink(link)
	if err != nil {
		return err
	}
	if err := validateToken(token); err != nil {
		return err
	}
	lp, tp, sp, err := privateLinkPaths(link.DeviceID, link.Kid)
	if err != nil {
		return err
	}
	if err := atomicWrite0600(lp, append(canonical, '\n')); err != nil {
		return err
	}
	if err := atomicWrite0600(tp, []byte(token+"\n")); err != nil {
		return err
	}
	if cfgDir, cerr := configDir(); cerr == nil {
		if err := saveSelectedDevice(cfgDir, link.DeviceID); err != nil {
			return err
		}
	}
	if initialSC != "" {
		st := privateLinkState{SC: initialSC, SCVerifiedAtMS: verifiedAt.UnixMilli()}
		raw, err := json.Marshal(st)
		if err == nil {
			_ = atomicWrite0600(sp, append(raw, '\n'))
		}
	}
	return nil
}

func loadPrivateLinkState(deviceID, kid string) (string, time.Time) {
	_, _, sp, err := privateLinkPaths(deviceID, kid)
	if err != nil {
		return "", time.Time{}
	}
	raw, err := os.ReadFile(sp)
	if err != nil {
		return "", time.Time{}
	}
	var st privateLinkState
	if err := json.Unmarshal(raw, &st); err != nil || st.SC == "" || st.SCVerifiedAtMS <= 0 {
		return "", time.Time{}
	}
	return st.SC, time.UnixMilli(st.SCVerifiedAtMS)
}

func savePrivateLinkState(deviceID, kid, sc string, verifiedAt time.Time) {
	_, _, sp, err := privateLinkPaths(deviceID, kid)
	if err != nil {
		return
	}
	raw, err := json.Marshal(privateLinkState{SC: sc, SCVerifiedAtMS: verifiedAt.UnixMilli()})
	if err == nil {
		_ = atomicWrite0600(sp, append(raw, '\n'))
	}
}

func splitLinkStem(stem string) (deviceID, kid string) {
	i := strings.LastIndexByte(stem, '-')
	if i <= 0 || i+1 >= len(stem) {
		return "", ""
	}
	return stem[:i], stem[i+1:]
}

// ResolveError is a local credential resolution or plaintext-guard failure.
type ResolveError struct {
	Code    string
	Message string
}

func (e *ResolveError) Error() string {
	if e.Message == "" {
		return e.Code
	}
	return e.Code + ": " + e.Message
}

// ErrOutcomeUnknown marks a sealed mutation whose outcome cannot be verified
// because no terminal sealed reply from Molty was authenticated after submission.
var ErrOutcomeUnknown = errors.New("outcome_unknown")

// OutcomeUnknownError wraps an unverified post-submission failure while
// keeping the relay error code (when available) as diagnostic context.
type OutcomeUnknownError struct {
	RelayCode string
	Err       error
}

func (e *OutcomeUnknownError) Error() string {
	switch {
	case e.RelayCode != "" && e.Err != nil:
		return fmt.Sprintf("outcome_unknown (relay: %s): %v", e.RelayCode, e.Err)
	case e.RelayCode != "":
		return fmt.Sprintf("outcome_unknown (relay: %s)", e.RelayCode)
	case e.Err != nil:
		return fmt.Sprintf("outcome_unknown: %v", e.Err)
	default:
		return "outcome_unknown"
	}
}

func (e *OutcomeUnknownError) Unwrap() error { return e.Err }

func (e *OutcomeUnknownError) Is(target error) bool { return target == ErrOutcomeUnknown }

func extractRelayErrorCode(err error) string {
	if err == nil {
		return ""
	}
	var httpErr *RelayHTTPError
	if errors.As(err, &httpErr) {
		if httpErr.Code != "" {
			return httpErr.Code
		}
		if httpErr.auth {
			return "unauthorized"
		}
		if httpErr.Status > 0 {
			return fmt.Sprintf("http_%d", httpErr.Status)
		}
	}
	if errors.Is(err, ErrRelayAuth) {
		return "unauthorized"
	}
	return ""
}

func wrapOutcomeUnknown(err error) error {
	if err == nil {
		return &OutcomeUnknownError{}
	}
	var oe *OutcomeUnknownError
	if errors.As(err, &oe) {
		return err
	}
	return &OutcomeUnknownError{RelayCode: extractRelayErrorCode(err), Err: err}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

type privateRecord struct {
	stem         string
	stemDevice   string
	stemKid      string
	hasKeyFile   bool
	keyFile      string
	link         *seal.Link
	keyErr       error
	hasTokenFile bool
	tokenFile    string
	token        string
	tokenErr     error
	hasStateFile bool
	stateFile    string
}

func (r privateRecord) isComplete() bool {
	return r.hasKeyFile && r.keyErr == nil && r.link != nil && r.hasTokenFile && r.tokenErr == nil && r.token != ""
}

func (r privateRecord) matchesDevice(device string) bool {
	if device == "" {
		return false
	}
	if r.link != nil && r.link.DeviceID == device {
		return true
	}
	return r.stemDevice != "" && r.stemDevice == device
}

func (r privateRecord) matchesKid(kid string) bool {
	if kid == "" {
		return false
	}
	if r.link != nil && r.link.Kid == kid {
		return true
	}
	return r.stemKid != "" && r.stemKid == kid
}

func (r privateRecord) matchesToken(token string) bool {
	if token == "" || !r.hasTokenFile {
		return false
	}
	if r.tokenErr != nil {
		return true
	}
	return r.token != "" && r.token == token
}

func isRecordRelated(rec privateRecord, device, token, kid string) bool {
	return rec.matchesDevice(device) || rec.matchesToken(token) || rec.matchesKid(kid)
}

func recordIncompleteError(rec privateRecord) error {
	if rec.keyErr != nil {
		return &ResolveError{
			Code:    "invalid_link",
			Message: fmt.Sprintf("corrupt private link %s: %v", rec.keyFile, rec.keyErr),
		}
	}
	if !rec.hasKeyFile {
		sidecar := rec.tokenFile
		if sidecar == "" {
			sidecar = rec.stateFile
		}
		return &ResolveError{
			Code:    "incomplete_link",
			Message: fmt.Sprintf("incomplete private link %s: missing sibling key file %s.json; refusing unsealed fallback", sidecar, rec.stem),
		}
	}
	if rec.tokenErr != nil {
		return &ResolveError{
			Code:    "auth_missing",
			Message: fmt.Sprintf("read private link token %s: %v; refusing unsealed fallback", rec.tokenFile, rec.tokenErr),
		}
	}
	return &ResolveError{
		Code:    "auth_missing",
		Message: fmt.Sprintf("private link %s is missing its agent token; refusing unsealed fallback", rec.stem),
	}
}

func scanPrivateMaterial(linksDir string) ([]privateRecord, error) {
	entries, err := os.ReadDir(linksDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	byStem := make(map[string]*privateRecord)
	getRec := func(stem string) *privateRecord {
		rec := byStem[stem]
		if rec == nil {
			dev, kid := splitLinkStem(stem)
			rec = &privateRecord{stem: stem, stemDevice: dev, stemKid: kid}
			byStem[stem] = rec
		}
		return rec
	}
	for _, ent := range entries {
		name := ent.Name()
		if ent.IsDir() || strings.HasPrefix(name, ".") {
			continue
		}
		switch {
		case strings.HasSuffix(name, ".state.json"):
			rec := getRec(strings.TrimSuffix(name, ".state.json"))
			rec.hasStateFile = true
			rec.stateFile = name
		case strings.HasSuffix(name, ".json"):
			rec := getRec(strings.TrimSuffix(name, ".json"))
			rec.hasKeyFile = true
			rec.keyFile = name
		case strings.HasSuffix(name, ".token"):
			rec := getRec(strings.TrimSuffix(name, ".token"))
			rec.hasTokenFile = true
			rec.tokenFile = name
		}
	}
	stems := make([]string, 0, len(byStem))
	for stem := range byStem {
		stems = append(stems, stem)
	}
	sort.Strings(stems)

	records := make([]privateRecord, 0, len(stems))
	for _, stem := range stems {
		rec := byStem[stem]
		if rec.hasKeyFile {
			raw, rerr := os.ReadFile(filepath.Join(linksDir, rec.keyFile))
			if rerr != nil {
				rec.keyErr = rerr
			} else if link, derr := seal.DecodeLink(raw); derr != nil {
				rec.keyErr = derr
			} else {
				l := link
				rec.link = &l
				if l.DeviceID+"-"+l.Kid != stem {
					rec.keyErr = fmt.Errorf("private link %s does not match filename stem %s", l.DeviceID+"-"+l.Kid, stem)
				}
			}
		}
		if rec.hasTokenFile {
			tb, terr := os.ReadFile(filepath.Join(linksDir, rec.tokenFile))
			if terr != nil {
				rec.tokenErr = terr
			} else {
				tok := trimSingleLineEnding(string(tb))
				if !isValidToken(tok) {
					rec.tokenErr = fmt.Errorf("invalid agent token format in %s", rec.tokenFile)
				} else {
					rec.token = tok
				}
			}
		}
		records = append(records, *rec)
	}
	return records, nil
}

// TargetInput holds explicit flag/option inputs to the unified target resolver.
type TargetInput struct {
	Relay     string
	Device    string
	Token     string
	Kid       string
	ConfigDir string
	IgnoreEnv bool
	Env       func(string) string
}

// ResolvedTarget is the effective target returned by the single resolver.
type ResolvedTarget struct {
	Relay       string
	Device      string
	Token       string
	Kid         string
	PrivateLink *seal.Link
}

func sortCompleteRecords(recs []privateRecord) {
	sort.Slice(recs, func(i, j int) bool {
		if recs[i].link.PairedAt != recs[j].link.PairedAt {
			return recs[i].link.PairedAt > recs[j].link.PairedAt
		}
		return recs[i].stem < recs[j].stem
	})
}

func resolveTarget(in TargetInput) (ResolvedTarget, error) {
	getenv := in.Env
	if getenv == nil {
		getenv = os.Getenv
	}
	envVal := func(key string) string {
		if in.IgnoreEnv {
			return ""
		}
		return getenv(key)
	}
	cfgDir := in.ConfigDir
	if cfgDir == "" {
		if d := getenv("MOLTY_CONFIG_DIR"); d != "" {
			cfgDir = d
		} else {
			var err error
			cfgDir, err = configDir()
			if err != nil {
				return ResolvedTarget{}, err
			}
		}
	}

	// Step 0: Validate explicit selectors strictly against relay grammar before resolution.
	explicitRelay := firstNonEmpty(in.Relay, envVal("MOLTY_RELAY"))
	explicitDevice := firstNonEmpty(in.Device, envVal("MOLTY_DEVICE"))
	explicitToken := firstNonEmpty(in.Token, envVal("MOLTY_TOKEN"))
	explicitKid := firstNonEmpty(in.Kid, envVal("MOLTY_KID"))

	if explicitRelay != "" {
		canonRelay, err := canonicalizeRelayURL(explicitRelay)
		if err != nil {
			return ResolvedTarget{}, err
		}
		explicitRelay = canonRelay
	}
	if explicitDevice != "" {
		if err := validateDeviceID(explicitDevice); err != nil {
			return ResolvedTarget{}, err
		}
	}
	if explicitToken != "" {
		if err := validateToken(explicitToken); err != nil {
			return ResolvedTarget{}, err
		}
	}
	if explicitKid != "" {
		if err := validateKid(explicitKid); err != nil {
			return ResolvedTarget{}, err
		}
	}

	legacyLink, err := readLegacyLink(cfgDir)
	if err != nil {
		return ResolvedTarget{}, err
	}
	selectedDevice, err := readSelectedDevice(cfgDir)
	if err != nil {
		return ResolvedTarget{}, err
	}
	records, err := scanPrivateMaterial(filepath.Join(cfgDir, "links"))
	if err != nil {
		return ResolvedTarget{}, err
	}

	var complete []privateRecord
	for _, r := range records {
		if r.isComplete() {
			complete = append(complete, r)
		}
	}
	sortCompleteRecords(complete)

	// Step 1: Resolve effective target (relay, device, token, explicit kid) ONCE.
	relay, device, token, kid := explicitRelay, explicitDevice, explicitToken, explicitKid

	selectedApplied := false
	if explicitDevice == "" && explicitToken == "" && explicitKid == "" && selectedDevice != "" {
		var selectedPrivate *privateRecord
		for i := range complete {
			if complete[i].link.DeviceID == selectedDevice {
				selectedPrivate = &complete[i]
				break
			}
		}
		hasPrivateMaterial := false
		for _, r := range records {
			if r.matchesDevice(selectedDevice) {
				hasPrivateMaterial = true
				break
			}
		}
		if selectedPrivate != nil {
			if relay == "" {
				relay = selectedPrivate.link.Relay
			}
			device = selectedPrivate.link.DeviceID
			token = selectedPrivate.token
			selectedApplied = true
		} else if hasPrivateMaterial {
			device = selectedDevice
			selectedApplied = true
		} else if legacyLink != nil && legacyLink.Device == selectedDevice {
			if relay == "" {
				relay = legacyLink.Relay
			}
			device = legacyLink.Device
			token = legacyLink.Token
			selectedApplied = true
		}
	}

	if !selectedApplied {
		var defaultPrivate *privateRecord
		for i := range complete {
			r := &complete[i]
			if explicitDevice != "" && r.link.DeviceID != explicitDevice {
				continue
			}
			if explicitToken != "" && r.token != explicitToken {
				continue
			}
			if explicitKid != "" && r.link.Kid != explicitKid {
				continue
			}
			defaultPrivate = r
			break
		}
		if defaultPrivate != nil {
			if relay == "" {
				relay = defaultPrivate.link.Relay
			}
			if device == "" {
				device = defaultPrivate.link.DeviceID
			}
			if token == "" {
				token = defaultPrivate.token
			}
		} else if explicitKid == "" {
			if legacyLink != nil {
				if relay == "" {
					relay = legacyLink.Relay
				}
				if device == "" {
					device = legacyLink.Device
				}
				if token == "" {
					token = legacyLink.Token
				}
			} else if device == "" && len(complete) > 0 {
				if relay == "" {
					relay = complete[0].link.Relay
				}
				device = complete[0].link.DeviceID
			}
		}
	}

	if relay != "" {
		canonRelay, err := canonicalizeRelayURL(relay)
		if err != nil {
			return ResolvedTarget{}, err
		}
		relay = canonRelay
	}
	if device != "" {
		if err := validateDeviceID(device); err != nil {
			return ResolvedTarget{}, err
		}
	}
	if token != "" {
		if err := validateToken(token); err != nil {
			return ResolvedTarget{}, err
		}
	}

	// Step 2: Check whether any private material relates to the effective target.
	if device == "" && token == "" && kid == "" {
		if len(records) > 0 {
			return ResolvedTarget{}, recordIncompleteError(records[0])
		}
		return ResolvedTarget{Relay: relay}, nil
	}

	var related []privateRecord
	for _, r := range records {
		if isRecordRelated(r, device, token, kid) {
			related = append(related, r)
		}
	}
	if len(related) == 0 {
		if kid != "" {
			return ResolvedTarget{}, &ResolveError{Code: "not_paired", Message: fmt.Sprintf("no private link found for kid %q", kid)}
		}
		return ResolvedTarget{Relay: relay, Device: device, Token: token}, nil
	}

	// Any incomplete or corrupt related record blocks the target locally.
	for _, r := range related {
		if !r.isComplete() && (kid == "" || r.matchesKid(kid) || r.matchesToken(token)) {
			return ResolvedTarget{}, recordIncompleteError(r)
		}
	}

	// Reject explicit token ownership conflicts across all related complete records.
	for _, r := range related {
		if !r.isComplete() || token == "" || r.token != token {
			continue
		}
		if device != "" && r.link.DeviceID != device {
			return ResolvedTarget{}, &ResolveError{
				Code:    "device_mismatch",
				Message: fmt.Sprintf("token belongs to private link %s-%s, not device %q; refusing unsealed fallback", r.link.DeviceID, r.link.Kid, device),
			}
		}
		if kid != "" && r.link.Kid != kid {
			return ResolvedTarget{}, &ResolveError{
				Code:    "kid_mismatch",
				Message: fmt.Sprintf("token belongs to private link %s-%s, not kid %q; refusing unsealed fallback", r.link.DeviceID, r.link.Kid, kid),
			}
		}
	}

	// Reject explicit kid ownership conflicts across all related complete records.
	for _, r := range related {
		if !r.isComplete() || kid == "" || r.link.Kid != kid {
			continue
		}
		if device != "" && r.link.DeviceID != device {
			return ResolvedTarget{}, &ResolveError{
				Code:    "device_mismatch",
				Message: fmt.Sprintf("kid %q belongs to private link for device %q, not %q; refusing unsealed fallback", kid, r.link.DeviceID, device),
			}
		}
		if token != "" && r.token != token {
			return ResolvedTarget{}, &ResolveError{
				Code:    "auth_mismatch",
				Message: fmt.Sprintf("token does not match saved private link %s-%s; refusing unsealed fallback", r.link.DeviceID, r.link.Kid),
			}
		}
	}

	var matches []privateRecord
	for _, r := range related {
		if !r.isComplete() {
			continue
		}
		if device != "" && r.link.DeviceID != device {
			continue
		}
		if kid != "" && r.link.Kid != kid {
			continue
		}
		if token != "" && r.token != token {
			continue
		}
		matches = append(matches, r)
	}
	if len(matches) == 0 {
		if kid != "" {
			return ResolvedTarget{}, &ResolveError{Code: "not_paired", Message: fmt.Sprintf("no private link found for kid %q", kid)}
		}
		return ResolvedTarget{}, &ResolveError{
			Code:    "auth_mismatch",
			Message: fmt.Sprintf("token does not match saved private link for device %q; refusing unsealed fallback", device),
		}
	}
	sortCompleteRecords(matches)
	chosen := matches[0]
	chosenRelay, err := canonicalizeRelayURL(chosen.link.Relay)
	if err != nil {
		return ResolvedTarget{}, &ResolveError{
			Code:    "invalid_link",
			Message: fmt.Sprintf("private link %s-%s has invalid relay URL: %v", chosen.link.DeviceID, chosen.link.Kid, err),
		}
	}
	if relay != "" && relay != chosenRelay {
		return ResolvedTarget{}, &ResolveError{
			Code:    "relay_mismatch",
			Message: fmt.Sprintf("relay %q does not match saved private link relay %q; refusing unsealed fallback", relay, chosenRelay),
		}
	}
	linkCopy := *chosen.link
	linkCopy.Relay = chosenRelay
	return ResolvedTarget{
		Relay:       chosenRelay,
		Device:      linkCopy.DeviceID,
		Token:       chosen.token,
		Kid:         linkCopy.Kid,
		PrivateLink: &linkCopy,
	}, nil
}

// ResolvePrivateLink finds a saved private link matching optional deviceID and kid.
func ResolvePrivateLink(deviceID, kid string) (seal.Link, string, bool, error) {
	target, err := resolveTarget(TargetInput{
		Device:    deviceID,
		Kid:       kid,
		IgnoreEnv: true,
	})
	if err != nil || target.PrivateLink == nil {
		return seal.Link{}, "", false, err
	}
	return *target.PrivateLink, target.Token, true, nil
}

// SetPrivateLink attaches a private link to a RelayTransport so show and ask are sealed.
func (r *RelayTransport) SetPrivateLink(link seal.Link, persistState bool) {
	l := link
	r.privateLink = &l
	r.persistState = persistState
	if persistState {
		r.cachedSC, r.cachedSCAt = loadPrivateLinkState(l.DeviceID, l.Kid)
	}
}

func (r *RelayTransport) pairPollDelay() time.Duration {
	if r.PollDelay > 0 {
		return r.PollDelay
	}
	return 100 * time.Millisecond
}

// PairPrivate runs Noise NNpsk0 pairing using an invitation secret (mi1.<43>).
func (r *RelayTransport) PairPrivate(ctx context.Context, invite, name string) (seal.Link, string, string, time.Time, error) {
	if !strings.HasPrefix(invite, "mi1.") {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("invite must start with mi1.")
	}
	if strings.TrimSpace(name) == "" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("agent name is required")
	}
	state, m1, inviteID, err := seal.PairStart(invite, r.device, name)
	if err != nil {
		return seal.Link{}, "", "", time.Time{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()

	out, err := r.request(ctx, "POST", "/v1/pair", Result{
		"device_id": r.device,
		"invite_id": inviteID,
		"m1":        m1,
		"wait_s":    8,
	}, false)
	if err != nil {
		return seal.Link{}, "", "", time.Time{}, err
	}
	pairID, _ := out["pair_id"].(string)
	for out["status"] == "pending" {
		if pairID == "" {
			return seal.Link{}, "", "", time.Time{}, fmt.Errorf("relay pair returned pending without pair_id")
		}
		select {
		case <-ctx.Done():
			return seal.Link{}, "", "", time.Time{}, ctx.Err()
		case <-time.After(r.pairPollDelay()):
		}
		picked, pErr := r.request(ctx, "POST", "/v1/pair", Result{
			"device_id": r.device,
			"pair_id":   pairID,
			"wait_s":    8,
		}, false)
		if pErr != nil {
			var httpErr *RelayHTTPError
			if errors.As(pErr, &httpErr) && httpErr.Status == http.StatusTooManyRequests {
				continue
			}
			return seal.Link{}, "", "", time.Time{}, pErr
		}
		out = picked
	}
	if out["status"] != "offered" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("pairing offer failed: %v", out)
	}
	m2, _ := out["m2"].(string)
	if m2 == "" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("relay pair offer missing m2")
	}
	offered, confirm, sc, err := seal.PairOffer(state, m2)
	if err != nil {
		return seal.Link{}, "", "", time.Time{}, err
	}
	scVerifiedAt := time.Now()

	out, err = r.request(ctx, "POST", "/v1/pair", Result{
		"device_id": r.device,
		"pair_id":   pairID,
		"confirm":   confirm,
		"wait_s":    8,
	}, false)
	if err != nil {
		return seal.Link{}, "", "", time.Time{}, err
	}
	for out["status"] == "pending" {
		select {
		case <-ctx.Done():
			return seal.Link{}, "", "", time.Time{}, ctx.Err()
		case <-time.After(r.pairPollDelay()):
		}
		picked, pErr := r.request(ctx, "POST", "/v1/pair", Result{
			"device_id": r.device,
			"pair_id":   pairID,
			"wait_s":    8,
		}, false)
		if pErr != nil {
			var httpErr *RelayHTTPError
			if errors.As(pErr, &httpErr) && httpErr.Status == http.StatusTooManyRequests {
				continue
			}
			return seal.Link{}, "", "", time.Time{}, pErr
		}
		out = picked
	}
	if st, ok := out["status"].(string); ok && st != "" && st != "approved" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("pairing not approved: %v", out)
	}
	receipt, _ := out["receipt"].(string)
	token, _ := out["agent_token"].(string)
	if token == "" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("relay pair missing agent_token")
	}
	if receipt == "" {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("not_confirmed: relay omitted signed board receipt")
	}
	link, err := seal.PairFinish(offered, receipt, seal.PairFinishOpts{Relay: r.base})
	if err != nil {
		return seal.Link{}, "", "", time.Time{}, err
	}
	if kid, ok := out["kid"].(string); ok && kid != "" && kid != link.Kid {
		return seal.Link{}, "", "", time.Time{}, fmt.Errorf("not_confirmed: relay kid mismatch")
	}
	return link, token, sc, scVerifiedAt, nil
}

// PairPrivateAndSave performs private pairing and persists the link + token with 0600 permissions.
func (c *Client) PairPrivateAndSave(ctx context.Context, invite, name string) (Result, error) {
	relay, ok := c.Transport.(*RelayTransport)
	if !ok {
		return nil, fmt.Errorf("pair requires relay mode")
	}
	link, token, sc, verifiedAt, err := relay.PairPrivate(ctx, invite, name)
	if err != nil {
		return nil, err
	}
	if err := SavePrivateLink(link, token, sc, verifiedAt); err != nil {
		return nil, err
	}
	return Result{
		"ok":        true,
		"private":   true,
		"device_id": link.DeviceID,
		"kid":       link.Kid,
		"name":      link.Name,
		"saved":     true,
	}, nil
}

func (r *RelayTransport) ensureSC(ctx context.Context) (string, time.Time, error) {
	if r.privateLink == nil {
		return "", time.Time{}, fmt.Errorf("no private link configured")
	}
	now := time.Now()
	if r.cachedSC != "" && seal.SCIsFresh(r.cachedSCAt, now) {
		return r.cachedSC, r.cachedSCAt, nil
	}
	q, err := seal.SCQuery(*r.privateLink)
	if err != nil {
		return "", time.Time{}, err
	}
	scCtx, cancel := context.WithTimeout(ctx, seal.SCQueryTimeout)
	defer cancel()
	out, err := r.command(scCtx, "sc.get", Result{"kid": q.Kid, "q": q.Q})
	if err != nil {
		return "", time.Time{}, err
	}
	verifiedAt := time.Now()
	sc, err := seal.SCVerify(*r.privateLink, q, out, verifiedAt)
	if err != nil {
		return "", time.Time{}, err
	}
	r.cachedSC = sc
	r.cachedSCAt = verifiedAt
	if r.persistState {
		savePrivateLinkState(r.privateLink.DeviceID, r.privateLink.Kid, sc, verifiedAt)
	}
	return sc, verifiedAt, nil
}

func (r *RelayTransport) sendSealedMutation(ctx context.Context, name string, args map[string]any, extra Result) (*seal.PendingRequest, Result, error) {
	sc, verifiedAt, err := r.ensureSC(ctx)
	if err != nil {
		return nil, nil, err
	}
	req, err := seal.NewPendingRequest(*r.privateLink, sc, verifiedAt, name, args)
	if err != nil {
		return nil, nil, err
	}
	blob, err := req.BlobForSend(time.Now())
	if err != nil {
		return nil, nil, err
	}
	wireArgs := Result{"sealed": blob}
	for k, v := range extra {
		wireArgs[k] = v
	}
	cmdCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	out, err := r.request(cmdCtx, "POST", "/v1/devices/"+url.PathEscape(r.device)+"/cmd", Result{
		"name": name,
		"args": wireArgs,
	}, true)
	if err != nil {
		// Never reseal a mutation after BlobForSend() was called.
		// Any post-submission relay error (including offline, busy, auth, stale_session)
		// leaves the outcome unknown until a sealed terminal reply verifies.
		var httpErr *RelayHTTPError
		if errors.As(err, &httpErr) && (httpErr.Code == "stale_session" || strings.Contains(httpErr.Body, "stale_session")) {
			r.cachedSC = ""
			r.cachedSCAt = time.Time{}
		}
		return req, nil, wrapOutcomeUnknown(err)
	}
	return req, out, nil
}

func (r *RelayTransport) showPrivate(ctx context.Context, text string, wpm int) (Result, error) {
	if err := validateText(text); err != nil {
		return nil, err
	}
	if wpm < 100 || wpm > 800 {
		return nil, fmt.Errorf("wpm must be 100..800")
	}
	cmdArgs := map[string]any{"wpm": wpm}
	if strings.Contains(text, "[") {
		parsed := seal.ParseCues(text)
		cmdArgs["text"] = parsed.Text
		if len(parsed.Marks) > 0 {
			marks := make([]any, 0, len(parsed.Marks))
			for _, m := range parsed.Marks {
				marks = append(marks, []any{m.Word, m.Name})
			}
			cmdArgs["marks"] = marks
		}
	} else {
		cmdArgs["text"] = text
	}
	req, out, err := r.sendSealedMutation(ctx, "show", cmdArgs, nil)
	if err != nil {
		return nil, err
	}
	resObj, _ := out["result"].(map[string]any)
	sealedReply, _ := resObj["sealed"].(string)
	if sealedReply == "" {
		return nil, &OutcomeUnknownError{Err: fmt.Errorf("relay returned no sealed reply for show")}
	}
	reply, err := req.AcceptReply("show", sealedReply)
	if err != nil {
		return nil, wrapOutcomeUnknown(err)
	}
	if !reply.Terminal {
		return nil, &OutcomeUnknownError{Err: fmt.Errorf("bad_seal: expected terminal result for show")}
	}
	if okVal, _ := reply.Opened.Data["ok"].(bool); !okVal {
		errCode, _ := reply.Opened.Data["error"].(string)
		if errCode == "replay" {
			return nil, fmt.Errorf("replay: Molty took it before; its result was lost")
		}
		return nil, fmt.Errorf("%s", errCode)
	}
	ret := Result{"ok": true, "private": true, "rid": req.RID}
	for k, v := range reply.Opened.Data {
		ret[k] = v
	}
	return ret, nil
}

// Ask shows a question on Molty and waits for the human's answer.
func (r *RelayTransport) Ask(ctx context.Context, opts AskOptions) (Result, error) {
	if len(opts.Options) < 1 || len(opts.Options) > 5 {
		return nil, fmt.Errorf("ask requires 1..5 options")
	}
	timeoutMS := opts.TimeoutMS
	if timeoutMS == 0 {
		timeoutMS = 60000
	}
	if timeoutMS < 5000 || timeoutMS > 120000 {
		return nil, fmt.Errorf("timeout_ms must be 5000..120000")
	}
	if r.privateLink != nil {
		return r.askPrivate(ctx, opts, timeoutMS)
	}
	args := Result{
		"options":    opts.Options,
		"timeout_ms": timeoutMS,
	}
	if opts.Title != "" {
		args["title"] = opts.Title
	}
	return r.audio(ctx, "ask", args, false)
}

func acceptAskBlob(req *seal.PendingRequest, nameHint, blob string) (Result, bool, error) {
	if blob == "" {
		return nil, false, nil
	}
	var (
		reply seal.ReplyOutcome
		err   error
	)
	if nameHint != "" {
		reply, err = req.AcceptReply(nameHint, blob)
	} else {
		reply, err = req.AcceptReply("answer", blob)
		if err != nil {
			reply, err = req.AcceptReply("ask", blob)
		}
	}
	if err != nil || !reply.Accepted || !reply.Terminal {
		return nil, false, nil
	}
	if reply.Opened.Kind == "result" {
		errCode, _ := reply.Opened.Data["error"].(string)
		if errCode == "replay" {
			return nil, true, fmt.Errorf("replay: Molty took it before; its result was lost")
		}
		if errCode == "" {
			errCode = "device_error"
		}
		return nil, true, fmt.Errorf("%s", errCode)
	}
	return Result{
		"ok":      true,
		"private": true,
		"rid":     req.RID,
		"index":   reply.Opened.Data["index"],
		"label":   reply.Opened.Data["label"],
		"reason":  reply.Opened.Data["reason"],
	}, true, nil
}

func scanAskEvents(req *seal.PendingRequest, rawEvents any) (Result, bool, error) {
	events, _ := rawEvents.([]any)
	for _, item := range events {
		ev, ok := item.(map[string]any)
		if !ok {
			continue
		}
		evName, _ := ev["type"].(string)
		data, _ := ev["data"].(map[string]any)
		blob, _ := data["sealed"].(string)
		if evName == "" || blob == "" {
			continue
		}
		res, done, err := acceptAskBlob(req, evName, blob)
		if done {
			return res, true, err
		}
	}
	return nil, false, nil
}

func (r *RelayTransport) askPrivate(ctx context.Context, opts AskOptions, timeoutMS int) (Result, error) {
	rawOpts := make([]any, len(opts.Options))
	for i, o := range opts.Options {
		rawOpts[i] = o
	}
	cmdArgs := map[string]any{
		"options":    rawOpts,
		"timeout_ms": timeoutMS,
	}
	if opts.Title != "" {
		cmdArgs["title"] = opts.Title
	}
	timeoutS := (timeoutMS + 999) / 1000
	if timeoutS < 5 {
		timeoutS = 5
	}
	if timeoutS > 120 {
		timeoutS = 120
	}
	sc, verifiedAt, err := r.ensureSC(ctx)
	if err != nil {
		return nil, err
	}
	req, err := seal.NewPendingRequest(*r.privateLink, sc, verifiedAt, "ask", cmdArgs)
	if err != nil {
		return nil, err
	}
	blob, err := req.BlobForSend(time.Now())
	if err != nil {
		return nil, err
	}

	postCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	out, err := r.request(postCtx, "POST", "/v1/devices/"+url.PathEscape(r.device)+"/ask", Result{
		"sealed":    blob,
		"timeout_s": timeoutS,
	}, true)
	cancel()
	if err != nil {
		// Never reseal a mutation after BlobForSend() was called.
		var httpErr *RelayHTTPError
		if errors.As(err, &httpErr) && (httpErr.Code == "stale_session" || strings.Contains(httpErr.Body, "stale_session")) {
			r.cachedSC = ""
			r.cachedSCAt = time.Time{}
		}
		return nil, wrapOutcomeUnknown(err)
	}

	resObj, _ := out["result"].(map[string]any)
	if resObj == nil {
		resObj = out
	}
	// Verify optional non-terminal ack if present; never complete on ack.
	if ackBlob, _ := resObj["ack"].(string); ackBlob != "" {
		_, _ = req.AcceptReply("ask", ackBlob)
	}
	if sealedBlob, _ := resObj["sealed"].(string); sealedBlob != "" {
		if res, done, rerr := acceptAskBlob(req, "", sealedBlob); done {
			return res, rerr
		}
	}
	if res, done, rerr := scanAskEvents(req, out["events"]); done {
		return res, rerr
	}

	job, _ := resObj["job"].(string)
	if job == "" {
		job, _ = out["job"].(string)
	}
	eventsSince, _ := resObj["events_since"].(string)
	status, _ := resObj["status"].(string)
	jobDone := job == "" || status == "done" || status == "completed" || status == "failed" || status == "cancelled"

	deadline := time.Now().Add(time.Duration(timeoutMS)*time.Millisecond + 15*time.Second)
	since := eventsSince
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return nil, wrapOutcomeUnknown(ctx.Err())
		}
		rem := time.Until(deadline)
		waitS := int((rem + time.Second - 1) / time.Second)
		if waitS > 8 {
			waitS = 8
		}
		if waitS < 1 {
			waitS = 1
		}
		if !jobDone {
			pollCtx, pCancel := context.WithTimeout(ctx, time.Duration(waitS+5)*time.Second)
			jOut, jErr := r.request(pollCtx, "GET", fmt.Sprintf("/v1/jobs/%s?wait_s=%d", url.PathEscape(job), waitS), nil, true)
			pCancel()
			if jErr != nil {
				if errors.Is(jErr, ErrRelayAuth) {
					return nil, wrapOutcomeUnknown(jErr)
				}
				var httpErr *RelayHTTPError
				if errors.As(jErr, &httpErr) && httpErr.Status == http.StatusNotFound {
					jobDone = true
					continue
				}
				select {
				case <-ctx.Done():
					return nil, wrapOutcomeUnknown(ctx.Err())
				case <-time.After(r.pairPollDelay()):
				}
				continue
			}
			jRes, _ := jOut["result"].(map[string]any)
			if jRes != nil {
				if ackBlob, _ := jRes["ack"].(string); ackBlob != "" {
					_, _ = req.AcceptReply("ask", ackBlob)
				}
				if sealedBlob, _ := jRes["sealed"].(string); sealedBlob != "" {
					if res, done, rerr := acceptAskBlob(req, "", sealedBlob); done {
						return res, rerr
					}
				}
			}
			if res, done, rerr := scanAskEvents(req, jOut["events"]); done {
				return res, rerr
			}
			st, _ := jOut["status"].(string)
			if st == "done" || st == "completed" || st == "failed" || st == "cancelled" {
				jobDone = true
				continue
			}
			select {
			case <-ctx.Done():
				return nil, wrapOutcomeUnknown(ctx.Err())
			case <-time.After(r.pairPollDelay()):
			}
			continue
		}

		path := fmt.Sprintf("/v1/devices/%s/events?wait_s=%d", url.PathEscape(r.device), waitS)
		if since != "" {
			path += "&since=" + url.QueryEscape(since)
		}
		pollCtx, pCancel := context.WithTimeout(ctx, time.Duration(waitS+5)*time.Second)
		evOut, evErr := r.request(pollCtx, "GET", path, nil, true)
		pCancel()
		if evErr != nil {
			if errors.Is(evErr, ErrRelayAuth) {
				return nil, wrapOutcomeUnknown(evErr)
			}
			select {
			case <-ctx.Done():
				return nil, wrapOutcomeUnknown(ctx.Err())
			case <-time.After(r.pairPollDelay()):
			}
			continue
		}
		if next, ok := evOut["next"].(string); ok && next != "" {
			since = next
		}
		if res, done, rerr := scanAskEvents(req, evOut["events"]); done {
			return res, rerr
		}
		events, _ := evOut["events"].([]any)
		if len(events) == 0 {
			select {
			case <-ctx.Done():
				return nil, wrapOutcomeUnknown(ctx.Err())
			case <-time.After(r.pairPollDelay()):
			}
		}
	}
	return nil, &OutcomeUnknownError{Err: fmt.Errorf("timed out waiting for authenticated sealed answer")}
}
