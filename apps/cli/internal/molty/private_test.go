package molty

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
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

	devID := "molty-testpriv22"
	privTok := devID + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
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
					"agent_token": privTok, "receipt": rcpt,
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
	if err != nil || !ok || savedTok != privTok {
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

	// 5. Legacy pair warns "this Molty is not private" on a legacy device,
	//    and is refused at the choke point for a device with private material.
	var warnBuf bytes.Buffer
	rtLeg, err := NewRelayTransport(srv.URL, "molty-testleg222", "", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	rtLeg.Warn = &warnBuf
	_, _ = rtLeg.Pair(context.Background(), "ABCDEFGH", "legacy-agent")
	if !strings.Contains(warnBuf.String(), "this Molty is not private") {
		t.Fatalf("expected legacy warning, got %q", warnBuf.String())
	}
	rtPrivDev, err := NewRelayTransport(srv.URL, devID, "", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rtPrivDev.Pair(context.Background(), "ABCDEFGH", "legacy-agent"); err == nil {
		t.Fatal("expected choke point to refuse legacy pair for privately paired device")
	} else {
		var re *ResolveError
		if !errors.As(err, &re) || re.Code != "private_guard" {
			t.Fatalf("expected private_guard error, got %v", err)
		}
	}
}

func TestPrivatePinIndependentOfTokenAndPrivateSayAndAskJob(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)

	devID := "molty-testpin222"
	sBytes := make([]byte, 32)
	_, _ = rand.Read(sBytes)
	scBytes := make([]byte, 16)
	_, _ = rand.Read(scBytes)
	scB64 := seal.B64URLEncode(scBytes)
	root := make([]byte, 32)
	_, _ = rand.Read(root)
	kid := "0123456789abcdef"
	savedTok := devID + ".BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"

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
	if _, err := New(Config{Relay: srv.URL, Device: devID, Token: devID + ".ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ", HTTPClient: srv.Client()}); err == nil {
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
	if cOther, err := New(Config{Relay: srv.URL, Device: "molty-otherdev99", Token: "molty-otherdev99.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", HTTPClient: srv.Client()}); err != nil || cOther == nil {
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

func repoRootFromMoltyPkg(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "tools", "e2e-fixture", "resolver-cases.json")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("could not locate repo root containing tools/e2e-fixture/resolver-cases.json")
		}
		dir = parent
	}
}

func TestResolverSharedTable(t *testing.T) {
	type fixtureLink struct {
		Relay  string `json:"relay"`
		Device string `json:"device_id"`
		Token  string `json:"agent_token"`
	}
	type fixturePrivateFile struct {
		Stem    string         `json:"stem"`
		Link    *seal.Link     `json:"link"`
		RawLink string         `json:"raw_link"`
		Token   string         `json:"token"`
		State   map[string]any `json:"state"`
	}
	type fixtureExpect struct {
		OK        bool   `json:"ok"`
		Mode      string `json:"mode"`
		Relay     string `json:"relay"`
		Device    string `json:"device"`
		Token     string `json:"token"`
		Kid       string `json:"kid"`
		ErrorCode string `json:"error_code"`
	}
	type fixtureCase struct {
		Name         string               `json:"name"`
		LegacyLink   *fixtureLink         `json:"legacy_link"`
		PrivateFiles []fixturePrivateFile `json:"private_files"`
		Env          map[string]string    `json:"env"`
		Flags        struct {
			Relay  string `json:"relay"`
			Device string `json:"device"`
			Token  string `json:"token"`
			Kid    string `json:"kid"`
		} `json:"flags"`
		Expect fixtureExpect `json:"expect"`
	}
	type fixtureDoc struct {
		Version int           `json:"version"`
		Cases   []fixtureCase `json:"cases"`
	}

	raw, err := os.ReadFile(filepath.Join(repoRootFromMoltyPkg(t), "tools", "e2e-fixture", "resolver-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc fixtureDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Cases) == 0 {
		t.Fatal("resolver-cases.json has no cases")
	}

	for _, tc := range doc.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			cfgDir := t.TempDir()
			if tc.LegacyLink != nil {
				data, err := json.Marshal(tc.LegacyLink)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(cfgDir, "link.json"), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if len(tc.PrivateFiles) > 0 {
				lDir := filepath.Join(cfgDir, "links")
				if err := os.MkdirAll(lDir, 0700); err != nil {
					t.Fatal(err)
				}
				for _, pf := range tc.PrivateFiles {
					if pf.Link != nil {
						enc, err := seal.EncodeLink(*pf.Link)
						if err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(filepath.Join(lDir, pf.Stem+".json"), append(enc, '\n'), 0600); err != nil {
							t.Fatal(err)
						}
					} else if pf.RawLink != "" {
						if err := os.WriteFile(filepath.Join(lDir, pf.Stem+".json"), []byte(pf.RawLink), 0600); err != nil {
							t.Fatal(err)
						}
					}
					if pf.Token != "" {
						if err := os.WriteFile(filepath.Join(lDir, pf.Stem+".token"), []byte(pf.Token+"\n"), 0600); err != nil {
							t.Fatal(err)
						}
					}
					if pf.State != nil {
						st, err := json.Marshal(pf.State)
						if err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(filepath.Join(lDir, pf.Stem+".state.json"), st, 0600); err != nil {
							t.Fatal(err)
						}
					}
				}
			}

			t.Setenv("MOLTY_CONFIG_DIR", cfgDir)
			for _, k := range []string{"MOLTY_RELAY", "MOLTY_DEVICE", "MOLTY_TOKEN", "MOLTY_KID"} {
				t.Setenv(k, tc.Env[k])
			}

			got, err := resolveConfig(Config{
				Relay:  tc.Flags.Relay,
				Device: tc.Flags.Device,
				Token:  tc.Flags.Token,
				Kid:    tc.Flags.Kid,
			})
			if !tc.Expect.OK {
				if err == nil {
					t.Fatalf("expected error %q, got resolved config %+v", tc.Expect.ErrorCode, got)
				}
				var re *ResolveError
				if !errors.As(err, &re) {
					t.Fatalf("expected *ResolveError(%q), got %T: %v", tc.Expect.ErrorCode, err, err)
				}
				if re.Code != tc.Expect.ErrorCode {
					t.Fatalf("error code = %q, want %q (err=%v)", re.Code, tc.Expect.ErrorCode, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			wantPrivate := tc.Expect.Mode == "private"
			if (got.PrivateLink != nil) != wantPrivate {
				t.Fatalf("private = %v, want %v (cfg=%+v)", got.PrivateLink != nil, wantPrivate, got)
			}
			if got.Relay != tc.Expect.Relay || got.Device != tc.Expect.Device || got.Token != tc.Expect.Token || got.Kid != tc.Expect.Kid {
				t.Fatalf("got (relay=%q device=%q token=%q kid=%q), want (relay=%q device=%q token=%q kid=%q)",
					got.Relay, got.Device, got.Token, got.Kid,
					tc.Expect.Relay, tc.Expect.Device, tc.Expect.Token, tc.Expect.Kid)
			}
		})
	}
}

func TestPlaintextChokePointBypassingResolver(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)
	for _, k := range []string{"MOLTY_RELAY", "MOLTY_DEVICE", "MOLTY_TOKEN", "MOLTY_KID"} {
		t.Setenv(k, "")
	}

	privDev := "molty-priv222222"
	otherDev := "molty-other22222"
	privKid := "0123456789abcdef"
	privTok := privDev + ".DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
	otherTok := otherDev + ".EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE"
	root := make([]byte, 32)
	for i := range root {
		root[i] = byte(i + 1)
	}

	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"result":{"accepted":true,"job":"j1"}}`))
	}))
	defer srv.Close()

	link := seal.Link{
		V:        1,
		Relay:    srv.URL,
		DeviceID: privDev,
		Kid:      privKid,
		Root:     seal.B64URLEncode(root),
		Name:     "choke-agent",
		PairedAt: "2026-12-06T00:00:00Z",
	}
	if err := SavePrivateLink(link, privTok, "", time.Now()); err != nil {
		t.Fatal(err)
	}

	assertGuardBlocksAll := func(t *testing.T, label, device, token string) {
		t.Helper()
		// Bypass resolveConfig / New completely by constructing RelayTransport directly.
		rt, err := NewRelayTransport(srv.URL, device, token, srv.Client())
		if err != nil {
			t.Fatal(err)
		}
		before := calls
		ops := []struct {
			name string
			run  func() error
		}{
			{"legacy show", func() error { _, err := rt.Show(context.Background(), "secret plaintext", 300); return err }},
			{"legacy say", func() error { _, err := rt.Say(context.Background(), SayOptions{Text: "secret speech"}); return err }},
			{"legacy ask", func() error {
				_, err := rt.Ask(context.Background(), AskOptions{Title: "Secret?", Options: []string{"yes", "no"}, TimeoutMS: 10000})
				return err
			}},
			{"legacy state", func() error { _, err := rt.State(context.Background(), Result{"text": "secret"}); return err }},
			{"plaintext notes", func() error {
				_, err := rt.request(context.Background(), "PUT", "/v1/notes", Result{"key": "k", "value": "secret"}, true)
				return err
			}},
			{"legacy pair code", func() error { _, err := rt.Pair(context.Background(), "ABCDEFG2", "legacy"); return err }},
		}
		for _, op := range ops {
			err := op.run()
			var re *ResolveError
			if err == nil || !errors.As(err, &re) || re.Code != "private_guard" {
				t.Fatalf("%s / %s: expected private_guard refusal, got %v", label, op.name, err)
			}
		}
		if calls != before {
			t.Fatalf("%s: guard leaked %d HTTP calls to relay", label, calls-before)
		}
	}

	// 1. Intact private link: matching device (even with wrong token) is blocked.
	assertGuardBlocksAll(t, "intact-same-device", privDev, otherTok)
	// 2. Intact private link: matching token on a DIFFERENT device (P0 bypass) is blocked.
	assertGuardBlocksAll(t, "intact-conflicting-device-same-token", otherDev, privTok)

	// 3. Unrelated device + unrelated token is NOT blocked by privDev's intact link.
	rtOther, err := NewRelayTransport(srv.URL, otherDev, otherTok, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rtOther.Show(context.Background(), "unrelated ok", 300); err != nil {
		t.Fatalf("unrelated device/token should not be blocked: %v", err)
	}

	// 4. Orphaned .token sidecar (key .json removed): still blocks both same device and same token on other device!
	lp, tp, _, _ := privateLinkPaths(privDev, privKid)
	if err := os.Remove(lp); err != nil {
		t.Fatal(err)
	}
	assertGuardBlocksAll(t, "orphan-token-same-device", privDev, otherTok)
	assertGuardBlocksAll(t, "orphan-token-other-device", otherDev, privTok)

	// 5. Orphaned .state.json alone: still blocks same device, never blocks unrelated device.
	_ = os.Remove(tp)
	savePrivateLinkState(privDev, privKid, "AQEBAQEBAQEBAQEBAQEBAQ", time.Now())
	assertGuardBlocksAll(t, "orphan-state-same-device", privDev, otherTok)
	if _, err := rtOther.Show(context.Background(), "still unrelated ok", 300); err != nil {
		t.Fatalf("unrelated device should not be blocked by orphan state: %v", err)
	}

	// 6. Malformed legacy pair code (including a pasted mi1. invite) makes zero HTTP calls.
	beforeBadCode := calls
	for _, bad := range []string{"mi1.AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", "abcdefgh", "ABCD0123", "SHORT", "TOOLONG99"} {
		if _, err := rtOther.Pair(context.Background(), bad, "legacy"); err == nil {
			t.Fatalf("expected malformed legacy code %q to fail", bad)
		}
	}
	if calls != beforeBadCode {
		t.Fatalf("malformed legacy pair codes made %d HTTP calls", calls-beforeBadCode)
	}
}

func TestSealedMutationPostSubmissionOutcomeUnknownAndPreSubmissionOrdinary(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)
	for _, k := range []string{"MOLTY_RELAY", "MOLTY_DEVICE", "MOLTY_TOKEN", "MOLTY_KID"} {
		t.Setenv(k, "")
	}

	devID := "molty-uncert2222"
	kid := "fedcba9876543210"
	tok := devID + ".FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF"
	root := make([]byte, 32)
	scBytes := make([]byte, 16)
	for i := range root {
		root[i] = byte(i + 11)
	}
	for i := range scBytes {
		scBytes[i] = byte(i + 21)
	}

	var (
		mu             sync.Mutex
		scErrStatus    int
		scErrBody      string
		cmdErrStatus   int
		cmdErrBody     string
		askErrStatus   int
		askErrBody     string
		jobErrStatus   int
		jobErrBody     string
		boardLink      seal.Link
		submitAttempts int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/cmd":
			var body struct {
				Name string         `json:"name"`
				Args map[string]any `json:"args"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Name == "sc.get" {
				if scErrStatus != 0 {
					w.WriteHeader(scErrStatus)
					_, _ = w.Write([]byte(scErrBody))
					return
				}
				q, _ := body.Args["q"].(string)
				ans, err := seal.SCAnswer(boardLink, q, scBytes)
				if err != nil {
					http.Error(w, `{"ok":false,"error":"bad_seal"}`, 400)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"sc": ans.SC, "t": ans.T}})
				return
			}
			if body.Name == "show" {
				submitAttempts++
				w.WriteHeader(cmdErrStatus)
				_, _ = w.Write([]byte(cmdErrBody))
				return
			}
		case r.Method == "POST" && r.URL.Path == "/v1/devices/"+devID+"/ask":
			submitAttempts++
			if askErrStatus != 0 {
				w.WriteHeader(askErrStatus)
				_, _ = w.Write([]byte(askErrBody))
				return
			}
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":     true,
				"result": map[string]any{"job": devID + ".j_authfail", "status": "pending", "events_since": "e0"},
			})
			return
		case r.Method == "GET" && r.URL.Path == "/v1/jobs/"+devID+".j_authfail":
			w.WriteHeader(jobErrStatus)
			_, _ = w.Write([]byte(jobErrBody))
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
		Name:     "uncertain-agent",
		PairedAt: "2026-12-06T00:00:00Z",
	}
	if err := SavePrivateLink(boardLink, tok, "", time.Now()); err != nil {
		t.Fatal(err)
	}

	c, err := New(Config{Device: devID, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	rt := c.Transport.(*RelayTransport)
	rt.PollDelay = time.Millisecond

	// Pre-submission error on sc.get (before mutation is submitted) MUST stay ordinary (NOT outcome_unknown).
	scErrStatus = 503
	scErrBody = `{"ok":false,"error":"offline","message":"device disconnected"}`
	_, err = c.Show(context.Background(), "pre-submit show", 300)
	if err == nil || errors.Is(err, ErrOutcomeUnknown) || !strings.Contains(err.Error(), "offline") {
		t.Fatalf("expected ordinary offline error before submission, got %v", err)
	}
	_, err = c.Ask(context.Background(), AskOptions{Title: "Pre?", Options: []string{"a", "b"}, TimeoutMS: 10000})
	if err == nil || errors.Is(err, ErrOutcomeUnknown) || !strings.Contains(err.Error(), "offline") {
		t.Fatalf("expected ordinary offline error before ask submission, got %v", err)
	}
	if submitAttempts != 0 {
		t.Fatalf("expected 0 mutation submissions while sc.get failed, got %d", submitAttempts)
	}

	// Now allow sc.get to succeed so show and ask actually submit.
	scErrStatus = 0
	for _, tc := range []struct {
		name     string
		status   int
		body     string
		wantCode string
	}{
		{"offline", 503, `{"ok":false,"error":"offline"}`, "offline"},
		{"device_offline", 503, `{"ok":false,"error":"device_offline"}`, "device_offline"},
		{"busy", 409, `{"ok":false,"error":"busy"}`, "busy"},
		{"unauthorized", 401, `{"ok":false,"error":"unauthorized"}`, "unauthorized"},
	} {
		t.Run("show_"+tc.name, func(t *testing.T) {
			cmdErrStatus = tc.status
			cmdErrBody = tc.body
			_, err := c.Show(context.Background(), "post-submit show", 300)
			if err == nil || !errors.Is(err, ErrOutcomeUnknown) {
				t.Fatalf("expected ErrOutcomeUnknown for show %s, got %v", tc.name, err)
			}
			var oe *OutcomeUnknownError
			if !errors.As(err, &oe) || oe.RelayCode != tc.wantCode {
				t.Fatalf("expected RelayCode %q, got oe=%+v err=%v", tc.wantCode, oe, err)
			}
		})
		t.Run("ask_"+tc.name, func(t *testing.T) {
			askErrStatus = tc.status
			askErrBody = tc.body
			_, err := c.Ask(context.Background(), AskOptions{Title: "Post?", Options: []string{"a", "b"}, TimeoutMS: 10000})
			if err == nil || !errors.Is(err, ErrOutcomeUnknown) {
				t.Fatalf("expected ErrOutcomeUnknown for ask %s, got %v", tc.name, err)
			}
			var oe *OutcomeUnknownError
			if !errors.As(err, &oe) || oe.RelayCode != tc.wantCode {
				t.Fatalf("expected RelayCode %q, got oe=%+v err=%v", tc.wantCode, oe, err)
			}
		})
	}

	// Polling 401 after ask submission ALSO returns ErrOutcomeUnknown (not bare ErrRelayAuth).
	askErrStatus = 0
	jobErrStatus = 401
	jobErrBody = `{"ok":false,"error":"unauthorized"}`
	_, err = c.Ask(context.Background(), AskOptions{Title: "Poll?", Options: []string{"a", "b"}, TimeoutMS: 10000})
	if err == nil || !errors.Is(err, ErrOutcomeUnknown) {
		t.Fatalf("expected ErrOutcomeUnknown on post-submission poll 401, got %v", err)
	}
	var oe *OutcomeUnknownError
	if !errors.As(err, &oe) || oe.RelayCode != "unauthorized" {
		t.Fatalf("expected RelayCode unauthorized, got oe=%+v err=%v", oe, err)
	}
}

func TestStrictSelectorRefusalZeroSends(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)
	for _, k := range []string{"MOLTY_RELAY", "MOLTY_DEVICE", "MOLTY_TOKEN", "MOLTY_KID"} {
		t.Setenv(k, "")
	}

	privDev := "molty-aaaa2222bb"
	otherDev := "molty-cccc3333dd"
	privKid := "0123456789abcdef"
	privTok := privDev + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	otherTok := otherDev + ".BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
	root := make([]byte, 32)
	for i := range root {
		root[i] = byte(i + 5)
	}

	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
	}))
	defer srv.Close()

	link := seal.Link{
		V:        1,
		Relay:    srv.URL,
		DeviceID: privDev,
		Kid:      privKid,
		Root:     seal.B64URLEncode(root),
		Name:     "strict-agent",
		PairedAt: "2026-12-06T00:00:00Z",
	}
	if err := SavePrivateLink(link, privTok, "", time.Now()); err != nil {
		t.Fatal(err)
	}

	badConfigs := []struct {
		name string
		cfg  Config
	}{
		{"token_trailing_space_stale_device", Config{Relay: srv.URL, Device: otherDev, Token: privTok + " "}},
		{"token_leading_space", Config{Relay: srv.URL, Device: otherDev, Token: " " + privTok}},
		{"token_upper_prefix", Config{Relay: srv.URL, Device: otherDev, Token: "MOLTY-aaaa2222bb.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}},
		{"device_trailing_space", Config{Relay: srv.URL, Device: privDev + " ", Token: otherTok}},
		{"device_uppercase", Config{Relay: srv.URL, Device: "molty-AAAA2222BB", Token: otherTok}},
		{"device_invalid_char", Config{Relay: srv.URL, Device: "molty-aaaa1111bb", Token: otherTok}},
		{"kid_trailing_space", Config{Relay: srv.URL, Device: privDev, Kid: privKid + " "}},
		{"kid_uppercase", Config{Relay: srv.URL, Device: privDev, Kid: "0123456789ABCDEF"}},
		{"relay_trailing_space", Config{Relay: srv.URL + " ", Device: privDev}},
		{"relay_with_path", Config{Relay: srv.URL + "/v1", Device: privDev}},
	}
	for _, tc := range badConfigs {
		t.Run("New_"+tc.name, func(t *testing.T) {
			tc.cfg.HTTPClient = srv.Client()
			if _, err := New(tc.cfg); err == nil {
				t.Fatalf("expected invalid_args error for %s", tc.name)
			} else {
				var re *ResolveError
				if !errors.As(err, &re) || re.Code != "invalid_args" {
					t.Fatalf("expected ResolveError(invalid_args), got %v", err)
				}
			}
		})
	}

	// Direct transport constructor must also reject malformed selectors.
	if _, err := NewRelayTransport(srv.URL, privDev+" ", otherTok, srv.Client()); err == nil {
		t.Fatal("NewRelayTransport accepted device with trailing space")
	}
	if _, err := NewRelayTransport(srv.URL, "MOLTY-aaaa2222bb", otherTok, srv.Client()); err == nil {
		t.Fatal("NewRelayTransport accepted uppercase device")
	}
	if _, err := NewRelayTransport(srv.URL, otherDev, privTok+" ", srv.Client()); err == nil {
		t.Fatal("NewRelayTransport accepted token with trailing space")
	}
	if _, err := NewRelayTransport(srv.URL+" ", otherDev, otherTok, srv.Client()); err == nil {
		t.Fatal("NewRelayTransport accepted relay with trailing space")
	}
	if calls != 0 {
		t.Fatalf("malformed selectors leaked %d HTTP calls", calls)
	}
}

func TestStrictGuardExemptionValidation(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)
	for _, k := range []string{"MOLTY_RELAY", "MOLTY_DEVICE", "MOLTY_TOKEN", "MOLTY_KID"} {
		t.Setenv(k, "")
	}

	privDev := "molty-aaaa2222bb"
	privKid := "0123456789abcdef"
	privTok := privDev + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	root := make([]byte, 32)
	for i := range root {
		root[i] = byte(i + 7)
	}

	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
	}))
	defer srv.Close()

	link := seal.Link{
		V:        1,
		Relay:    srv.URL,
		DeviceID: privDev,
		Kid:      privKid,
		Root:     seal.B64URLEncode(root),
		Name:     "strict-exemption",
		PairedAt: "2026-12-06T00:00:00Z",
	}
	if err := SavePrivateLink(link, privTok, "", time.Now()); err != nil {
		t.Fatal(err)
	}

	rt, err := NewRelayTransport(srv.URL, privDev, privTok, srv.Client())
	if err != nil {
		t.Fatal(err)
	}

	// Malformed envelopes / undeclared content MUST NOT be exempt (refused with private_guard, 0 HTTP calls).
	blocked := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"cmd_sealed_extra_top_field", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "show", "args": Result{"sealed": "AQIDBAUG"}, "leak": "secret"}},
		{"cmd_sealed_unknown_cmd", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "secret_cmd", "args": Result{"sealed": "AQIDBAUG"}}},
		{"cmd_sealed_non_b64", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "show", "args": Result{"sealed": "secret text!"}}},
		{"cmd_sealed_show_timeout_s", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "show", "args": Result{"sealed": "AQIDBAUG", "timeout_s": 30}}},
		{"ask_sealed_extra_top_field", "POST", "/v1/devices/" + privDev + "/ask", Result{"sealed": "AQIDBAUG", "title": "secret"}},
		{"ask_sealed_string_timeout", "POST", "/v1/devices/" + privDev + "/ask", Result{"sealed": "AQIDBAUG", "timeout_s": "secret"}},
		{"ask_sealed_oob_timeout", "POST", "/v1/devices/" + privDev + "/ask", Result{"sealed": "AQIDBAUG", "timeout_s": 999}},
		{"mood_arbitrary_text", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "mood", "args": Result{"mood": "secret plaintext"}}},
		{"mood_extra_key", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "mood", "args": Result{"mood": "happy", "name": "secret"}}},
		{"act_arbitrary_text", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "act", "args": Result{"action": "secret text!"}}},
		{"act_wrong_key_name", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "act", "args": Result{"name": "secret"}}},
		{"sc_get_arbitrary_q", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "sc.get", "args": Result{"kid": privKid, "q": "not-22-chars"}}},
		{"sc_get_bad_kid", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "sc.get", "args": Result{"kid": "secret", "q": "AAAAAAAAAAAAAAAAAAAAAA"}}},
		{"progress_with_step", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "progress", "args": Result{"pct": 50, "step": "secret step"}}},
		{"unsealed_volume", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "volume", "args": Result{"volume": "secret"}}},
		{"pair_m1_extra_field", "POST", "/v1/pair", Result{"device_id": privDev, "invite_id": privKid, "m1": "AQIDBAUG", "leak": "secret"}},
		{"get_notes_not_exempt", "GET", "/v1/notes?key=secret", nil},
		{"get_phrases_not_exempt", "GET", "/v1/devices/" + privDev + "/phrases", nil},
		{"get_webhook_not_exempt", "GET", "/v1/webhook", nil},
		{"events_unknown_query", "GET", "/v1/devices/" + privDev + "/events?secret=CANARY", nil},
		{"events_bad_wait_s", "GET", "/v1/devices/" + privDev + "/events?wait_s=99", nil},
		{"events_bad_since", "GET", "/v1/devices/" + privDev + "/events?since=CANARY", nil},
		{"events_dup_key", "GET", "/v1/devices/" + privDev + "/events?wait_s=5&wait_s=6", nil},
		{"events_fragment", "GET", "/v1/devices/" + privDev + "/events?wait_s=5#CANARY", nil},
		{"updates_with_query", "GET", "/v1/devices/" + privDev + "/updates?secret=CANARY", nil},
		{"job_unknown_query", "GET", "/v1/jobs/" + privDev + ".j_abc123?secret=CANARY", nil},
		{"job_bad_wait_s", "GET", "/v1/jobs/" + privDev + ".j_abc123?wait_s=99", nil},
		{"job_arbitrary_segment", "GET", "/v1/jobs/CANARY-NOT-A-JOB", nil},
		{"activity_agent_query", "GET", "/v1/activity?agent=CANARY", nil},
		{"activity_unknown_query", "GET", "/v1/activity?secret=CANARY", nil},
		{"activity_bad_kind", "GET", "/v1/activity?kind=invalid", nil},
		{"activity_bad_since", "GET", "/v1/activity?since=CANARY", nil},
		{"activity_bad_limit", "GET", "/v1/activity?limit=999", nil},
		{"post_cmd_with_query", "POST", "/v1/devices/" + privDev + "/cmd?secret=CANARY", Result{"name": "status", "args": Result{}}},
		{"events_get_object_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", Result{"text": "CANARY"}},
		{"events_get_empty_object_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", Result{}},
		{"events_get_string_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", "CANARY_STRING"},
		{"events_get_array_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", []string{"CANARY"}},
		{"events_get_number_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", 42},
		{"events_get_bool_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", true},
		{"events_get_null_body", "GET", "/v1/devices/" + privDev + "/events?wait_s=0", json.RawMessage("null")},
		{"events_head_string_body", "HEAD", "/v1/devices/" + privDev + "/events?wait_s=0", "CANARY"},
		{"updates_get_body", "GET", "/v1/devices/" + privDev + "/updates", "CANARY"},
		{"job_get_body", "GET", "/v1/jobs/" + privDev + ".j_abc123?wait_s=0", Result{"secret": "CANARY"}},
		{"activity_get_body", "GET", "/v1/activity?limit=10", "CANARY"},
	}
	for _, tc := range blocked {
		t.Run("block_"+tc.name, func(t *testing.T) {
			before := calls
			_, err := rt.request(context.Background(), tc.method, tc.path, tc.body, tc.path != "/v1/pair")
			var re *ResolveError
			if err == nil || !errors.As(err, &re) || re.Code != "private_guard" {
				t.Fatalf("%s: expected private_guard, got %v", tc.name, err)
			}
			if calls != before {
				t.Fatalf("%s: leaked HTTP request", tc.name)
			}
		})
	}

	// Strictly valid sealed envelopes & typed metadata commands pass.
	allowed := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"cmd_sealed_show", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "show", "args": Result{"sealed": "AQIDBAUG"}}},
		{"ask_sealed", "POST", "/v1/devices/" + privDev + "/ask", Result{"sealed": "AQIDBAUG", "timeout_s": 30}},
		{"status", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "status", "args": Result{}}},
		{"mood_valid", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "mood", "args": Result{"mood": "happy"}}},
		{"act_valid", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "act", "args": Result{"action": "nod"}}},
		{"progress_pct_only", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "progress", "args": Result{"pct": 42, "done": false}}},
		{"scene_clear", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "scene.clear", "args": Result{}}},
		{"sc_get_valid", "POST", "/v1/devices/" + privDev + "/cmd", Result{"name": "sc.get", "args": Result{"kid": privKid, "q": "AAAAAAAAAAAAAAAAAAAAAA"}}},
		{"pair_m1_valid", "POST", "/v1/pair", Result{"device_id": privDev, "invite_id": privKid, "m1": "AQIDBAUG", "wait_s": 8}},
		{"events_valid_query", "GET", "/v1/devices/" + privDev + "/events?wait_s=10&since=e42", nil},
		{"updates_valid", "GET", "/v1/devices/" + privDev + "/updates", nil},
		{"job_valid_query", "GET", "/v1/jobs/" + privDev + ".j_abc123?wait_s=8", nil},
		{"activity_valid_query", "GET", "/v1/activity?since=a42&limit=50&kind=call,job&job=" + privDev + ".j_abc123&errors=1", nil},
	}
	for _, tc := range allowed {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			if _, err := rt.request(context.Background(), tc.method, tc.path, tc.body, tc.path != "/v1/pair"); err != nil {
				t.Fatalf("%s: expected allowed, got %v", tc.name, err)
			}
		})
	}
}

func TestSelectedTargetBothDirectionsAndPrivatePrecedence(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("MOLTY_CONFIG_DIR", cfgDir)

	devA := "molty-aaaaaaaaaa"
	devB := "molty-bbbbbbbbbb"
	tokA := devA + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	tokALeg := devA + ".CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"
	tokB := devB + ".BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
	kidA := "0123456789abcdef"
	linkA := seal.Link{
		V: 1, Relay: "https://relay.example", DeviceID: devA, Kid: kidA,
		Root: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", Name: "agent-a", PairedAt: "2026-12-06T00:00:00Z",
	}

	// Direction 1: Private A saved, then Legacy B saved -> unqualified resolves Legacy B.
	if err := SavePrivateLink(linkA, tokA, "", time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := SaveLink(Link{Relay: "https://relay-b.example", Device: devB, Token: tokB}); err != nil {
		t.Fatal(err)
	}
	got, err := resolveTarget(TargetInput{ConfigDir: cfgDir, IgnoreEnv: true})
	if err != nil {
		t.Fatalf("direction 1 resolveTarget: %v", err)
	}
	if got.Device != devB || got.Token != tokB || got.PrivateLink != nil {
		t.Fatalf("direction 1 expected legacy B, got %+v", got)
	}

	// Direction 2: Now Private A saved again -> unqualified resolves Private A.
	if err := SavePrivateLink(linkA, tokA, "", time.Now()); err != nil {
		t.Fatal(err)
	}
	got, err = resolveTarget(TargetInput{ConfigDir: cfgDir, IgnoreEnv: true})
	if err != nil {
		t.Fatalf("direction 2 resolveTarget: %v", err)
	}
	if got.Device != devA || got.Token != tokA || got.PrivateLink == nil || got.PrivateLink.Kid != kidA {
		t.Fatalf("direction 2 expected private A, got %+v", got)
	}

	// Same-device private precedence: saving legacy link for A still resolves Private A.
	if err := SaveLink(Link{Relay: "https://relay.example", Device: devA, Token: tokALeg}); err != nil {
		t.Fatal(err)
	}
	got, err = resolveTarget(TargetInput{ConfigDir: cfgDir, IgnoreEnv: true})
	if err != nil {
		t.Fatalf("same-device resolveTarget: %v", err)
	}
	if got.Device != devA || got.Token != tokA || got.PrivateLink == nil {
		t.Fatalf("same-device expected private A precedence, got %+v", got)
	}
}

func scanGoSourceForUnapprovedHTTP(filename, src string) []string {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return []string{"parse error: " + err.Error()}
	}
	var violations []string
	httpAliases := map[string]bool{}
	dotHTTP := false
	for _, imp := range file.Imports {
		path := strings.Trim(imp.Path.Value, `"`)
		if path == "net/http" {
			if imp.Name == nil {
				httpAliases["http"] = true
			} else if imp.Name.Name == "." {
				dotHTTP = true
				violations = append(violations, "dot-import of net/http")
			} else if imp.Name.Name != "_" {
				httpAliases[imp.Name.Name] = true
			}
		}
	}
	forbiddenDotCalls := map[string]bool{
		"Get": true, "Post": true, "PostForm": true, "Head": true,
		"NewRequest": true, "NewRequestWithContext": true,
		"DefaultClient": true, "DefaultTransport": true,
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.SelectorExpr:
			if id, ok := node.X.(*ast.Ident); ok && httpAliases[id.Name] {
				sel := node.Sel.Name
				// Allow only *http.Client type references and http.Status* constants outside approved transports.
				if sel != "Client" && !strings.HasPrefix(sel, "Status") {
					violations = append(violations, id.Name+"."+sel)
				}
			}
			if node.Sel.Name == "Do" {
				violations = append(violations, "method .Do()")
			}
		case *ast.CallExpr:
			if dotHTTP {
				if id, ok := node.Fun.(*ast.Ident); ok && forbiddenDotCalls[id.Name] {
					violations = append(violations, "dot-imported "+id.Name+"()")
				}
			}
		}
		return true
	})
	return violations
}

func TestGoAstNoUnapprovedHTTPHelpers(t *testing.T) {
	// Self-test: aliased net/http helpers and dot-imports must be caught structurally.
	aliasedSrc := `package p
import h "net/http"
func f() { _, _ = h.Post("https://example.org", "application/json", nil) }
`
	if got := scanGoSourceForUnapprovedHTTP("aliased.go", aliasedSrc); len(got) == 0 {
		t.Fatal("expected aliased net/http Post to be flagged")
	}
	dotSrc := `package p
import . "net/http"
func f() { _, _ = Get("https://example.org") }
`
	if got := scanGoSourceForUnapprovedHTTP("dot.go", dotSrc); len(got) == 0 {
		t.Fatal("expected dot-imported net/http Get to be flagged")
	}

	cliRoot, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	approved := map[string]bool{
		"internal/molty/relay.go":     true,
		"internal/device/client.go":   true,
		"internal/device/harness.go":  true,
	}
	err = filepath.WalkDir(cliRoot, func(path string, d os.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(cliRoot, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") || strings.HasPrefix(rel, "internal/testdevice/") {
			return nil
		}
		if approved[rel] {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if violations := scanGoSourceForUnapprovedHTTP(rel, string(raw)); len(violations) > 0 {
			t.Errorf("unapproved net/http usage in %s: %v", rel, violations)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
