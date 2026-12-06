// SPDX-License-Identifier: MIT
package seal

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"io"
)

const ProtocolName = "Noise_NNpsk0_25519_AESGCM_SHA256"

// Zeroize overwrites b with zeros.
func Zeroize(b []byte) {
	clear(b)
}

func isAllZero(b []byte) bool {
	var acc byte
	for _, x := range b {
		acc |= x
	}
	return acc == 0
}

func sha256Sum(parts ...[]byte) []byte {
	h := sha256.New()
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

func hmacSHA256(key []byte, parts ...[]byte) []byte {
	m := hmac.New(sha256.New, key)
	for _, p := range parts {
		m.Write(p)
	}
	return m.Sum(nil)
}

func hkdfSHA256(salt, ikm []byte, info string, length int) []byte {
	out, err := hkdf.Key(sha256.New, ikm, salt, info, length)
	if err != nil {
		panic(err)
	}
	return out
}

// X25519PublicKey derives the 32-byte X25519 public key for a 32-byte private key.
func X25519PublicKey(priv []byte) ([]byte, error) {
	if len(priv) != 32 {
		return nil, newErr(CodeBadInvite, "private key must be 32 bytes")
	}
	k, err := ecdh.X25519().NewPrivateKey(priv)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	return k.PublicKey().Bytes(), nil
}

// X25519DH computes the 32-byte X25519 shared secret and rejects all-zero outputs.
func X25519DH(priv, pub []byte) ([]byte, error) {
	if len(priv) != 32 || len(pub) != 32 {
		return nil, newErr(CodeBadInvite, "X25519 key must be 32 bytes")
	}
	privKey, err := ecdh.X25519().NewPrivateKey(priv)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	pubKey, err := ecdh.X25519().NewPublicKey(pub)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	shared, err := privKey.ECDH(pubKey)
	if err != nil || len(shared) != 32 || isAllZero(shared) {
		Zeroize(shared)
		return nil, newErr(CodeBadInvite, "all-zero X25519 output")
	}
	return shared, nil
}

func noiseHKDF(ck, ikm []byte, numOutputs int) ([]byte, []byte, []byte) {
	tempKey := hmacSHA256(ck, ikm)
	defer Zeroize(tempKey)
	out1 := hmacSHA256(tempKey, []byte{0x01})
	out2 := hmacSHA256(tempKey, out1, []byte{0x02})
	if numOutputs == 2 {
		return out1, out2, nil
	}
	out3 := hmacSHA256(tempKey, out2, []byte{0x03})
	return out1, out2, out3
}

func noiseNonce(n uint64) []byte {
	var nonce [12]byte
	binary.BigEndian.PutUint64(nonce[4:], n)
	return nonce[:]
}

// NoiseAEADEncrypt encrypts with AES-256-GCM using Noise's 4-zero + 8-byte BE nonce.
func NoiseAEADEncrypt(key []byte, nonce uint64, ad, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	return gcm.Seal(nil, noiseNonce(nonce), plaintext, ad), nil
}

// NoiseAEADDecrypt decrypts AES-256-GCM using Noise's 4-zero + 8-byte BE nonce.
func NoiseAEADDecrypt(key []byte, nonce uint64, ad, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) < GCMTagBytes {
		return nil, newErr(CodeBadInvite, "ciphertext too short")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, newErr(CodeBadInvite, err.Error())
	}
	pt, err := gcm.Open(nil, noiseNonce(nonce), ciphertext, ad)
	if err != nil {
		return nil, newErr(CodeBadInvite, "Noise AEAD verification failed")
	}
	return pt, nil
}

// NoiseState holds symmetric state for a Noise_NNpsk0_25519_AESGCM_SHA256 handshake.
type NoiseState struct {
	h     []byte
	ck    []byte
	k     []byte
	n     uint64
	hasK  bool
	psk   []byte
	ePriv []byte
	ePub  []byte
	rePub []byte
}

func (hs *NoiseState) mixHash(data []byte) {
	hs.h = sha256Sum(hs.h, data)
}

func (hs *NoiseState) mixKey(ikm []byte) {
	ck, tempK, _ := noiseHKDF(hs.ck, ikm, 2)
	Zeroize(hs.ck)
	Zeroize(hs.k)
	hs.ck = ck
	hs.k = tempK
	hs.n = 0
	hs.hasK = true
}

func (hs *NoiseState) mixKeyAndHash(ikm []byte) {
	ck, tempH, tempK := noiseHKDF(hs.ck, ikm, 3)
	Zeroize(hs.ck)
	Zeroize(hs.k)
	hs.ck = ck
	hs.mixHash(tempH)
	Zeroize(tempH)
	hs.k = tempK
	hs.n = 0
	hs.hasK = true
}

func (hs *NoiseState) encryptAndHash(plaintext []byte) ([]byte, error) {
	if !hs.hasK {
		hs.mixHash(plaintext)
		return append([]byte(nil), plaintext...), nil
	}
	ct, err := NoiseAEADEncrypt(hs.k, hs.n, hs.h, plaintext)
	if err != nil {
		return nil, err
	}
	hs.n++
	hs.mixHash(ct)
	return ct, nil
}

func (hs *NoiseState) decryptAndHash(ciphertext []byte) ([]byte, error) {
	if !hs.hasK {
		hs.mixHash(ciphertext)
		return append([]byte(nil), ciphertext...), nil
	}
	pt, err := NoiseAEADDecrypt(hs.k, hs.n, hs.h, ciphertext)
	if err != nil {
		return nil, err
	}
	hs.n++
	hs.mixHash(ciphertext)
	return pt, nil
}

func (hs *NoiseState) erase() {
	Zeroize(hs.ck)
	Zeroize(hs.k)
	Zeroize(hs.psk)
	Zeroize(hs.ePriv)
}

// NoiseInit initializes a Noise_NNpsk0_25519_AESGCM_SHA256 handshake state.
func NoiseInit(psk, prologue []byte) (*NoiseState, error) {
	if len(psk) != 32 {
		return nil, newErr(CodeBadInvite, "psk must be 32 bytes")
	}
	proto := []byte(ProtocolName)
	var h []byte
	if len(proto) <= 32 {
		h = make([]byte, 32)
		copy(h, proto)
	} else {
		h = sha256Sum(proto)
	}
	ck := append([]byte(nil), h...)
	pskCopy := append([]byte(nil), psk...)
	hs := &NoiseState{h: h, ck: ck, psk: pskCopy}
	hs.mixHash(prologue)
	return hs, nil
}

func pickEphemeral(opt []byte) ([]byte, error) {
	if len(opt) > 0 {
		if len(opt) != 32 {
			return nil, newErr(CodeBadInvite, "ephemeral key must be 32 bytes")
		}
		return append([]byte(nil), opt...), nil
	}
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

// NoiseWriteM1 writes message 1 (-> psk, e) as initiator.
func NoiseWriteM1(hs *NoiseState, payload, ephemeralPrivOpt []byte) ([]byte, error) {
	hs.mixKeyAndHash(hs.psk)
	ePriv, err := pickEphemeral(ephemeralPrivOpt)
	if err != nil {
		return nil, err
	}
	ePub, err := X25519PublicKey(ePriv)
	if err != nil {
		Zeroize(ePriv)
		return nil, err
	}
	hs.ePriv = ePriv
	hs.ePub = ePub
	hs.mixHash(ePub)
	hs.mixKey(ePub)
	ct, err := hs.encryptAndHash(payload)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(ePub)+len(ct))
	out = append(out, ePub...)
	out = append(out, ct...)
	return out, nil
}

// NoiseReadM1 reads message 1 (-> psk, e) as responder.
func NoiseReadM1(hs *NoiseState, m1 []byte) ([]byte, error) {
	if len(m1) < 32+GCMTagBytes {
		return nil, newErr(CodeBadInvite, "m1 too short")
	}
	hs.mixKeyAndHash(hs.psk)
	rePub := append([]byte(nil), m1[:32]...)
	hs.rePub = rePub
	hs.mixHash(rePub)
	hs.mixKey(rePub)
	return hs.decryptAndHash(m1[32:])
}

// NoiseSplitResult holds the final handshake hash and Noise Split outputs (k1, k2).
type NoiseSplitResult struct {
	M2      []byte
	Payload []byte
	H       []byte
	K1      []byte
	K2      []byte
}

// NoiseWriteM2 writes message 2 (<- e, ee) as responder, returning m2, h, k1, k2 and erasing handshake secrets.
func NoiseWriteM2(hs *NoiseState, payload, ephemeralPrivOpt []byte) (*NoiseSplitResult, error) {
	defer hs.erase()
	ePriv, err := pickEphemeral(ephemeralPrivOpt)
	if err != nil {
		return nil, err
	}
	ePub, err := X25519PublicKey(ePriv)
	if err != nil {
		Zeroize(ePriv)
		return nil, err
	}
	hs.ePriv = ePriv
	hs.ePub = ePub
	hs.mixHash(ePub)
	hs.mixKey(ePub)
	dh, err := X25519DH(ePriv, hs.rePub)
	if err != nil {
		return nil, err
	}
	hs.mixKey(dh)
	Zeroize(dh)
	ct, err := hs.encryptAndHash(payload)
	if err != nil {
		return nil, err
	}
	k1, k2, _ := noiseHKDF(hs.ck, nil, 2)
	h := append([]byte(nil), hs.h...)
	m2 := make([]byte, 0, len(ePub)+len(ct))
	m2 = append(m2, ePub...)
	m2 = append(m2, ct...)
	return &NoiseSplitResult{M2: m2, H: h, K1: k1, K2: k2}, nil
}

// NoiseReadM2 reads message 2 (<- e, ee) as initiator, returning payload, h, k1, k2 and erasing handshake secrets.
func NoiseReadM2(hs *NoiseState, m2 []byte) (*NoiseSplitResult, error) {
	defer hs.erase()
	if len(m2) < 32+GCMTagBytes {
		return nil, newErr(CodeBadInvite, "m2 too short")
	}
	rePub := append([]byte(nil), m2[:32]...)
	hs.rePub = rePub
	hs.mixHash(rePub)
	hs.mixKey(rePub)
	dh, err := X25519DH(hs.ePriv, rePub)
	if err != nil {
		return nil, err
	}
	hs.mixKey(dh)
	Zeroize(dh)
	payload, err := hs.decryptAndHash(m2[32:])
	if err != nil {
		return nil, err
	}
	k1, k2, _ := noiseHKDF(hs.ck, nil, 2)
	h := append([]byte(nil), hs.h...)
	return &NoiseSplitResult{Payload: payload, H: h, K1: k1, K2: k2}, nil
}

// DerivedKeys holds root, kid and subkeys derived after Noise Split.
type DerivedKeys struct {
	Root   []byte
	Kid    []byte
	KidHex string
	KConf  []byte
	KRcpt  []byte
	KSc    []byte
	KNotes []byte
}

// DeriveRootAndSubkeys derives root, kid, K_conf, K_rcpt, K_sc and K_notes from (h, k1, k2).
func DeriveRootAndSubkeys(h, k1, k2 []byte) (*DerivedKeys, error) {
	if len(h) != 32 || len(k1) != 32 || len(k2) != 32 {
		return nil, newErr(CodeBadInvite, "h, k1 and k2 must be 32 bytes each")
	}
	ikm := make([]byte, 64)
	copy(ikm[:32], k1)
	copy(ikm[32:], k2)
	root := hkdfSHA256(h, ikm, "molty/1 root", 32)
	Zeroize(ikm)
	kid := sha256Sum([]byte("molty/1 kid"), h)[:8]
	return &DerivedKeys{
		Root:   root,
		Kid:    kid,
		KidHex: hex.EncodeToString(kid),
		KConf:  hkdfSHA256(nil, root, "molty/1 confirm", 32),
		KRcpt:  hkdfSHA256(nil, root, "molty/1 receipt", 32),
		KSc:    hkdfSHA256(nil, root, "molty/1 sc", 32),
		KNotes: hkdfSHA256(nil, root, "molty/1 notes", 32),
	}, nil
}

// DeriveSessionKeys derives K_a2d and K_d2a for a 16-byte session challenge sc.
func DeriveSessionKeys(root, sc []byte) (kA2d, kD2a []byte, err error) {
	if len(root) != 32 || len(sc) != 16 {
		return nil, nil, newErr(CodeBadSeal, "root must be 32 bytes and sc 16 bytes")
	}
	return hkdfSHA256(sc, root, "molty/1 a2d", 32), hkdfSHA256(sc, root, "molty/1 d2a", 32), nil
}

// DeriveMessageKey derives K_msg = HKDF-SHA256(salt=n, ikm=kDir, info="molty/1 msg").
func DeriveMessageKey(kDir, n []byte) ([]byte, error) {
	if len(kDir) != 32 || len(n) != 16 {
		return nil, newErr(CodeBadSeal, "kDir must be 32 bytes and n 16 bytes")
	}
	return hkdfSHA256(n, kDir, "molty/1 msg", 32), nil
}
