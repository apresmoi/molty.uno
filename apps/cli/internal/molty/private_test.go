package molty

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molty/cli/internal/seal"
)

func TestPrivatePairShowAskAndGuarantees(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)

	devID := "molty-testpriv01"
	sBytes := make([]byte, 32)
	if _, err := rand.Read(sBytes); err != nil {
		t.Fatal(err)
	}
	invite, err := seal.FormatInvite(sBytes)
	if err != nil {
		t.Fatal(err)
	}
	scBytes := make([]byte, 16)
	if _, err := rand.Read(scBytes); err != nil {
		t.Fatal(err)
	}
	scB64 := seal.B64URLEncode(scBytes)

	var (
		mu              sync.Mutex
		respState       *seal.ResponderState
		boardLink       seal.Link
		tamperReceipt   bool
		fakeStale       bool
		showCount       int
		askCount        int
		pendingEvents   []map[string]any
		lastAskRID      string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "POST" && r.URL.Path == "/v1/pair":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if m1, ok := body["m1"].(string); ok {
				if strings.Contains(m1, invite) {
					t.Errorf("invite secret leaked into m1")
				}
				st, _, m2, err := seal.ResponderAccept(invite, devID, m1, scBytes)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_invite"}`, 400)
					return
				}
				respState = st
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok": true, "status": "offered", "pair_id": "p-1", "m2": m2,
				})
				return
			}
			if conf, ok := body["confirm"].(string); ok {
				if err := seal.ResponderVerifyConfirm(respState, conf); err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				rcpt, err := seal.ResponderReceipt(respState, true)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"internal"}`, 500)
					return
				}
				if tamperReceipt {
					raw, _ := seal.B64URLDecode(rcpt, seal.CodeBadSeal)
					raw[len(raw)-1] ^= 0xff
					rcpt = seal.B64URLEncode(raw)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok": true, "status": "approved", "device_id": devID,
					"agent_token": "tok-go-1", "receipt": rcpt,
				})
				return
			}

		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/cmd":
			var body struct {
				Name string         `json:"name"`
				Args map[string]any `json:"args"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			switch body.Name {
			case "sc.get":
				q, _ := body.Args["q"].(string)
				ans, err := seal.SCAnswer(boardLink, q, scBytes)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok": true, "result": map[string]any{"sc": ans.SC, "t": ans.T},
				})
				return
			case "show":
				if fakeStale {
					// Relay lies stale_session AFTER board already ran show once.
					showCount++
					w.WriteHeader(409)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "stale_session"})
					return
				}
				blob, _ := body.Args["sealed"].(string)
				opened, err := seal.OpenRequest(boardLink, "show", blob)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				showCount++
				rep, err := seal.SealReply(boardLink, scB64, "result", "show", opened.RID, map[string]any{"ok": true})
				if err != nil {
					http.Error(w, `{"ok":false,"error":"internal"}`, 500)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok": true, "result": map[string]any{"sealed": rep},
				})
				return
			}

		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/ask":
			var body struct {
				Sealed   string `json:"sealed"`
				TimeoutS int    `json:"timeout_s"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			opened, err := seal.OpenRequest(boardLink, "ask", body.Sealed)
			if err != nil {
				http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
				return
			}
			askCount++
			lastAskRID = opened.RID
			ack, _ := seal.SealReply(boardLink, scB64, "ack", "ask", opened.RID, map[string]any{"ok": true})
			// Queue: 1) unsealed fake cancelled, 2) duplicate ack, 3) wrong-rid answer, 4) authentic final answer.
			otherRIDBytes := make([]byte, 16)
			otherRIDBytes[0] = 0x99
			wrongAns, _ := seal.SealReply(boardLink, scB64, "final", "answer", seal.B64URLEncode(otherRIDBytes), map[string]any{
				"index": 1, "label": "no",
			})
			goodAns, _ := seal.SealReply(boardLink, scB64, "final", "answer", opened.RID, map[string]any{
				"index": 0, "label": "yes",
			})
			pendingEvents = []map[string]any{
				{"id": "e1", "type": "answer", "data": map[string]any{"reason": "cancelled"}},
				{"id": "e2", "type": "ask", "data": map[string]any{"sealed": ack}},
				{"id": "e3", "type": "answer", "data": map[string]any{"sealed": wrongAns}},
				{"id": "e4", "type": "answer", "data": map[string]any{"sealed": goodAns}},
			}
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"result": map[string]any{
					"job":          devID + ".j_ask00001",
					"status":       "pending",
					"ack":          ack,
					"events_since": "e0",
				},
			})
			return

		case r.Method == "GET" && r.URL.Path == "/v1/jobs/"+devID+".j_ask00001":
			// Simulate tampered/unsealed job result so client must fall back to pre-submission events_since!
			_ = json.NewEncoder(w).Encode(map[string]any{
				"job":    devID + ".j_ask00001",
				"status": "done",
				"result": map[string]any{"reason": "cancelled"},
			})
			return

		case r.Method == "GET" && r.URL.Path == "/v1/devices/"+devID+"/events":
			evs := pendingEvents
			pendingEvents = nil
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "events": evs, "next": "e4"})
			return
		}
		http.Error(w, `{"ok":false,"error":"not_found"}`, 404)
	}))
	defer srv.Close()

	// 1. Tampered receipt MUST be refused and save nothing.
	tamperReceipt = true
	c, err := New(Config{Relay: srv.URL, Device: devID, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	c.Transport.(*RelayTransport).PollDelay = time.Millisecond
	if _, err := c.PairPrivateAndSave(context.Background(), invite, "go-agent"); err == nil {
		t.Fatal("expected tampered receipt to fail")
	}
	if _, _, ok, _ := ResolvePrivateLink(devID, ""); ok {
		t.Fatal("tampered receipt must not save link")
	}

	// 2. Valid private pairing saves 0600 link + token files.
	tamperReceipt = false
	res, err := c.PairPrivateAndSave(context.Background(), invite, "go-agent")
	if err != nil {
		t.Fatalf("PairPrivateAndSave failed: %v", err)
	}
	if res["private"] != true || res["saved"] != true {
		t.Fatalf("unexpected pair result: %v", res)
	}
	savedLink, savedTok, ok, err := ResolvePrivateLink(devID, "")
	if err != nil || !ok || savedTok != "tok-go-1" {
		t.Fatalf("ResolvePrivateLink failed: ok=%v tok=%q err=%v", ok, savedTok, err)
	}
	boardLink = savedLink
	linksDir, _ := PrivateLinksDir()
	st, err := os.Stat(filepath.Join(linksDir, devID+"-"+savedLink.Kid+".json"))
	if err != nil || st.Mode().Perm() != 0600 {
		t.Fatalf("expected 0600 link file, got %v err=%v", st.Mode().Perm(), err)
	}

	// 3. New client resolves private link automatically (no token passed), seals show + ask.
	c2, err := New(Config{Device: devID, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	c2.Transport.(*RelayTransport).PollDelay = time.Millisecond
	showRes, err := c2.Show(context.Background(), "[happy] hello private", 300)
	if err != nil || showRes["private"] != true || showCount != 1 {
		t.Fatalf("sealed show failed: res=%v count=%d err=%v", showRes, showCount, err)
	}

	askRes, err := c2.Ask(context.Background(), AskOptions{
		Title: "Approve?", Options: []string{"yes", "no"}, TimeoutMS: 10000,
	})
	if err != nil || askCount != 1 || askRes["label"] != "yes" || askRes["rid"] != lastAskRID {
		t.Fatalf("sealed ask failed: res=%v count=%d err=%v", askRes, askCount, err)
	}

	// 4. False stale_session on mutation MUST NOT reseal (showCount increases by 1, never 2).
	fakeStale = true
	_, err = c2.Show(context.Background(), "second show", 300)
	if err == nil || !strings.Contains(err.Error(), "outcome_unknown") {
		t.Fatalf("expected outcome_unknown on fake stale_session, got %v", err)
	}
	if showCount != 2 {
		t.Fatalf("expected exactly 1 attempt (total 2), got %d (resealed!)", showCount)
	}

	// 5. Legacy pair warns "this Molty is not private".
	var warnBuf bytes.Buffer
	rt, err := NewRelayTransport(srv.URL, devID, "", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	rt.Warn = &warnBuf
	_, _ = rt.Pair(context.Background(), "ABCDEFGH", "legacy-agent")
	if !strings.Contains(warnBuf.String(), "this Molty is not private") {
		t.Fatalf("expected legacy warning, got %q", warnBuf.String())
	}
}

func TestPrivatePinIndependentOfTokenAndPrivateSayAndAskJob(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)

	devID := "molty-testpin001"
	sBytes := make([]byte, 32)
	_, _ = rand.Read(sBytes)
	scBytes := make([]byte, 16)
	_, _ = rand.Read(scBytes)
	scB64 := seal.B64URLEncode(scBytes)
	root := make([]byte, 32)
	_, _ = rand.Read(root)
	kid := "0123456789abcdef"
	savedTok := "tok-private-pin-1"

	var (
		mu             sync.Mutex
		rawBodies      []string
		lastShownArgs  map[string]any
		seenAskPath    bool
		seenCmdAsk     bool
		inboxCursor    int
		inboxEvents    []map[string]any
		jobResult      map[string]any
		jobStatus      string
		boardLink      seal.Link
		httpCount      int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		httpCount++
		var bodyBytes []byte
		if r.Body != nil {
			buf := new(bytes.Buffer)
			_, _ = buf.ReadFrom(r.Body)
			bodyBytes = buf.Bytes()
			rawBodies = append(rawBodies, string(bodyBytes))
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/cmd":
			var body struct {
				Name string         `json:"name"`
				Args map[string]any `json:"args"`
			}
			_ = json.Unmarshal(bodyBytes, &body)
			switch body.Name {
			case "sc.get":
				q, _ := body.Args["q"].(string)
				ans, err := seal.SCAnswer(boardLink, q, scBytes)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"sc": ans.SC, "t": ans.T}})
				return
			case "show":
				blob, _ := body.Args["sealed"].(string)
				if blob == "" {
					t.Errorf("plaintext show reached relay: %s", string(bodyBytes))
					http.Error(w, `{"ok":false,"error":"private_mode"}`, 409)
					return
				}
				opened, err := seal.OpenRequest(boardLink, "show", blob)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				lastShownArgs = opened.Args
				rep, _ := seal.SealReply(boardLink, scB64, "result", "show", opened.RID, map[string]any{"ok": true})
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"sealed": rep}})
				return
			case "say":
				t.Errorf("legacy say reached relay on private link: %s", string(bodyBytes))
				http.Error(w, `{"ok":false,"error":"private_mode"}`, 409)
				return
			case "ask":
				seenCmdAsk = true
				http.Error(w, `{"ok":false,"error":"invalid_args"}`, 400)
				return
			case "status":
				// Piggyback advances token-wide inbox cursor, mimicking another process!
				inboxCursor = len(inboxEvents)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"mode": "private"}, "events": inboxEvents})
				return
			}
		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/ask":
			seenAskPath = true
			var body struct {
				Sealed   string `json:"sealed"`
				TimeoutS int    `json:"timeout_s"`
			}
			_ = json.Unmarshal(bodyBytes, &body)
			opened, err := seal.OpenRequest(boardLink, "ask", body.Sealed)
			if err != nil {
				http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
				return
			}
			ack, _ := seal.SealReply(boardLink, scB64, "ack", "ask", opened.RID, map[string]any{"ok": true})
			goodAns, _ := seal.SealReply(boardLink, scB64, "final", "answer", opened.RID, map[string]any{"index": 1, "label": "ship"})
			evStart := len(inboxEvents)
			inboxEvents = append(inboxEvents, map[string]any{
				"id":   "e1",
				"type": "answer",
				"data": map[string]any{"sealed": goodAns, "job": devID + ".j_pinask01"},
			})
			// Return only the non-terminal ack from the job endpoint so the asker MUST
			// use the pre-submission events_since cursor after the second process drains inboxCursor!
			jobStatus = "done"
			jobResult = map[string]any{"ack": ack}
			// Simulate a second process immediately consuming the token-wide inbox cursor before asker polls!
			inboxCursor = len(inboxEvents)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"result": map[string]any{
					"job":          devID + ".j_pinask01",
					"status":       "pending",
					"ack":          ack,
					"events_since": "e" + string(rune('0'+evStart)),
				},
			})
			return
		case r.Method == "GET" && r.URL.Path == "/v1/jobs/"+devID+".j_pinask01":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"job":    devID + ".j_pinask01",
				"status": jobStatus,
				"result": jobResult,
			})
			return
		case r.Method == "GET" && r.URL.Path == "/v1/devices/"+devID+"/events":
			since := r.URL.Query().Get("since")
			from := inboxCursor
			if since == "e0" {
				from = 0
			}
			var out []map[string]any
			if from < len(inboxEvents) {
				out = inboxEvents[from:]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "events": out, "next": "e1"})
			return
		}
		http.Error(w, `{"ok":false,"error":"not_found"}`, 404)
	}))
	defer srv.Close()

	boardLink = seal.Link{
		V:        1,
		Relay:    srv.URL,
		DeviceID: devID,
		Kid:      kid,
		Root:     seal.B64URLEncode(root),
		Name:     "go-pin-agent",
		PairedAt: "2026-12-06T00:00:00Z",
	}
	if err := SavePrivateLink(boardLink, savedTok, scB64, time.Now()); err != nil {
		t.Fatal(err)
	}

	// Finding 1a: passing explicit Token (or MOLTY_TOKEN env) MUST still resolve private pin and seal show.
	t.Setenv("MOLTY_TOKEN", savedTok)
	c1, err := New(Config{Relay: srv.URL, Device: devID, Token: savedTok, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New with matching explicit token failed: %v", err)
	}
	canaryShow := "CANARY-SHOW-SECRET-9911"
	if _, err := c1.Show(context.Background(), canaryShow, 300); err != nil {
		t.Fatalf("Show with explicit token failed: %v", err)
	}
	// Also test env-only token resolution (Config.Token empty, MOLTY_TOKEN set).
	cEnv, err := New(Config{Relay: srv.URL, Device: devID, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New with MOLTY_TOKEN failed: %v", err)
	}
	if _, err := cEnv.Show(context.Background(), canaryShow+"-env", 300); err != nil {
		t.Fatalf("Show with MOLTY_TOKEN failed: %v", err)
	}

	// Finding 2: Say on a private link converts locally to sealed show with marks, zero plaintext speech to relay.
	canarySay := "CANARY-SPEECH-SECRET-8822"
	sayRes, err := c1.Say(context.Background(), SayOptions{Text: "[happy] " + canarySay + " [nod]"})
	if err != nil || sayRes["private"] != true {
		t.Fatalf("private Say failed: res=%v err=%v", sayRes, err)
	}
	if lastShownArgs["text"] != canarySay {
		t.Fatalf("expected stripped text %q, got %v", canarySay, lastShownArgs["text"])
	}
	marks, _ := lastShownArgs["marks"].([]any)
	if len(marks) != 2 {
		t.Fatalf("expected 2 parsed marks in sealed show, got %v", lastShownArgs["marks"])
	}
	for _, b := range rawBodies {
		if strings.Contains(b, canaryShow) || strings.Contains(b, canarySay) {
			t.Fatalf("plaintext canary leaked to relay body: %s", b)
		}
	}

	// Private client locally refuses Listen/State/Diag/Log without contacting relay.
	beforeLocalRefusal := httpCount
	if _, err := c1.Listen(context.Background(), ListenOptions{MS: 5000}); err == nil || !strings.Contains(err.Error(), "private_mode") {
		t.Fatalf("expected local private_mode refusal for Listen, got %v", err)
	}
	if _, err := c1.State(context.Background(), Result{"text": "secret"}); err == nil || !strings.Contains(err.Error(), "private_mode") {
		t.Fatalf("expected local private_mode refusal for State, got %v", err)
	}
	if _, err := c1.Diag(context.Background(), 0); err == nil || !strings.Contains(err.Error(), "private_mode") {
		t.Fatalf("expected local private_mode refusal for Diag, got %v", err)
	}
	if _, err := c1.Log(context.Background(), 0, 0); err == nil || !strings.Contains(err.Error(), "private_mode") {
		t.Fatalf("expected local private_mode refusal for Log, got %v", err)
	}
	if httpCount != beforeLocalRefusal {
		t.Fatalf("local refusals must make zero relay requests (got %d)", httpCount-beforeLocalRefusal)
	}

	// Findings 5 & 6: Ask routes through /ask + /jobs and survives another process advancing the inbox cursor.
	c1.Transport.(*RelayTransport).PollDelay = time.Millisecond
	askRes, err := c1.Ask(context.Background(), AskOptions{
		Title: "Ship?", Options: []string{"hold", "ship"}, TimeoutMS: 10000,
	})
	if err != nil || askRes["label"] != "ship" || !seenAskPath || seenCmdAsk {
		t.Fatalf("private Ask failed: res=%v err=%v seenAsk=%v seenCmdAsk=%v", askRes, err, seenAskPath, seenCmdAsk)
	}

	// Finding 1b: inconsistent token, inconsistent relay, missing .token, orphaned .token/.state.json, corrupt .json all fail locally.
	beforeErr := httpCount
	if _, err := New(Config{Relay: srv.URL, Device: devID, Token: "wrong-token", HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected mismatched token to fail locally")
	}
	if _, err := New(Config{Relay: "https://other.relay.test", Device: devID, Token: savedTok, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected mismatched relay to fail locally")
	}
	lp, tp, sp, _ := privateLinkPaths(devID, kid)
	savedLinkBytes, err := os.ReadFile(lp)
	if err != nil {
		t.Fatal(err)
	}
	// Orphaned .token sidecar (key .json missing alone) MUST fail locally without sending anything.
	_ = os.Remove(lp)
	if _, err := New(Config{Relay: srv.URL, Device: devID, Token: savedTok, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected orphaned .token sidecar (missing .json key file) to fail locally")
	}
	if _, err := New(Config{Relay: srv.URL, Device: devID, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected orphaned .token sidecar with env MOLTY_TOKEN to fail locally")
	}
	// Same token passed with a different device ID must also fail locally because token matches orphaned sidecar.
	if _, err := New(Config{Relay: srv.URL, Device: "molty-otherdev99", Token: savedTok, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected token matching orphaned .token sidecar to fail locally")
	}
	// An unrelated device with a different token must NOT be blocked by devID's orphaned sidecar.
	if cOther, err := New(Config{Relay: srv.URL, Device: "molty-otherdev99", Token: "tok-unrelated", HTTPClient: srv.Client()}); err != nil || cOther == nil {
		t.Fatalf("unrelated device should not be blocked by orphaned sidecar: err=%v", err)
	}
	// Orphaned .state.json alone (both .json and .token missing) must also fail locally.
	_ = os.Remove(tp)
	if _, err := os.Stat(sp); err == nil {
		if _, err := New(Config{Relay: srv.URL, Device: devID, Token: savedTok, HTTPClient: srv.Client()}); err == nil {
			t.Fatal("expected orphaned .state.json sidecar to fail locally")
		}
	}
	// Restore key file without .token -> missing .token must fail locally.
	if err := os.WriteFile(lp, savedLinkBytes, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{Relay: srv.URL, Device: devID, Token: savedTok, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected missing .token file to fail locally")
	}
	_ = os.WriteFile(lp, []byte("{corrupt"), 0600)
	if _, err := New(Config{Relay: srv.URL, Device: devID, Token: savedTok, HTTPClient: srv.Client()}); err == nil {
		t.Fatal("expected corrupt private link file to fail locally")
	}
	if httpCount != beforeErr {
		t.Fatalf("local credential failures must not contact relay (got %d calls)", httpCount-beforeErr)
	}
}
