// SPDX-License-Identifier: MIT
package seal

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

type diffCase struct {
	ID         string `json:"id"`
	Op         string `json:"op"`
	Handle     string `json:"handle,omitempty"`
	RawHex     string `json:"raw_hex,omitempty"`
	RawHex2    string `json:"raw_hex2,omitempty"`
	RawHex3    string `json:"raw_hex3,omitempty"`
	RawHex4    string `json:"raw_hex4,omitempty"`
	Name       string `json:"name,omitempty"`
	ArgsHex    string `json:"args_hex,omitempty"`
	LayoutHex  string `json:"layout_hex,omitempty"`
	Blob       string `json:"blob,omitempty"`
	Cmd        string `json:"cmd,omitempty"`
	Kind       string `json:"kind,omitempty"`
	ReplyName  string `json:"reply_name,omitempty"`
	EventName  string `json:"event_name,omitempty"`
	M1         string `json:"m1,omitempty"`
	M2         string `json:"m2,omitempty"`
	Receipt    string `json:"receipt,omitempty"`
	Record     string `json:"record,omitempty"`
	Text       string `json:"text,omitempty"`
	SC         string `json:"sc,omitempty"`
	RID        string `json:"rid,omitempty"`
	Num        int64  `json:"num,omitempty"`
	T1         int64  `json:"t1,omitempty"`
	T2         int64  `json:"t2,omitempty"`
	Flag       bool   `json:"flag,omitempty"`
	OmitData   bool   `json:"omit_data,omitempty"`
	LinkV      int    `json:"link_v,omitempty"`
	LinkDev    string `json:"link_dev,omitempty"`
	LinkKid    string `json:"link_kid,omitempty"`
	LinkRoot   string `json:"link_root,omitempty"`
	LinkName   string `json:"link_name,omitempty"`
	LinkRelay  string `json:"link_relay,omitempty"`
	LinkPaired string `json:"link_paired_at,omitempty"`
	HasLink    bool   `json:"has_link,omitempty"`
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
	sockPath := os.Getenv("MOLTY_DIFF_SOCK")
	if sockPath == "" {
		t.Skip("set MOLTY_DIFF_SOCK via tools/e2e-fixture/diff-test.mjs")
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
	}
	if raw, err := os.ReadFile(filepath.Join(root, "tools", "e2e-fixture", "vectors.json")); err != nil {
		t.Fatal(err)
	} else if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatal(err)
	}

	defaultLink := Link{V: 1, DeviceID: vec.DeviceID, Kid: vec.Kid, Root: vec.RootB64}
	t0 := time.UnixMilli(1700000000000)
	now := t0.Add(time.Second)
	qBytes := mustHexBytes(t, "c0c1c2c3c4c5c6c7c8c9cacbcccdcecf")
	scQuery, err := scQueryWithQ(defaultLink, qBytes, t0)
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

	linkFor := func(tc diffCase) Link {
		if !tc.HasLink {
			return defaultLink
		}
		return Link{
			V: tc.LinkV, DeviceID: tc.LinkDev, Kid: tc.LinkKid, Root: tc.LinkRoot,
			Name: tc.LinkName, Relay: tc.LinkRelay, PairedAt: tc.LinkPaired,
		}
	}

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

	makeOfferedRespState := func() *ResponderState {
		ps, m1, _, err := pairStartWithKey(fx.Invite, fx.DeviceID, "test-agent", eInitPriv)
		if err != nil {
			t.Fatal(err)
		}
		rs, _, _, err := responderAcceptWithKey(fx.Invite, fx.DeviceID, m1, scBytes, eRespPriv)
		if err != nil {
			t.Fatal(err)
		}
		_ = ps
		return rs
	}

	parseArgsAndOpts := func(argsHex, layoutHex string) (map[string]any, []PrivateCommandOpts, error) {
		val, err := DecodeStrictJSON(mustHexBytes(t, argsHex))
		if err != nil {
			return nil, nil, err
		}
		var argsMap map[string]any
		if val != nil {
			m, ok := val.(map[string]any)
			if !ok {
				return nil, nil, ErrBadSeal
			}
			argsMap = m
		}
		var opts []PrivateCommandOpts
		if layoutHex != "" {
			lVal, lErr := DecodeStrictJSON(mustHexBytes(t, layoutHex))
			if lErr != nil {
				return nil, nil, lErr
			}
			lm, ok := lVal.(map[string]any)
			if !ok {
				return nil, nil, ErrBadSeal
			}
			opts = append(opts, PrivateCommandOpts{Layout: lm})
		}
		return argsMap, opts, nil
	}

	pairStates := make(map[string]*PairState)
	respStates := make(map[string]*ResponderState)
	scQueries := make(map[string]SCQueryMsg)
	pendingReqs := make(map[string]*PendingRequest)
	replayWins := make(map[string]*ReplayWindow)
	seqTrackers := make(map[string]*SeqTracker)
	subs := make(map[string]*Subscription)

	conn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	w := bufio.NewWriterSize(conn, 1<<20)
	scanner := bufio.NewScanner(conn)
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
		case "zeroize":
			buf := mustHexBytes(t, tc.RawHex)
			Zeroize(buf)
			res.Accept = true
			res.Out = hex.EncodeToString(buf)

		case "b64url_encode":
			res.Accept = true
			res.Out = B64URLEncode(mustHexBytes(t, tc.RawHex))

		case "b64url_decode":
			raw, err := B64URLDecode(tc.Text, CodeBadSeal)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(raw)
			}

		case "canonical_encode":
			var val any
			switch tc.Kind {
			case "valid_complex":
				val = map[string]any{
					"\U00010000": 1, "\uE000": 2, "z": math.Copysign(0, -1),
					"u": "\u2028", "f": 1e-7, "max": MaxSafeJSONInt, "min": -MaxSafeJSONInt,
					"arr": []any{true, false, nil, "a\"b\\c\n"},
				}
			case "unsafe_pos":
				val = map[string]any{"x": int64(MaxSafeJSONInt) + 1}
			case "unsafe_neg":
				val = map[string]any{"x": -int64(MaxSafeJSONInt) - 1}
			case "nan":
				val = map[string]any{"x": math.NaN()}
			case "inf":
				val = map[string]any{"x": math.Inf(1)}
			case "neg_inf":
				val = map[string]any{"x": math.Inf(-1)}
			case "depth65":
				v := any(0)
				for i := 0; i < MaxJSONDepth+1; i++ {
					v = []any{v}
				}
				val = v
			case "bad_str":
				val = map[string]any{"x": string([]byte{0xff})}
			default:
				t.Fatalf("unknown canonical_encode kind %q", tc.Kind)
			}
			enc, err := CanonicalJSON(val)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(enc)
			}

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

		case "parse_json_object":
			raw := mustHexBytes(t, tc.RawHex)
			obj, err := DecodeStrictJSONObject(raw)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(obj); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(enc)
			}

		case "format_invite":
			inv, err := FormatInvite(mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = inv
			}

		case "parse_invite":
			raw, err := ParseInvite(tc.Text)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(raw)
			}

		case "derive_invite_id":
			id, err := DeriveInviteID(mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(id)
			}

		case "build_prologue":
			p, err := BuildPrologue(tc.Text, mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(p)
			}

		case "x25519_pub":
			pub, err := X25519PublicKey(mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(pub)
			}

		case "x25519_dh":
			sh, err := X25519DH(mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(sh)
			}

		case "derive_root":
			d, err := DeriveRootAndSubkeys(mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2), mustHexBytes(t, tc.RawHex3))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(d.Root) + ":" + d.KidHex + ":" + hex.EncodeToString(d.KConf) + ":" + hex.EncodeToString(d.KRcpt) + ":" + hex.EncodeToString(d.KSc) + ":" + hex.EncodeToString(d.KNotes)
			}

		case "derive_session_keys":
			a2d, d2a, err := DeriveSessionKeys(mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(a2d) + ":" + hex.EncodeToString(d2a)
			}

		case "derive_message_key":
			km, err := DeriveMessageKey(mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(km)
			}

		case "build_blob_header":
			h := BuildBlobHeader(byte(tc.Num), mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2), mustHexBytes(t, tc.RawHex3))
			res.Accept = true
			res.Out = hex.EncodeToString(h)

		case "build_blob_ad":
			ad := BuildBlobAD(byte(tc.Num), mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2), mustHexBytes(t, tc.RawHex3), mustHexBytes(t, tc.RawHex4))
			res.Accept = true
			res.Out = hex.EncodeToString(ad)

		case "build_notes_ad":
			ad := BuildNotesAD(mustHexBytes(t, tc.RawHex), mustHexBytes(t, tc.RawHex2))
			res.Accept = true
			res.Out = hex.EncodeToString(ad)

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
				saved, eErr := EncodeLink(dec)
				cjson, cErr := CanonicalJSON(dec)
				if _, mErr := json.Marshal(dec); mErr == nil {
					res.Error = "MARSHAL_NOT_REFUSED"
					break
				}
				if eErr != nil || cErr != nil || string(saved) != string(cjson) {
					res.Error = "ENCODE_MISMATCH"
					break
				}
				reopened, rErr := DecodeLink(saved)
				if rErr != nil || reopened != dec {
					res.Error = "REOPEN_MISMATCH"
					break
				}
				res.Accept = true
				res.Out = string(saved)
			}

		case "link_encode":
			saved, err := EncodeLink(linkFor(tc))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(saved)
			}

		case "sc_query_decode":
			raw := mustHexBytes(t, tc.RawHex)
			qDec, dErr := DecodeSCQuery(raw)
			var qStruct SCQueryMsg
			uErr := json.Unmarshal(raw, &qStruct)
			if dErr != nil {
				// encoding/json trims outer ASCII whitespace before calling UnmarshalJSON.
				outerWsTrimmed := errors.Is(dErr, ErrTooLarge) && len(bytes.Trim(raw, " \t\n\r")) <= MaxSCMsgBytes
				if uErr == nil && !outerWsTrimmed {
					res.Accept = true
					res.Out = "STRUCT_UNMARSHAL_LEAK"
					break
				}
				res.Error = sealErrCode(dErr)
			} else {
				if uErr != nil || qStruct != qDec {
					res.Error = "UNMARSHAL_MISMATCH"
					break
				}
				enc, eErr := qDec.MarshalJSON()
				if eErr != nil {
					res.Error = sealErrCode(eErr)
					break
				}
				res.Accept = true
				res.Out = string(enc)
			}

		case "sc_query_restored_verify":
			raw := mustHexBytes(t, tc.RawHex)
			qDec, dErr := DecodeSCQuery(raw)
			if dErr != nil {
				res.Error = sealErrCode(dErr)
			} else if gotSC, vErr := SCVerify(defaultLink, qDec, validSCReply, now); vErr != nil {
				res.Error = sealErrCode(vErr)
			} else {
				res.Accept = true
				res.Out = gotSC
			}

		case "sc_reply_decode":
			raw := mustHexBytes(t, tc.RawHex)
			rDec, dErr := DecodeSCReply(raw)
			var rStruct SCReplyMsg
			uErr := json.Unmarshal(raw, &rStruct)
			if dErr != nil {
				outerWsTrimmed := errors.Is(dErr, ErrTooLarge) && len(bytes.Trim(raw, " \t\n\r")) <= MaxSCMsgBytes
				if uErr == nil && !outerWsTrimmed {
					res.Accept = true
					res.Out = "STRUCT_UNMARSHAL_LEAK"
					break
				}
				res.Error = sealErrCode(dErr)
			} else {
				if uErr != nil || rStruct != rDec {
					res.Error = "UNMARSHAL_MISMATCH"
					break
				}
				enc, eErr := rDec.MarshalJSON()
				if eErr != nil {
					res.Error = sealErrCode(eErr)
					break
				}
				res.Accept = true
				res.Out = string(enc)
			}

		case "sc_reply":
			raw := mustHexBytes(t, tc.RawHex)
			gotSC, err := SCVerify(defaultLink, scQuery, raw, now)
			var unmarshaled SCReplyMsg
			uErr := json.Unmarshal(raw, &unmarshaled)
			if err != nil {
				outerWsTrimmed := errors.Is(err, ErrTooLarge) && len(bytes.Trim(raw, " \t\n\r")) <= MaxSCMsgBytes
				if uErr == nil && !outerWsTrimmed {
					if leaked, vErr := SCVerify(defaultLink, scQuery, unmarshaled, now); vErr == nil {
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
				if got2, vErr := SCVerify(defaultLink, scQuery, unmarshaled, now); vErr != nil || got2 != gotSC {
					res.Error = "UNMARSHAL_VERIFY_MISMATCH"
					break
				}
				res.Accept = true
				res.Out = gotSC
			}

		case "sc_query_invalid":
			if _, err := SCQuery(linkFor(tc)); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "sc_answer":
			rep, err := SCAnswer(linkFor(tc), tc.Text, mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := rep.MarshalJSON(); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "sc_is_fresh":
			res.Accept = true
			res.Out = strconv.FormatBool(SCIsFresh(time.UnixMilli(tc.T1), time.UnixMilli(tc.T2)))

		case "live_sc_query":
			q, err := SCQuery(linkFor(tc))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				scQueries[tc.Handle] = q
				wire, _ := q.MarshalJSON()
				enc, _ := CanonicalJSON(map[string]any{"wire": string(wire), "at_ms": q.At.UnixMilli()})
				res.Accept = true
				res.Out = string(enc)
			}

		case "live_sc_verify":
			q, ok := scQueries[tc.Handle]
			if !ok {
				res.Error = CodeBadSeal
				break
			}
			var gotSC string
			var vErr error
			if tc.Flag {
				gotSC, vErr = SCVerify(linkFor(tc), q, mustHexBytes(t, tc.RawHex), time.UnixMilli(tc.T1))
			} else {
				gotSC, vErr = SCVerify(linkFor(tc), q, mustHexBytes(t, tc.RawHex))
			}
			if vErr != nil {
				res.Error = sealErrCode(vErr)
			} else {
				res.Accept = true
				res.Out = gotSC
			}

		case "is_mutation":
			res.Accept = true
			res.Out = strconv.FormatBool(IsMutation(tc.Name))

		case "is_private_allowed":
			res.Accept = true
			res.Out = strconv.FormatBool(IsPrivateAllowed(tc.Name))

		case "layout_has_atlas":
			raw := mustHexBytes(t, tc.RawHex)
			val, err := DecodeStrictJSON(raw)
			if err != nil {
				res.Accept = true
				res.Out = "false"
			} else {
				lm, _ := val.(map[string]any)
				res.Accept = true
				res.Out = strconv.FormatBool(LayoutHasAtlasItem(lm))
			}

		case "is_terminal_reply":
			val, err := DecodeStrictJSON(mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Accept = true
				res.Out = "false"
			} else {
				m, _ := val.(map[string]any)
				res.Accept = true
				res.Out = strconv.FormatBool(IsTerminalReply(tc.Cmd, tc.Kind, tc.ReplyName, m))
			}

		case "is_subscription_end":
			if tc.OmitData {
				res.Accept = true
				res.Out = strconv.FormatBool(IsSubscriptionEnd(tc.Kind, tc.ReplyName))
			} else {
				val, err := DecodeStrictJSON(mustHexBytes(t, tc.RawHex))
				if err != nil {
					res.Accept = true
					res.Out = "false"
				} else {
					m, _ := val.(map[string]any)
					res.Accept = true
					res.Out = strconv.FormatBool(IsSubscriptionEnd(tc.Kind, tc.ReplyName, m))
				}
			}

		case "private_command_validate":
			argsMap, opts, err := parseArgsAndOpts(tc.ArgsHex, tc.LayoutHex)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if err := ValidatePrivateCommand(tc.Name, argsMap, opts...); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "private_command_seal":
			argsMap, opts, err := parseArgsAndOpts(tc.ArgsHex, tc.LayoutHex)
			if err != nil {
				res.Error = sealErrCode(err)
				break
			}
			sc := vec.Session.SC
			if tc.SC != "" || tc.Flag {
				sc = tc.SC
			}
			blob, rid, err := Seal(linkFor(tc), sc, tc.Name, argsMap, opts...)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = rid + ":" + blob
			}

		case "sealed_request":
			opened, err := OpenRequest(linkFor(tc), tc.Name, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(opened.Args); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = opened.RID + ":" + opened.SC + ":" + string(enc)
			}

		case "seal_reply":
			var dataMap map[string]any
			if tc.RawHex != "" {
				val, err := DecodeStrictJSON(mustHexBytes(t, tc.RawHex))
				if err != nil {
					res.Error = sealErrCode(err)
					break
				}
				if val != nil {
					m, ok := val.(map[string]any)
					if !ok {
						res.Error = CodeBadSeal
						break
					}
					dataMap = m
				}
			}
			sc := vec.Session.SC
			if tc.SC != "" || tc.Flag {
				sc = tc.SC
			}
			blob, err := SealReply(linkFor(tc), sc, tc.Kind, tc.Name, tc.RID, dataMap)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = blob
			}

		case "open_reply":
			opened, err := Open(linkFor(tc), tc.Name, tc.Blob, tc.RID)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(opened.Data); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = opened.Kind + ":" + opened.SC + ":" + string(enc)
			}

		case "notes_seal":
			var docMap map[string]any
			if tc.RawHex != "" {
				val, err := DecodeStrictJSON(mustHexBytes(t, tc.RawHex))
				if err != nil {
					res.Error = sealErrCode(err)
					break
				}
				if val != nil {
					m, ok := val.(map[string]any)
					if !ok {
						res.Error = CodeBadSeal
						break
					}
					docMap = m
				}
			}
			rec, err := NotesSeal(linkFor(tc), docMap)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = rec
			}

		case "notes_open":
			doc, err := NotesOpen(linkFor(tc), tc.Record)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(doc); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = hex.EncodeToString(enc)
			}

		case "pair_start_check":
			_, _, invID, err := PairStart(tc.Text, tc.Name, tc.Cmd)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = invID
			}

		case "pair_m1":
			inv := fx.Invite
			dev := fx.DeviceID
			sc := scBytes
			if tc.Flag {
				inv = tc.Text
				dev = tc.Name
				sc = mustHexBytes(t, tc.RawHex)
			}
			_, name, m2, err := ResponderAccept(inv, dev, tc.M1, sc)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = name + ":" + strconv.Itoa(len(m2))
			}

		case "pair_m2":
			ps, _, _, err := pairStartWithKey(fx.Invite, fx.DeviceID, "test-agent", eInitPriv)
			if err != nil {
				t.Fatal(err)
			}
			_, conf, gotSC, err := PairOffer(ps, tc.M2)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = gotSC + ":" + strconv.Itoa(len(conf))
			}

		case "pair_confirm":
			rs := makeOfferedRespState()
			if err := ResponderVerifyConfirm(rs, tc.Text); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "pair_receipt":
			ps2 := makeOfferedPairState()
			gotLink, err := PairFinish(ps2, tc.Receipt, PairFinishOpts{PairedAt: "2026-12-06T00:00:00.000Z"})
			if err != nil {
				res.Error = sealErrCode(err)
			} else if saved, err := EncodeLink(gotLink); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(saved)
			}

		case "pair_receipt_state":
			var st *ResponderState
			switch tc.Kind {
			case "offered":
				st = makeOfferedRespState()
			case "done":
				st = makeOfferedRespState()
				ps2 := makeOfferedPairState()
				_ = ps2
				confBuf := append(append(make([]byte, 0, 48), cridBytes...), confirmTag(st.kConf, st.h, cridBytes)...)
				if err := ResponderVerifyConfirm(st, B64URLEncode(confBuf)); err != nil {
					t.Fatal(err)
				}
				if _, err := ResponderReceipt(st, true); err != nil {
					t.Fatal(err)
				}
			case "nil":
				st = nil
			default:
				t.Fatalf("unknown pair_receipt_state kind %q", tc.Kind)
			}
			if _, err := ResponderReceipt(st, tc.Flag); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "live_pair_start":
			st, m1, invID, err := PairStart(tc.Text, tc.Name, tc.Cmd)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				pairStates[tc.Handle] = st
				enc, _ := CanonicalJSON(map[string]any{"m1": m1, "invite_id": invID})
				res.Accept = true
				res.Out = string(enc)
			}

		case "live_resp_accept":
			st, name, m2, err := ResponderAccept(tc.Text, tc.Name, tc.M1, mustHexBytes(t, tc.RawHex))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				respStates[tc.Handle] = st
				enc, _ := CanonicalJSON(map[string]any{"name": name, "m2": m2})
				res.Accept = true
				res.Out = string(enc)
			}

		case "live_pair_offer":
			st2, conf, gotSC, err := PairOffer(pairStates[tc.Handle], tc.M2)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				pairStates[tc.Handle] = st2
				enc, _ := CanonicalJSON(map[string]any{"confirm": conf, "sc": gotSC})
				res.Accept = true
				res.Out = string(enc)
			}

		case "live_resp_confirm":
			if err := ResponderVerifyConfirm(respStates[tc.Handle], tc.Text); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "live_resp_receipt":
			rcpt, err := ResponderReceipt(respStates[tc.Handle], tc.Flag)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = rcpt
			}

		case "live_pair_finish":
			gotLink, err := PairFinish(pairStates[tc.Handle], tc.Receipt, PairFinishOpts{Relay: tc.LinkRelay, PairedAt: tc.LinkPaired})
			if err != nil {
				res.Error = sealErrCode(err)
			} else if saved, err := EncodeLink(gotLink); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(saved)
			}

		case "replay_new":
			w, err := NewReplayWindow(tc.SC)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				replayWins[tc.Handle] = w
				res.Accept = true
			}

		case "replay_roll":
			if err := replayWins[tc.Handle].Roll(tc.SC); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "replay_check":
			if err := replayWins[tc.Handle].CheckAndReserve(tc.SC, tc.RID); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "seq_new":
			seqTrackers[tc.Handle] = NewSeqTracker()
			res.Accept = true

		case "seq_accept":
			if err := seqTrackers[tc.Handle].Accept(tc.SC, tc.Num); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
			}

		case "seq_highest":
			if h, err := seqTrackers[tc.Handle].Highest(tc.SC); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = strconv.FormatInt(h, 10)
			}

		case "sub_new":
			var tr *SeqTracker
			if tc.Name != "" {
				tr = seqTrackers[tc.Name]
			}
			sub, err := NewSubscription(linkFor(tc), tc.RID, tr)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				subs[tc.Handle] = sub
				res.Accept = true
			}

		case "sub_accept":
			out, err := subs[tc.Handle].AcceptEvent(tc.EventName, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(map[string]any{
				"accepted": out.Accepted, "duplicate": out.Duplicate, "ended": out.Ended,
				"sub_ended": subs[tc.Handle].Ended(), "data": out.Opened.Data,
			}); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "sub_ended":
			res.Accept = true
			res.Out = strconv.FormatBool(subs[tc.Handle].Ended())

		case "subscription_event":
			sub, err := NewSubscription(defaultLink, ridB64, nil)
			if err != nil {
				t.Fatal(err)
			}
			out, err := sub.AcceptEvent(tc.EventName, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(map[string]any{
				"accepted": out.Accepted, "duplicate": out.Duplicate, "ended": out.Ended, "data": out.Opened.Data,
			}); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = string(enc)
			}

		case "pending_new":
			argsMap, opts, err := parseArgsAndOpts(tc.ArgsHex, tc.LayoutHex)
			if err != nil {
				res.Error = sealErrCode(err)
				break
			}
			req, err := NewPendingRequest(linkFor(tc), tc.SC, time.UnixMilli(tc.T1), tc.Name, argsMap, opts...)
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				pendingReqs[tc.Handle] = req
				res.Accept = true
				res.Out = req.RID + ":" + req.Blob
			}

		case "pending_send":
			blob, err := pendingReqs[tc.Handle].BlobForSend(time.UnixMilli(tc.T1))
			if err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = blob
			}

		case "pending_reseal":
			req := pendingReqs[tc.Handle]
			if err := req.ResealRead(tc.SC, time.UnixMilli(tc.T1)); err != nil {
				res.Error = sealErrCode(err)
			} else {
				res.Accept = true
				res.Out = req.RID + ":" + req.Blob
			}

		case "pending_reply":
			req := pendingReqs[tc.Handle]
			out, err := req.AcceptReply(tc.ReplyName, tc.Blob)
			if err != nil {
				res.Error = sealErrCode(err)
			} else if enc, err := CanonicalJSON(map[string]any{
				"accepted": out.Accepted, "duplicate": out.Duplicate, "terminal": out.Terminal,
				"done": req.Done, "data": out.Opened.Data,
			}); err != nil {
				res.Error = sealErrCode(err)
			} else {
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
			} else if m, err := cm.MarshalJSON(); err != nil || string(m) != string(enc) {
				res.Error = "MARSHAL_MISMATCH"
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
		if err := w.Flush(); err != nil {
			t.Fatal(err)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
}
