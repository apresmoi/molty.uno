package molty

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/molty/cli/internal/seal"
)

// RelayTransport uses the agent REST surface; it never contacts local firmware
// or starts local speech processes. Credentials are never sent on redirects.
type RelayTransport struct {
	base, device, token string
	http                *http.Client
	privateLink         *seal.Link
	cachedSC            string
	cachedSCAt          time.Time
	persistState        bool
	// PollDelay overrides pairing/event retry delay in tests (0 = default 100ms).
	PollDelay time.Duration
	// Warn receives reconnect notices from long-running verbs (events); nil = silent.
	Warn io.Writer
}

// ErrRelayAuth marks a rejected agent token (HTTP 401/403): retrying cannot help.
var ErrRelayAuth = errors.New("relay authentication rejected")

// RelayHTTPError is a relay error response (HTTP non-2xx, 401/403 auth, or 2xx ok=false).
type RelayHTTPError struct {
	Status int
	Code   string
	Body   string
	auth   bool
}

func (e *RelayHTTPError) Error() string {
	if e.auth {
		if e.Code == "4401" && e.Status >= 200 && e.Status < 300 {
			return fmt.Sprintf("%s (4401)", ErrRelayAuth)
		}
		return fmt.Sprintf("%s (HTTP %d): %s", ErrRelayAuth, e.Status, e.Body)
	}
	if e.Status >= 200 && e.Status < 300 {
		return fmt.Sprintf("relay error: %s", e.Body)
	}
	return fmt.Sprintf("relay HTTP %d: %s", e.Status, e.Body)
}

func (e *RelayHTTPError) Is(target error) bool {
	return e.auth && target == ErrRelayAuth
}

func extractJSONErrorCode(data []byte) string {
	var obj map[string]any
	if err := json.Unmarshal(data, &obj); err != nil {
		return ""
	}
	if s, ok := obj["error"].(string); ok && s != "" {
		return s
	}
	if c, ok := obj["code"]; ok && c != nil {
		return fmt.Sprint(c)
	}
	return ""
}

func isValidLegacyCode(code string) bool {
	return len(code) == 8 && strings.Trim(code, "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789") == ""
}

var unsealedMetadataCmdKeys = map[string]map[string]bool{
	"sc.get":      {"kid": true, "q": true},
	"status":      {},
	"imu":         {},
	"mood":        {"mood": true, "name": true},
	"act":         {"name": true},
	"volume":      {"volume": true},
	"scene.clear": {},
}

func hasNonEmptyString(m map[string]any, key string) bool {
	s, ok := m[key].(string)
	return ok && s != ""
}

func onlyAllowedKeys(m map[string]any, allowed map[string]bool) bool {
	for k := range m {
		if !allowed[k] {
			return false
		}
	}
	return true
}

func deviceFromRelayPath(cleanPath string) string {
	if !strings.HasPrefix(cleanPath, "/v1/devices/") {
		return ""
	}
	rest := strings.TrimPrefix(cleanPath, "/v1/devices/")
	if idx := strings.IndexByte(rest, '/'); idx >= 0 {
		rest = rest[:idx]
	}
	if unescaped, err := url.PathUnescape(rest); err == nil {
		return unescaped
	}
	return rest
}

func isPlaintextExempt(method, cleanPath string, obj map[string]any) (bool, error) {
	if method == "GET" || method == "HEAD" {
		return true, nil
	}
	if obj == nil {
		return false, nil
	}
	if method == "POST" && cleanPath == "/v1/pair" {
		if rawCode, hasCode := obj["link_code"]; hasCode {
			code, _ := rawCode.(string)
			if !isValidLegacyCode(code) {
				return false, &ResolveError{Code: "invalid_args", Message: "link code must be 8 characters A-Z or 2-9"}
			}
			return false, nil
		}
		if _, hasName := obj["agent_name"]; hasName {
			return false, nil
		}
		if hasNonEmptyString(obj, "m1") || hasNonEmptyString(obj, "confirm") || hasNonEmptyString(obj, "pair_id") {
			return true, nil
		}
		return false, nil
	}
	if method == "POST" && strings.HasPrefix(cleanPath, "/v1/devices/") && strings.HasSuffix(cleanPath, "/cmd") {
		name, _ := obj["name"].(string)
		args, _ := obj["args"].(map[string]any)
		if args != nil && hasNonEmptyString(args, "sealed") && onlyAllowedKeys(args, map[string]bool{"sealed": true, "timeout_s": true}) {
			return true, nil
		}
		if allowedKeys, ok := unsealedMetadataCmdKeys[name]; ok {
			if args == nil || onlyAllowedKeys(args, allowedKeys) {
				return true, nil
			}
		}
		return false, nil
	}
	if method == "POST" && strings.HasPrefix(cleanPath, "/v1/devices/") && strings.HasSuffix(cleanPath, "/ask") {
		if hasNonEmptyString(obj, "sealed") && onlyAllowedKeys(obj, map[string]bool{"sealed": true, "timeout_s": true}) {
			return true, nil
		}
		return false, nil
	}
	return false, nil
}

// guardPlaintextRequest is the single outbound choke point before any HTTP request leaves.
// Every request that can carry plaintext user content or legacy pair codes is refused if
// the target device or token is related to any saved private material (intact or orphaned).
func (r *RelayTransport) guardPlaintextRequest(method, path string, rawBody []byte) error {
	cleanPath := strings.SplitN(path, "?", 2)[0]
	var obj map[string]any
	if len(rawBody) > 0 {
		_ = json.Unmarshal(rawBody, &obj)
	}
	exempt, err := isPlaintextExempt(method, cleanPath, obj)
	if err != nil {
		return err
	}
	if exempt {
		return nil
	}
	if r.privateLink != nil {
		return &ResolveError{
			Code:    "private_guard",
			Message: fmt.Sprintf("refusing unsealed %s %s on private link %s-%s", method, cleanPath, r.privateLink.DeviceID, r.privateLink.Kid),
		}
	}
	cfgDir, err := configDir()
	if err != nil {
		return &ResolveError{Code: "private_guard", Message: fmt.Sprintf("refusing unsealed %s %s: cannot inspect private links: %v", method, cleanPath, err)}
	}
	records, err := scanPrivateMaterial(filepath.Join(cfgDir, "links"))
	if err != nil {
		return &ResolveError{Code: "private_guard", Message: fmt.Sprintf("refusing unsealed %s %s: cannot scan private links: %v", method, cleanPath, err)}
	}
	devices := []string{}
	addDev := func(d string) {
		if d == "" {
			return
		}
		for _, existing := range devices {
			if existing == d {
				return
			}
		}
		devices = append(devices, d)
	}
	addDev(r.device)
	addDev(deviceFromRelayPath(cleanPath))
	if obj != nil {
		if bodyDev, ok := obj["device_id"].(string); ok {
			addDev(bodyDev)
		}
	}
	for _, rec := range records {
		if len(devices) == 0 {
			if isRecordRelated(rec, "", r.token, "") {
				return &ResolveError{
					Code:    "private_guard",
					Message: fmt.Sprintf("refusing unsealed %s %s: token matches private material %s", method, cleanPath, rec.stem),
				}
			}
			continue
		}
		for _, dev := range devices {
			if isRecordRelated(rec, dev, r.token, "") {
				return &ResolveError{
					Code:    "private_guard",
					Message: fmt.Sprintf("refusing unsealed %s %s: target matches private material %s", method, cleanPath, rec.stem),
				}
			}
		}
	}
	return nil
}

// Long-poll budget per events request (the relay caps REST at 25 s) and the
// reconnect backoff bounds.
var (
	eventsWait       = 25 * time.Second
	eventsBackoffMin = time.Second
	eventsBackoffMax = 30 * time.Second
)

func NewRelayTransport(base, device, token string, client *http.Client) (*RelayTransport, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("invalid relay URL")
	}
	if device == "" || strings.ContainsAny(device, "/?#\\\x00") || device == "." || device == ".." {
		return nil, fmt.Errorf("relay requires a valid --device ID")
	}
	if strings.ContainsAny(token, "\r\n") {
		return nil, fmt.Errorf("invalid relay token")
	}
	if client == nil {
		client = &http.Client{}
	}
	hc := *client
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &RelayTransport{base: strings.TrimRight(base, "/"), device: device, token: token, http: &hc}, nil
}

func (r *RelayTransport) request(ctx context.Context, method, path string, body any, auth bool) (Result, error) {
	if auth && r.token == "" {
		return nil, fmt.Errorf("relay authentication requires --token, MOLTY_TOKEN, or a paired link")
	}
	var data []byte
	var err error
	if body != nil {
		data, err = json.Marshal(body)
		if err != nil {
			return nil, err
		}
	}
	if err := r.guardPlaintextRequest(method, path, data); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+path, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth {
		req.Header.Set("Authorization", "Bearer "+r.token)
	}
	resp, err := r.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("relay %s: %w", path, err)
	}
	defer resp.Body.Close()
	data, err = io.ReadAll(io.LimitReader(resp.Body, 64*1024+1))
	if err != nil {
		return nil, fmt.Errorf("relay response: %w", err)
	}
	if len(data) > 64*1024 {
		return nil, fmt.Errorf("relay response exceeds 64 KB")
	}
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return nil, &RelayHTTPError{Status: resp.StatusCode, Code: extractJSONErrorCode(data), Body: string(data), auth: true}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &RelayHTTPError{Status: resp.StatusCode, Code: extractJSONErrorCode(data), Body: string(data)}
	}
	out, err := decode(data)
	if err != nil {
		return nil, err
	}
	if fmt.Sprint(out["code"]) == "4401" || fmt.Sprint(out["error"]) == "4401" {
		return nil, &RelayHTTPError{Status: resp.StatusCode, Code: "4401", Body: string(data), auth: true}
	}
	if out["ok"] == false || out["error"] != nil {
		return nil, &RelayHTTPError{Status: resp.StatusCode, Code: extractJSONErrorCode(data), Body: string(data)}
	}
	return out, nil
}
func (r *RelayTransport) command(ctx context.Context, name string, args Result) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if args == nil {
		args = Result{}
	}
	out, err := r.request(ctx, "POST", "/v1/devices/"+url.PathEscape(r.device)+"/cmd", Result{"name": name, "args": args}, true)
	if err != nil {
		return nil, err
	}
	// Accept direct results as well as the device res envelope.
	if value, ok := out["result"].(map[string]any); ok {
		return value, nil
	}
	return out, nil
}
func (r *RelayTransport) Status(ctx context.Context) (Result, error) {
	return r.command(ctx, "status", nil)
}
func (r *RelayTransport) IMU(ctx context.Context) (Result, error) { return r.command(ctx, "imu", nil) }
func (*RelayTransport) Creature(context.Context, string) (Result, error) {
	return nil, fmt.Errorf("creature list/switch is not specified by relay v0; use state")
}

// Events follows this agent's relay inbox (GET /v1/devices/<id>/events,
// long-poll) and emits one JSON object per event ({id,type,ts,data}) until n
// events (n <= 0: until ctx ends). The first request resumes at the relay's
// cursor for this token; later ones pass the last `next`, so a response lost in
// transit is re-read. Network errors, 5xx, 408 and 429 reconnect with
// exponential backoff (1 s .. 30 s); a rejected token or another 4xx returns.
func (r *RelayTransport) Events(ctx context.Context, n int, emit func(json.RawMessage) error) error {
	since := ""
	backoff := eventsBackoffMin
	count := 0
	for {
		if ctx.Err() != nil {
			return nil
		}
		path := fmt.Sprintf("/v1/devices/%s/events?wait_s=%d", url.PathEscape(r.device), int(eventsWait/time.Second))
		if since != "" {
			path += "&since=" + url.QueryEscape(since)
		}
		reqCtx, cancel := context.WithTimeout(ctx, eventsWait+15*time.Second)
		out, err := r.request(reqCtx, "GET", path, nil, true)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			var httpErr *RelayHTTPError
			if errors.Is(err, ErrRelayAuth) || (errors.As(err, &httpErr) && httpErr.Status < 500 && httpErr.Status != 408 && httpErr.Status != 429) {
				return err
			}
			if r.Warn != nil {
				fmt.Fprintf(r.Warn, "molty: events: %v; reconnecting in %s\n", err, backoff)
			}
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil
			case <-timer.C:
			}
			backoff = min(backoff*2, eventsBackoffMax)
			continue
		}
		backoff = eventsBackoffMin
		events, ok := out["events"].([]any)
		if !ok {
			return fmt.Errorf("relay events: response has no events array")
		}
		for _, ev := range events {
			raw, err := json.Marshal(ev)
			if err != nil {
				return err
			}
			if err := emit(raw); err != nil {
				return err
			}
			count++
			if n > 0 && count >= n {
				return nil
			}
		}
		if next, ok := out["next"].(string); ok && next != "" {
			since = next
		}
	}
}
func (r *RelayTransport) State(ctx context.Context, patch Result) (Result, error) {
	if r.privateLink != nil {
		return nil, fmt.Errorf("private_mode: state is disabled on private links")
	}
	return r.command(ctx, "state", patch)
}
func (r *RelayTransport) Mood(ctx context.Context, mood string) (Result, error) {
	if _, err := (MappedMoods{}).Map(mood); err != nil {
		return nil, err
	}
	return r.command(ctx, "mood", Result{"mood": mood})
}
func (r *RelayTransport) Show(ctx context.Context, text string, wpm int) (Result, error) {
	if r.privateLink != nil {
		return r.showPrivate(ctx, text, wpm)
	}
	if err := validateText(text); err != nil {
		return nil, err
	}
	if wpm < 100 || wpm > 800 {
		return nil, fmt.Errorf("wpm must be 100..800")
	}
	return r.command(ctx, "show", Result{"text": text, "wpm": wpm})
}
func (r *RelayTransport) Volume(ctx context.Context, volume int) (Result, error) {
	if volume < 0 || volume > 21 {
		return nil, fmt.Errorf("volume must be 0..21")
	}
	return r.command(ctx, "volume", Result{"volume": volume})
}
func (r *RelayTransport) audio(ctx context.Context, name string, args Result, async bool) (Result, error) {
	// A caller's earlier deadline always wins, including submission time.
	if _, bounded := ctx.Deadline(); !bounded {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 2*time.Minute)
		defer cancel()
	}
	out, err := r.command(ctx, name, args)
	if err != nil {
		return nil, err
	}
	job, ok := out["job"].(string)
	if !ok || job == "" {
		return nil, fmt.Errorf("relay %s did not return a job", name)
	}
	if async {
		return out, nil
	}
	for {
		out, err = r.Wait(ctx, job, 8*time.Second)
		if err != nil {
			return Result{"job": job}, err
		}
		if out["status"] != "pending" {
			return out, nil
		}
	}
}
func (r *RelayTransport) Say(ctx context.Context, opts SayOptions) (Result, error) {
	if opts.WAV != "" {
		return nil, fmt.Errorf("relay say accepts text, not local WAV files")
	}
	if r.privateLink != nil {
		return r.showPrivate(ctx, opts.Text, 300)
	}
	if err := validateText(opts.Text); err != nil {
		return nil, err
	}
	args := Result{"text": opts.Text}
	if opts.Voice != "" {
		args["voice"] = opts.Voice
	}
	return r.audio(ctx, "say", args, opts.Async)
}
func (r *RelayTransport) Listen(ctx context.Context, opts ListenOptions) (Result, error) {
	if r.privateLink != nil {
		return nil, fmt.Errorf("private_mode: listen is disabled on private links")
	}
	if opts.Out != "" || opts.Force {
		return nil, fmt.Errorf("relay listen returns text; --out and --force require HTTP mode")
	}
	// the window is a ceiling: the listen ends when the human finishes
	if opts.DeviceDefault {
		return r.audio(ctx, "listen", Result{}, opts.Async)
	}
	if opts.MS < 0 || opts.MS > 30000 {
		return nil, fmt.Errorf("ms must be 1..30000, or 0 for unlimited")
	}
	return r.audio(ctx, "listen", Result{"ms": opts.MS}, opts.Async)
}

// Wait polls for at most eight seconds. Its own budget expiry is pending;
// cancellation or expiry of the caller's context remains an error.
func (r *RelayTransport) Wait(ctx context.Context, job string, timeout time.Duration) (Result, error) {
	if job == "" || job == "." || job == ".." || strings.ContainsAny(job, "/?#\\\x00") {
		return nil, fmt.Errorf("invalid job ID")
	}
	if timeout < 0 || timeout > 8*time.Second {
		return nil, fmt.Errorf("timeout_s must be 0..8")
	}
	pending := Result{"job": job, "status": "pending"}
	if timeout == 0 {
		return pending, ctx.Err()
	}
	pollCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for {
		remaining, _ := pollCtx.Deadline()
		waitS := (time.Until(remaining) + time.Second - 1) / time.Second
		started := time.Now()
		path := fmt.Sprintf("/v1/jobs/%s?wait_s=%d", url.PathEscape(job), waitS)
		out, err := r.request(pollCtx, "GET", path, nil, true)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if errors.Is(pollCtx.Err(), context.DeadlineExceeded) {
				return pending, nil
			}
			var httpErr *RelayHTTPError
			if !errors.As(err, &httpErr) || httpErr.Status != http.StatusTooManyRequests {
				return nil, err
			}
			out = pending
		}
		status, _ := out["status"].(string)
		switch status {
		case "done", "completed":
			if result, ok := out["result"].(map[string]any); ok {
				return result, nil
			}
			return out, nil
		case "failed", "error", "cancelled":
			return nil, fmt.Errorf("relay job %s: %v", job, out)
		case "pending", "queued", "running":
		default:
			return nil, fmt.Errorf("relay job %s: missing or unknown status %q", job, status)
		}
		timer := time.NewTimer(time.Second - time.Since(started))
		select {
		case <-pollCtx.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return pending, nil
		case <-timer.C:
		}
	}
}
func (r *RelayTransport) Pair(ctx context.Context, code, name string) (Result, error) {
	if !isValidLegacyCode(code) {
		return nil, fmt.Errorf("link code must be 8 characters A-Z or 2-9")
	}
	if strings.TrimSpace(name) == "" {
		return nil, fmt.Errorf("agent name is required")
	}
	if r.Warn != nil {
		fmt.Fprintln(r.Warn, "this Molty is not private")
	}
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	out, err := r.request(ctx, "POST", "/v1/pair", Result{"device_id": r.device, "link_code": code, "agent_name": name, "wait_s": 8}, false)
	for err == nil && out["status"] == "pending" {
		id, _ := out["pair_id"].(string)
		if id == "" {
			return nil, fmt.Errorf("relay pair returned pending without a pickup ID")
		}
		timer := time.NewTimer(time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			return out, fmt.Errorf("pair pickup %s: %w", id, ctx.Err())
		case <-timer.C:
		}
		picked, pickupErr := r.request(ctx, "POST", "/v1/pair", Result{"device_id": r.device, "pair_id": id, "wait_s": 8}, false)
		if pickupErr != nil {
			var httpErr *RelayHTTPError
			if errors.As(pickupErr, &httpErr) && httpErr.Status == http.StatusTooManyRequests {
				continue
			}
			return out, fmt.Errorf("pair pickup %s: %w", id, pickupErr)
		}
		out = picked
	}
	if err != nil {
		return nil, err
	}
	token, _ := out["agent_token"].(string)
	if token == "" || out["device_id"] != r.device {
		return nil, fmt.Errorf("relay pair returned missing token or mismatched device_id")
	}
	return out, nil
}
