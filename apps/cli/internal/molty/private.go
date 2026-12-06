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

// SavePrivateLink atomically saves a verified private link (0600) and its sibling agent token.
func SavePrivateLink(link seal.Link, token, initialSC string, verifiedAt time.Time) error {
	canonical, err := seal.EncodeLink(link)
	if err != nil {
		return err
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return fmt.Errorf("missing agent_token")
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

// ResolvePrivateLink finds a saved private link matching optional deviceID and kid.
func ResolvePrivateLink(deviceID, kid string) (seal.Link, string, bool, error) {
	dir, err := PrivateLinksDir()
	if err != nil {
		return seal.Link{}, "", false, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return seal.Link{}, "", false, nil
		}
		return seal.Link{}, "", false, err
	}
	type item struct {
		link  seal.Link
		token string
	}
	var found []item
	for _, ent := range entries {
		name := ent.Name()
		if ent.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".state.json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		link, err := seal.DecodeLink(raw)
		if err != nil {
			continue
		}
		if deviceID != "" && link.DeviceID != deviceID {
			continue
		}
		if kid != "" && link.Kid != kid {
			continue
		}
		_, tp, _, err := privateLinkPaths(link.DeviceID, link.Kid)
		if err != nil {
			continue
		}
		tokBytes, err := os.ReadFile(tp)
		if err != nil {
			continue
		}
		tok := strings.TrimSpace(string(tokBytes))
		if tok == "" {
			continue
		}
		found = append(found, item{link: link, token: tok})
	}
	if len(found) == 0 {
		return seal.Link{}, "", false, nil
	}
	sort.Slice(found, func(i, j int) bool {
		return found[i].link.PairedAt > found[j].link.PairedAt
	})
	return found[0].link, found[0].token, true, nil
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
		if errors.Is(err, ErrRelayAuth) {
			return req, nil, err
		}
		var httpErr *RelayHTTPError
		if errors.As(err, &httpErr) && strings.Contains(httpErr.Body, "stale_session") {
			r.cachedSC = ""
			r.cachedSCAt = time.Time{}
		}
		return req, nil, fmt.Errorf("outcome_unknown: %w", err)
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
		return nil, fmt.Errorf("outcome_unknown: relay returned no sealed reply for show")
	}
	reply, err := req.AcceptReply("show", sealedReply)
	if err != nil {
		return nil, err
	}
	if !reply.Terminal {
		return nil, fmt.Errorf("bad_seal: expected terminal result for show")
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
	req, out, err := r.sendSealedMutation(ctx, "ask", cmdArgs, Result{"timeout_s": timeoutS})
	if err != nil {
		return nil, err
	}
	immediate := ""
	if resObj, ok := out["result"].(map[string]any); ok {
		immediate, _ = resObj["sealed"].(string)
	}
	if immediate == "" {
		immediate, _ = out["ack_sealed"].(string)
	}
	if immediate != "" {
		reply, err := req.AcceptReply("ask", immediate)
		if err != nil {
			return nil, err
		}
		if reply.Terminal {
			errCode, _ := reply.Opened.Data["error"].(string)
			if errCode == "replay" {
				return nil, fmt.Errorf("replay: Molty took it before; its result was lost")
			}
			return nil, fmt.Errorf("%s", errCode)
		}
	}

	deadline := time.Now().Add(time.Duration(timeoutMS)*time.Millisecond + 15*time.Second)
	since := ""
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		rem := time.Until(deadline)
		waitS := int((rem + time.Second - 1) / time.Second)
		if waitS > 8 {
			waitS = 8
		}
		if waitS < 1 {
			waitS = 1
		}
		path := fmt.Sprintf("/v1/devices/%s/events?wait_s=%d", url.PathEscape(r.device), waitS)
		if since != "" {
			path += "&since=" + url.QueryEscape(since)
		}
		pollCtx, cancel := context.WithTimeout(ctx, time.Duration(waitS+5)*time.Second)
		evOut, evErr := r.request(pollCtx, "GET", path, nil, true)
		cancel()
		if evErr != nil {
			if errors.Is(evErr, ErrRelayAuth) {
				return nil, evErr
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(r.pairPollDelay()):
			}
			continue
		}
		if next, ok := evOut["next"].(string); ok && next != "" {
			since = next
		}
		events, _ := evOut["events"].([]any)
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
			reply, accErr := req.AcceptReply(evName, blob)
			if accErr != nil {
				// Ignore foreign rid, tampered, or non-terminal events; keep waiting for authentic answer.
				continue
			}
			if reply.Accepted && reply.Terminal {
				return Result{
					"ok":      true,
					"private": true,
					"rid":     req.RID,
					"index":   reply.Opened.Data["index"],
					"label":   reply.Opened.Data["label"],
					"reason":  reply.Opened.Data["reason"],
				}, nil
			}
		}
		if len(events) == 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(r.pairPollDelay()):
			}
		}
	}
	return nil, fmt.Errorf("outcome_unknown: timed out waiting for authenticated sealed answer")
}
