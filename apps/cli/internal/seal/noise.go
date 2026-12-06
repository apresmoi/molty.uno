// SPDX-License-Identifier: MIT
package seal

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
)

const ProtocolName = "Noise_NNpsk0_25519_AESGCM_SHA256"

func Zeroize(b []byte) { clear(b) }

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

func newGCM(key []byte, errCode string) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, newErr(errCode, err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, newErr(errCode, err.Error())
	}
	return gcm, nil
}

func aesGCMEncrypt(key, nonce, ad, plaintext []byte, errCode string) ([]byte, error) {
	gcm, err := newGCM(key, errCode)
	if err != nil {
		return nil, err
	}
	return gcm.Seal(nil, nonce, plaintext, ad), nil
}

func aesGCMDecrypt(key, nonce, ad, ctAndTag []byte, errCode string) ([]byte, error) {
	if len(ctAndTag) < GCMTagBytes {
		return nil, newErr(errCode, "ciphertext too short")
	}
	gcm, err := newGCM(key, errCode)
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, nonce, ctAndTag, ad)
	if err != nil {
		return nil, newErr(errCode, "AEAD verification failed")
	}
	return pt, nil
}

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
	return out1, out2, hmacSHA256(tempKey, out2, []byte{0x03})
}

func noiseNonce(n uint64) []byte {
	var nonce [12]byte
	binary.BigEndian.PutUint64(nonce[4:], n)
	return nonce[:]
}

func noiseAEADEncrypt(key []byte, nonce uint64, ad, plaintext []byte) ([]byte, error) {
	return aesGCMEncrypt(key, noiseNonce(nonce), ad, plaintext, CodeBadInvite)
}

type noiseState struct {
	h, ck, k, psk, ePriv, ePub, rePub []byte
	n                                 uint64
}

func (hs *noiseState) mixHash(data []byte) { hs.h = sha256Sum(hs.h, data) }

func (hs *noiseState) mixKey(ikm []byte) {
	ck, tempK, _ := noiseHKDF(hs.ck, ikm, 2)
	Zeroize(hs.ck)
	Zeroize(hs.k)
	hs.ck, hs.k, hs.n = ck, tempK, 0
}

func (hs *noiseState) mixKeyAndHash(ikm []byte) {
	ck, tempH, tempK := noiseHKDF(hs.ck, ikm, 3)
	Zeroize(hs.ck)
	Zeroize(hs.k)
	hs.ck = ck
	hs.mixHash(tempH)
	Zeroize(tempH)
	hs.k, hs.n = tempK, 0
}

func (hs *noiseState) encryptAndHash(plaintext []byte) ([]byte, error) {
	ct, err := noiseAEADEncrypt(hs.k, hs.n, hs.h, plaintext)
	if err != nil {
		return nil, err
	}
	hs.n++
	hs.mixHash(ct)
	return ct, nil
}

func (hs *noiseState) decryptAndHash(ciphertext []byte) ([]byte, error) {
	pt, err := aesGCMDecrypt(hs.k, noiseNonce(hs.n), hs.h, ciphertext, CodeBadInvite)
	if err != nil {
		return nil, err
	}
	hs.n++
	hs.mixHash(ciphertext)
	return pt, nil
}

func (hs *noiseState) erase() {
	if hs == nil {
		return
	}
	Zeroize(hs.ck)
	Zeroize(hs.k)
	Zeroize(hs.psk)
	Zeroize(hs.ePriv)
}

func noiseInit(psk, prologue []byte) (*noiseState, error) {
	if len(psk) != 32 {
		return nil, newErr(CodeBadInvite, "psk must be 32 bytes")
	}
	h := []byte(ProtocolName)
	hs := &noiseState{h: h, ck: append([]byte(nil), h...), psk: append([]byte(nil), psk...)}
	hs.mixHash(prologue)
	return hs, nil
}

func noiseWriteM1(hs *noiseState, payload, ephemeralPrivOpt []byte) ([]byte, error) {
	hs.mixKeyAndHash(hs.psk)
	ePriv, err := pickRand(ephemeralPrivOpt, 32, CodeBadInvite)
	if err != nil {
		hs.erase()
		return nil, err
	}
	hs.ePriv = ePriv
	ePub, err := X25519PublicKey(ePriv)
	if err != nil {
		hs.erase()
		return nil, err
	}
	hs.ePub = ePub
	hs.mixHash(ePub)
	hs.mixKey(ePub)
	ct, err := hs.encryptAndHash(payload)
	if err != nil {
		hs.erase()
		return nil, err
	}
	return append(append(make([]byte, 0, len(ePub)+len(ct)), ePub...), ct...), nil
}

func noiseReadM1(hs *noiseState, m1 []byte) ([]byte, error) {
	if len(m1) < 32+GCMTagBytes {
		hs.erase()
		return nil, newErr(CodeBadInvite, "m1 too short")
	}
	hs.mixKeyAndHash(hs.psk)
	hs.rePub = append([]byte(nil), m1[:32]...)
	hs.mixHash(hs.rePub)
	hs.mixKey(hs.rePub)
	pt, err := hs.decryptAndHash(m1[32:])
	if err != nil {
		hs.erase()
		return nil, err
	}
	return pt, nil
}

type noiseSplitResult struct {
	M2, Payload, H, K1, K2 []byte
}

func (hs *noiseState) mixDH(priv, pub []byte) error {
	dh, err := X25519DH(priv, pub)
	if err != nil {
		return err
	}
	hs.mixKey(dh)
	Zeroize(dh)
	return nil
}

func noiseWriteM2(hs *noiseState, payload, ephemeralPrivOpt []byte) (*noiseSplitResult, error) {
	defer hs.erase()
	ePriv, err := pickRand(ephemeralPrivOpt, 32, CodeBadInvite)
	if err != nil {
		return nil, err
	}
	hs.ePriv = ePriv
	ePub, err := X25519PublicKey(ePriv)
	if err != nil {
		return nil, err
	}
	hs.ePub = ePub
	hs.mixHash(ePub)
	hs.mixKey(ePub)
	if err := hs.mixDH(ePriv, hs.rePub); err != nil {
		return nil, err
	}
	ct, err := hs.encryptAndHash(payload)
	if err != nil {
		return nil, err
	}
	k1, k2, _ := noiseHKDF(hs.ck, nil, 2)
	m2 := append(append(make([]byte, 0, len(ePub)+len(ct)), ePub...), ct...)
	return &noiseSplitResult{M2: m2, H: append([]byte(nil), hs.h...), K1: k1, K2: k2}, nil
}

func noiseReadM2(hs *noiseState, m2 []byte) (*noiseSplitResult, error) {
	defer hs.erase()
	if len(m2) < 32+GCMTagBytes {
		return nil, newErr(CodeBadInvite, "m2 too short")
	}
	hs.rePub = append([]byte(nil), m2[:32]...)
	hs.mixHash(hs.rePub)
	hs.mixKey(hs.rePub)
	if err := hs.mixDH(hs.ePriv, hs.rePub); err != nil {
		return nil, err
	}
	payload, err := hs.decryptAndHash(m2[32:])
	if err != nil {
		return nil, err
	}
	k1, k2, _ := noiseHKDF(hs.ck, nil, 2)
	return &noiseSplitResult{Payload: payload, H: append([]byte(nil), hs.h...), K1: k1, K2: k2}, nil
}

type DerivedKeys struct {
	Root, Kid, KConf, KRcpt, KSc, KNotes []byte
	KidHex                               string
}

func DeriveRootAndSubkeys(h, k1, k2 []byte) (*DerivedKeys, error) {
	if len(h) != 32 || len(k1) != 32 || len(k2) != 32 {
		return nil, newErr(CodeBadInvite, "h, k1 and k2 must be 32 bytes each")
	}
	ikm := append(append(make([]byte, 0, 64), k1...), k2...)
	root := hkdfSHA256(h, ikm, "molty/1 root", 32)
	Zeroize(ikm)
	kid := sha256Sum([]byte("molty/1 kid"), h)[:8]
	return &DerivedKeys{
		Root: root, Kid: kid, KidHex: hex.EncodeToString(kid),
		KConf:  hkdfSHA256(nil, root, "molty/1 confirm", 32),
		KRcpt:  hkdfSHA256(nil, root, "molty/1 receipt", 32),
		KSc:    hkdfSHA256(nil, root, "molty/1 sc", 32),
		KNotes: hkdfSHA256(nil, root, "molty/1 notes", 32),
	}, nil
}

func deriveDirKey(root, sc []byte, dir byte) []byte {
	if dir == DirD2A {
		return hkdfSHA256(sc, root, "molty/1 d2a", 32)
	}
	return hkdfSHA256(sc, root, "molty/1 a2d", 32)
}

func deriveTrafficMsgKey(root, sc []byte, dir byte, n []byte) []byte {
	kDir := deriveDirKey(root, sc, dir)
	defer Zeroize(kDir)
	return hkdfSHA256(n, kDir, "molty/1 msg", 32)
}

func deriveNotesMsgKey(root, n []byte) []byte {
	kNotes := hkdfSHA256(nil, root, "molty/1 notes", 32)
	defer Zeroize(kNotes)
	return hkdfSHA256(n, kNotes, "molty/1 msg", 32)
}

func DeriveSessionKeys(root, sc []byte) (kA2d, kD2a []byte, err error) {
	if len(root) != 32 || len(sc) != 16 {
		return nil, nil, newErr(CodeBadSeal, "root must be 32 bytes and sc 16 bytes")
	}
	return deriveDirKey(root, sc, DirA2D), deriveDirKey(root, sc, DirD2A), nil
}

func DeriveMessageKey(kDir, n []byte) ([]byte, error) {
	if len(kDir) != 32 || len(n) != 16 {
		return nil, newErr(CodeBadSeal, "kDir must be 32 bytes and n 16 bytes")
	}
	return hkdfSHA256(n, kDir, "molty/1 msg", 32), nil
}
