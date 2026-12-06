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
			case "ask":
				blob, _ := body.Args["sealed"].(string)
				opened, err := seal.OpenRequest(boardLink, "ask", blob)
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
					{"id": "1", "type": "answer", "data": map[string]any{"reason": "cancelled"}},
					{"id": "2", "type": "ask", "data": map[string]any{"sealed": ack}},
					{"id": "3", "type": "answer", "data": map[string]any{"sealed": wrongAns}},
					{"id": "4", "type": "answer", "data": map[string]any{"sealed": goodAns}},
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok": true, "status": "pending", "job": "j-ask-1",
					"result": map[string]any{"sealed": ack},
				})
				return
			}

		case r.Method == "GET" && r.URL.Path == "/v1/devices/"+devID+"/events":
			evs := pendingEvents
			pendingEvents = nil
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "events": evs, "next": "4"})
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
