// SPDX-License-Identifier: MIT
// Generates tools/e2e-fixture/noise-nnpsk0.json using github.com/flynn/noise
// with fixed deterministic inputs so Node, Go and C can verify their own
// Noise_NNpsk0_25519_AESGCM_SHA256 implementations byte for byte.
package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/flynn/noise"
)

const (
	suiteName      = "Noise_NNpsk0_25519_AESGCM_SHA256"
	libraryName    = "github.com/flynn/noise"
	libraryVersion = "v1.1.0"
	deviceID       = "molty-0123456789abcdef0123456789abcdef"

	pskHex       = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
	eInitPrivHex = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"
	eRespPrivHex = "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"
	scHex        = "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf"
	pHex         = "606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f"
)

type fixture struct {
	Suite          string `json:"suite"`
	Library        string `json:"library"`
	LibraryVersion string `json:"library_version"`
	DeviceID       string `json:"device_id"`
	Invite         string `json:"invite"`
	PSK            string `json:"psk"`
	InviteID       string `json:"invite_id"`
	Prologue       string `json:"prologue"`
	EInitPriv      string `json:"e_init_priv"`
	EInitPub       string `json:"e_init_pub"`
	ERespPriv      string `json:"e_resp_priv"`
	ERespPub       string `json:"e_resp_pub"`
	SC             string `json:"sc"`
	M1Payload      string `json:"m1_payload"`
	M2Payload      string `json:"m2_payload"`
	P              string `json:"p"`
	M1             string `json:"m1"`
	M2             string `json:"m2"`
	H              string `json:"h"`
	C1             string `json:"c1"`
	C1N1           string `json:"c1_n1"`
	C2             string `json:"c2"`
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func mustPub(priv []byte) []byte {
	k, err := ecdh.X25519().NewPrivateKey(priv)
	if err != nil {
		panic(err)
	}
	return k.PublicKey().Bytes()
}

type fixedReader struct {
	data []byte
	used bool
}

func (r *fixedReader) Read(p []byte) (int, error) {
	if r.used || len(p) != len(r.data) {
		return 0, fmt.Errorf("unexpected random read of %d bytes (used=%v)", len(p), r.used)
	}
	r.used = true
	return copy(p, r.data), nil
}

func main() {
	outPath := flag.String("out", "", "output file path (default stdout)")
	flag.Parse()

	psk := mustHex(pskHex)
	eInitPriv := mustHex(eInitPrivHex)
	eRespPriv := mustHex(eRespPrivHex)
	eInitPub := mustPub(eInitPriv)
	eRespPub := mustPub(eRespPriv)
	sc := mustHex(scHex)
	p := mustHex(pHex)

	invite := "mi1." + base64.RawURLEncoding.EncodeToString(psk)

	invHash := sha256.New()
	invHash.Write([]byte("molty/1 invite"))
	invHash.Write(psk)
	inviteID := invHash.Sum(nil)[:8]

	var prologue bytes.Buffer
	prologue.WriteString("molty-pair/1")
	prologue.WriteByte(0x00)
	prologue.WriteString(deviceID)
	prologue.WriteByte(0x00)
	prologue.Write(inviteID)

	m1Payload := `{"name":"test-agent"}`
	m2Payload := fmt.Sprintf(`{"sc":"%s"}`, base64.RawURLEncoding.EncodeToString(sc))

	cs := noise.NewCipherSuite(noise.DH25519, noise.CipherAESGCM, noise.HashSHA256)

	initRand := &fixedReader{data: eInitPriv}
	respRand := &fixedReader{data: eRespPriv}

	initHS, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           cs,
		Random:                initRand,
		Pattern:               noise.HandshakeNN,
		Initiator:             true,
		Prologue:              prologue.Bytes(),
		PresharedKey:          psk,
		PresharedKeyPlacement: 0,
	})
	if err != nil {
		die(err)
	}

	respHS, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           cs,
		Random:                respRand,
		Pattern:               noise.HandshakeNN,
		Initiator:             false,
		Prologue:              prologue.Bytes(),
		PresharedKey:          psk,
		PresharedKeyPlacement: 0,
	})
	if err != nil {
		die(err)
	}

	// Message 1: initiator -> responder (psk, e)
	m1, _, _, err := initHS.WriteMessage(nil, []byte(m1Payload))
	if err != nil {
		die(err)
	}
	if !initRand.used {
		die(fmt.Errorf("initiator did not read fixed ephemeral key"))
	}
	if len(m1) < 32 || !bytes.Equal(m1[:32], eInitPub) {
		die(fmt.Errorf("m1 ephemeral pubkey %x != X25519(e_init_priv) %x", m1[:32], eInitPub))
	}

	gotM1Payload, _, _, err := respHS.ReadMessage(nil, m1)
	if err != nil {
		die(err)
	}
	if string(gotM1Payload) != m1Payload {
		die(fmt.Errorf("m1 payload mismatch: got %q want %q", gotM1Payload, m1Payload))
	}

	// Message 2: responder -> initiator (e, ee)
	m2, respCS1, respCS2, err := respHS.WriteMessage(nil, []byte(m2Payload))
	if err != nil {
		die(err)
	}
	if !respRand.used {
		die(fmt.Errorf("responder did not read fixed ephemeral key"))
	}
	if len(m2) < 32 || !bytes.Equal(m2[:32], eRespPub) {
		die(fmt.Errorf("m2 ephemeral pubkey %x != X25519(e_resp_priv) %x", m2[:32], eRespPub))
	}

	gotM2Payload, initCS1, initCS2, err := initHS.ReadMessage(nil, m2)
	if err != nil {
		die(err)
	}
	if string(gotM2Payload) != m2Payload {
		die(fmt.Errorf("m2 payload mismatch: got %q want %q", gotM2Payload, m2Payload))
	}

	hInit := initHS.ChannelBinding()
	hResp := respHS.ChannelBinding()
	if !bytes.Equal(hInit, hResp) {
		die(fmt.Errorf("channel binding mismatch: %x != %x", hInit, hResp))
	}

	// Pin k1 (first CipherState, initiator->responder) and k2 (second CipherState, responder->initiator)
	// by sealing P at nonce 0 with empty AD, plus a second call under k1 at nonce 1 to pin BE counter byte order.
	c1, err := initCS1.Encrypt(nil, nil, p)
	if err != nil {
		die(err)
	}
	p1, err := respCS1.Decrypt(nil, nil, c1)
	if err != nil || !bytes.Equal(p1, p) {
		die(fmt.Errorf("respCS1 failed to open c1: %v", err))
	}

	c1n1, err := initCS1.Encrypt(nil, nil, p)
	if err != nil {
		die(err)
	}
	p1n1, err := respCS1.Decrypt(nil, nil, c1n1)
	if err != nil || !bytes.Equal(p1n1, p) {
		die(fmt.Errorf("respCS1 failed to open c1_n1: %v", err))
	}

	c2, err := respCS2.Encrypt(nil, nil, p)
	if err != nil {
		die(err)
	}
	p2, err := initCS2.Decrypt(nil, nil, c2)
	if err != nil || !bytes.Equal(p2, p) {
		die(fmt.Errorf("initCS2 failed to open c2: %v", err))
	}

	f := fixture{
		Suite:          suiteName,
		Library:        libraryName,
		LibraryVersion: libraryVersion,
		DeviceID:       deviceID,
		Invite:         invite,
		PSK:            pskHex,
		InviteID:       hex.EncodeToString(inviteID),
		Prologue:       hex.EncodeToString(prologue.Bytes()),
		EInitPriv:      eInitPrivHex,
		EInitPub:       hex.EncodeToString(eInitPub),
		ERespPriv:      eRespPrivHex,
		ERespPub:       hex.EncodeToString(eRespPub),
		SC:             scHex,
		M1Payload:      m1Payload,
		M2Payload:      m2Payload,
		P:              pHex,
		M1:             hex.EncodeToString(m1),
		M2:             hex.EncodeToString(m2),
		H:              hex.EncodeToString(hInit),
		C1:             hex.EncodeToString(c1),
		C1N1:           hex.EncodeToString(c1n1),
		C2:             hex.EncodeToString(c2),
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(f); err != nil {
		die(err)
	}

	if *outPath == "" {
		if _, err := io.Copy(os.Stdout, &buf); err != nil {
			die(err)
		}
		return
	}
	if err := os.WriteFile(*outPath, buf.Bytes(), 0644); err != nil {
		die(err)
	}
}

func die(err error) {
	fmt.Fprintf(os.Stderr, "e2e-fixture-gen: %v\n", err)
	os.Exit(1)
}
