// SPDX-License-Identifier: MIT
package seal

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type diffCase struct {
	ID        string `json:"id"`
	Op        string `json:"op"`
	RawHex    string `json:"raw_hex,omitempty"`
	Name      string `json:"name,omitempty"`
	ArgsHex   string `json:"args_hex,omitempty"`
	LayoutHex string `json:"layout_hex,omitempty"`
	Blob      string `json:"blob,omitempty"`
	Cmd       string `json:"cmd,omitempty"`
	ReplyName string `json:"reply_name,omitempty"`
	EventName string `json:"event_name,omitempty"`
	M1        string `json:"m1,omitempty"`
	M2        string `json:"m2,omitempty"`
	Receipt   string `json:"receipt,omitempty"`
	Record    string `json:"record,omitempty"`
	Text      string `json:"text,omitempty"`
}

type diffResult struct {
	ID     string `json:"id"`
	Accept bool   `json:"accept"`
	Error  string `json:"error,omitempty"`
	Out    string `json:"out,omitempty"`
}

func sealErrCode(err error) string {
	if err == nil {
		return ""
	}
	var se *Error
	if errors.As(err, &se) {
		return se.Code
	}
	return CodeBadSeal
}

func mustHexBytes(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func TestDifferentialHarness(t *testing.T) {
	inPath := os.Getenv("MOLTY_DIFF_IN")
	outPath := os.Getenv("MOLTY_DIFF_OUT")
	if inPath == "" || outPath == "" {
		t.Skip("set MOLTY_DIFF_IN and MOLTY_DIFF_OUT via tools/e2e-fixture/diff-test.mjs")
	}

	root := repoRoot(t)
	var fx noiseFixture
	if raw, err := os.ReadFile(filepath.Join(root, "tools", "e2e-fixture", "noise-nnpsk0.json")); err != nil {
		t.Fatal(err)
	} else if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	var vec struct {
		DeviceID string `json:"device_id"`
		Invite   string `json:"invite"`
		RootB64  string `json:"root_b64"`
		Kid      string `json:"kid"`
		CRID     string `json:"crid"`
		SCGet    struct {
			Q  string `json:"q"`
			SC string `json:"sc"`
			T  string `json:"t"`
		} `json:"sc_get"`
		Session struct {
			SC string `json:"sc"`
		} `json:"session"`
		Blobs struct {
			Request struct {
				RID string `json:"rid"`
			} `json:"request"`
		} `json:"blobs"`
	}
	if raw, err := os.ReadFile(filepath.Join(root, "tools", "e2e-fixture", "vectors.json")); err != nil {
		t.Fatal(err)
	} else if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatal(err)
	}

	link := Link{V: 1, DeviceID: vec.DeviceID, Kid: vec.Kid, Root: vec.RootB64}
	t0 := time.UnixMilli(1700000000000)
	now := t0.Add(time.Second)
	qBytes := mustHexBytes(t, "c0c1c2c3c4c5c6c7c8c9cacbcccdcecf")
	scQuery, err := scQueryWithQ(link, qBytes, t0)
	if err != nil {
		t.Fatal(err)
	}
	validSCReply := SCReplyMsg{SC: vec.SCGet.SC, T: vec.SCGet.T}
	scBytes := mustHexBytes(t, fx.SC)
	eInitPriv := mustHexBytes(t, fx.EInitPriv)
	eRespPriv := mustHexBytes(t, fx.ERespPriv)
	cridBytes := mustHexBytes(t, vec.CRID)
	ridBytes := mustHexBytes(t, "d0d1d2d3d4d5d6d7d8d9dadbdcdddedf")
	ridB64 := B64URLEncode(ridBytes)
	fixedN := mustHexBytes(t, "e0e1e2e3e4e5e6e7e8e9eaebecedeeef")

	makeOfferedPairState := func() *PairState {
		ps, m1, _, err := pairStartWithKey(fx.Invite, fx.DeviceID, "test-agent", eInitPriv)
		if err != nil {
			t.Fatal(err)
		}
		_, _, m2, err := responderAcceptWithKey(fx.Invite, fx.DeviceID, m1, scBytes, eRespPriv)
		if err != nil {
			t.Fatal(err)
		}
		ps2, _, _, err := pairOfferWithCRID(ps, m2, cridBytes)
		if err != nil {
			t.Fatal(err)
		}
		return ps2
	}

	makePending := func(cmd string) *PendingRequest {
		var args map[string]any
		switch cmd {
		case "status":
			args = map[string]any{}
		case "show":
			args = map[string]any{"text": "hi"}
		case "ask":
			args = map[string]any{"options": []any{"yes", "no"}}
		case "pkg.install":
			args = map[string]any{
				"id": "astro", "url": "https://raw.githubusercontent.com/org/repo/main/astro.json",
				"sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
				"size":   1024, "name": "Astro",
			}
		default:
			t.Fatalf("unknown cmd %q", cmd)
		}
		req, err := NewPendingRequest(link, vec.Session.SC, t0, cmd, args)
		if err != nil {
			t.Fatal(err)
		}
		// Pin RID to fixture ridB64 so pre-sealed reply blobs match identically across Node and Go.
		req.RID, req.rid = ridB64, ridB64
		return req
	}

	inFile, err := os.Open(inPath)
	if err != nil {
		t.Fatal(err)
	}
	defer inFile.Close()
	outFile, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer outFile.Close()
	w := bufio.NewWriterSize(outFile, 1<<20)

	scanner := bufio.NewScanner(inFile)
	scanner.Buffer(make([]byte, 1<<20), 16<<20)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var tc diffCase
		if err := json.Unmarshal(line, &tc); err != nil {
			t.Fatalf("unmarshal case: %v", err)
		}
		res := diffResult{ID: tc.ID}

		switch tc.Op {
		case "canonical_roundtrip":
			raw := mustHexBytes(t, tc.RawHex)
			val, err := DecodeStrictJSON(raw)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(val); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(enc)
			}

		case "sc_reply":
			raw := mustHexBytes(t, tc.RawHex)
			gotSC, err := SCVerify(link, scQuery, raw, now)
			// Also verify json.Unmarshal into SCReplyMsg cannot bypass strict validation (struct-unmarshal guard).
			var unmarshaled SCReplyMsg
			uErr := json.Unmarshal(raw, &unmarshaled)
			if err != nil {
				if uErr == nil {
					if leaked, vErr := SCVerify(link, scQuery, unmarshaled, now); vErr == nil {
						res.Accept = true
						res.Out = "STRUCT_UNMARSHAL_LEAK:" + leaked
						break
					}
				}
				res.Error = sealErrCode(err)
			} else {
				if uErr != nil {
					res.Error = "UNMARSHAL_MISMATCH"
					break
				}
				if got2, vErr := SCVerify(link, scQuery, unmarshaled, now); vErr != nil || got2 != gotSC {
					res.Error = "UNMARSHAL_VERIFY_MISMATCH"
					break
				}
				res.Accept = true
				res.Out = gotSC
			}

		case "sc_query":
			raw := mustHexBytes(t, tc.RawHex)
			qDec, dErr := DecodeSCQuery(raw)
			if dErr != nil {
				// Also verify json.Unmarshal does not silently accept invalid query JSON.
				var qStruct SCQueryMsg
				if json.Unmarshal(raw, &qStruct) == nil {
					if _, vErr := SCVerify(link, qStruct, validSCReply, now); vErr == nil {
						res.Accept = true
						res.Out = "STRUCT_UNMARSHAL_LEAK"
						break
					}
				}
				res.Error = sealErrCode(dErr)
			} else {
				gotSC, vErr := SCVerify(link, qDec, validSCReply, now)
				if vErr != nil {
					res.Error = sealErrCode(vErr)
				} else {
					res.Accept = true
					res.Out = gotSC
				}
			}

		case "private_command":
			argsRaw := mustHexBytes(t, tc.ArgsHex)
			val, err := DecodeStrictJSON(argsRaw)
			if err != nil {
				res.Error = sealErrCode(err)
				break
			}
			var argsMap map[string]any
			if val != nil {
				m, ok := val.(map[string]any)
				if !ok {
					res.Error = CodeBadSeal
					break
				}
				argsMap = m
			}
			var opts []PrivateCommandOpts
			if tc.LayoutHex != "" {
				lVal, lErr := DecodeStrictJSON(mustHexBytes(t, tc.LayoutHex))
				if lErr != nil {
					res.Error = sealErrCode(lErr)
					break
				}
				lm, ok := lVal.(map[string]any)
				if !ok {
					res.Error = CodeBadSeal
					break
				}
				opts = append(opts, PrivateCommandOpts{Layout: lm})
			}
			if err := ValidatePrivateCommand(tc.Name, argsMap, opts...); err != nil {
				res.Error = sealErrCode(err)
			} else {
				snap, _, err := preparePrivateCommand(tc.Name, argsMap, opts...)
				if err != nil {
					res.Error = sealErrCode(err)
				} else if blob, _, err := sealWithRandom(link, vec.Session.SC, tc.Name, snap, ridBytes, fixedN); err != nil {
					res.Error = sealErrCode(err)
				} else {
					res.Accept = true
					res.Out = blob
				}
			}

		case "sealed_request":
			opened, err := OpenRequest(link, tc.Name, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(opened.Args); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = opened.RID + ":" + string(enc)
			}

		case "board_reply":
			req := makePending(tc.Cmd)
			out, err := req.AcceptReply(tc.ReplyName, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(map[string]any{
				"accepted": out.Accepted, "terminal": out.Terminal, "done": req.Done, "data": out.Opened.Data,
			}); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "subscription_event":
			sub, err := NewSubscription(link, ridB64, nil)
			if err != nil {
				t.Fatal(err)
			}
			out, err := sub.AcceptEvent(tc.EventName, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(map[string]any{
				"accepted": out.Accepted, "ended": out.Ended, "data": out.Opened.Data,
			}); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "pair_m1":
			_, name, m2, err := responderAcceptWithKey(fx.Invite, fx.DeviceID, tc.M1, scBytes, eRespPriv)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = name + ":" + m2
			}

		case "pair_m2":
			ps, _, _, err := pairStartWithKey(fx.Invite, fx.DeviceID, "test-agent", eInitPriv)
			if err != nil {
				t.Fatal(err)
			}
			_, conf, gotSC, err := pairOfferWithCRID(ps, tc.M2, cridBytes)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = gotSC + ":" + conf
			}

		case "pair_receipt":
			ps2 := makeOfferedPairState()
			gotLink, err := PairFinish(ps2, tc.Receipt, PairFinishOpts{PairedAt: "2026-12-06T00:00:00.000Z"})
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = gotLink.Kid + ":" + gotLink.Root
			}

		case "notes_open":
			doc, err := NotesOpen(link, tc.Record)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(doc); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(enc)
			}

		case "link_json":
			raw := mustHexBytes(t, tc.RawHex)
			dec, dErr := DecodeLink(raw)
			var uLink Link
			uErr := json.Unmarshal(raw, &uLink)
			if dErr != nil {
				if uErr == nil {
					res.Accept = true
					res.Out = "STRUCT_UNMARSHAL_LEAK:" + uLink.Kid
					break
				}
				res.Error = sealErrCode(dErr)
			} else {
				if uErr != nil || uLink != dec {
					res.Error = "UNMARSHAL_MISMATCH"
					break
				}
				enc, _ := CanonicalJSON(map[string]any{
					"v": dec.V, "relay": dec.Relay, "device_id": dec.DeviceID,
					"kid": dec.Kid, "root": dec.Root, "name": dec.Name, "paired_at": dec.PairedAt,
				})
				res.Accept = true
				res.Out = string(enc)
			}

		case "cue_mark_json":
			raw := mustHexBytes(t, tc.RawHex)
			var cm CueMark
			if err := json.Unmarshal(raw, &cm); err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(cm); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "cues_text":
			got := ParseCues(tc.Text)
			enc, err := CanonicalJSON(map[string]any{"text": got.Text, "marks": got.Marks})
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		default:
			t.Fatalf("unknown diff op %q", tc.Op)
		}

		outLine, err := json.Marshal(res)
		if err != nil {
			t.Fatal(err)
		}
		w.Write(outLine)
		w.WriteByte('\n')
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
}
