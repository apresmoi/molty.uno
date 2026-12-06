// SPDX-License-Identifier: MIT
package seal

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
)

const (
	cueMaxChars = 24
	MaxSayMarks = 16
)

var cueNames = map[string]bool{
	"idle": true, "listening": true, "thinking": true, "speaking": true,
	"happy": true, "sleepy": true, "surprised": true, "working": true,
	"wiggle": true, "nod": true, "shake_head": true, "bounce": true,
	"peek": true, "glance_left": true, "glance_right": true, "blink": true,
	"wobble": true, "stretch": true, "look_up": true, "yawn": true,
	"inspect": true, "paddle": true,
}

// CueMark is one [word, name] mark extracted from inline cues, marshaling as a JSON 2-tuple.
type CueMark struct {
	Word int
	Name string
}

func (m CueMark) MarshalJSON() ([]byte, error) { return CanonicalJSON([]any{m.Word, m.Name}) }

func (m *CueMark) UnmarshalJSON(data []byte) error {
	var pair [2]json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil {
		return newErr(CodeBadSeal, "cue mark must be a [word, name] tuple")
	}
	if err := json.Unmarshal(pair[0], &m.Word); err != nil {
		return newErr(CodeBadSeal, "invalid cue mark word")
	}
	if err := json.Unmarshal(pair[1], &m.Name); err != nil {
		return newErr(CodeBadSeal, "invalid cue mark name")
	}
	return nil
}

type ParsedCues struct {
	Text  string    `json:"text"`
	Marks []CueMark `json:"marks"`
}

func isASCIIWs(r rune) bool {
	return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\v' || r == '\f'
}

// Matches JS String.prototype.trim() across all Unicode code points (includes U+FEFF, excludes U+0085).
func isJSTrimSpace(r rune) bool {
	return r == '\ufeff' || (r != '\u0085' && unicode.IsSpace(r))
}

func normalizeCueName(raw string) string {
	s := strings.TrimFunc(raw, isJSTrimSpace)
	var b strings.Builder
	inSep := false
	for _, r := range s {
		if r == ' ' || r == '\t' || r == '-' {
			if !inSep {
				b.WriteByte('_')
				inSep = true
			}
			continue
		}
		inSep = false
		if r >= 'A' && r <= 'Z' {
			b.WriteByte(byte(r + ('a' - 'A')))
		} else if r == '\u212a' { // Kelvin sign lowercases to ASCII 'k' in JS String.prototype.toLowerCase()
			b.WriteByte('k')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// ParseCues strips inline [mood] / [action] cues and returns clean text plus marks,
// matching services/relay/src/core/speech.ts and skills/molty/scripts/lib/seal.mjs.
func ParseCues(text string) ParsedCues {
	runes := []rune(text)
	out := make([]rune, 0, len(runes))
	cut := false
	type foundMark struct {
		pos  int
		name string
	}
	var found []foundMark

	appendRune := func(c rune) {
		if cut && isASCIIWs(c) && (len(out) == 0 || isASCIIWs(out[len(out)-1])) {
			if c != '\n' && c != '\r' {
				return
			}
			end := len(out)
			for end > 0 && (out[end-1] == ' ' || out[end-1] == '\t') {
				end--
			}
			out = out[:end]
			for idx := range found {
				if found[idx].pos > end {
					found[idx].pos = end
				}
			}
		}
		out = append(out, c)
		if !isASCIIWs(c) {
			cut = false
		}
	}

	for i := 0; i < len(runes); {
		c := runes[i]
		if c == '\\' && i+1 < len(runes) && (runes[i+1] == '[' || runes[i+1] == ']') {
			appendRune(runes[i+1])
			i += 2
			continue
		}
		if c == ']' {
			cut = true
			i++
			continue
		}
		if c != '[' {
			appendRune(c)
			i++
			continue
		}
		closeIdx, utf16Units := -1, 0
		for j := i + 1; j < len(runes); j++ {
			d := runes[j]
			if d == ']' {
				if j > i+1 {
					closeIdx = j
				}
				break
			}
			if d == '[' || d == '\n' || d == '\r' || (d == '\\' && j+1 < len(runes) && (runes[j+1] == '[' || runes[j+1] == ']')) {
				break
			}
			if d > 0xFFFF {
				utf16Units += 2
			} else {
				utf16Units++
			}
			if utf16Units > cueMaxChars {
				break
			}
		}
		if closeIdx < 0 {
			cut = true
			i++
			continue
		}
		if name := normalizeCueName(string(runes[i+1 : closeIdx])); cueNames[name] {
			found = append(found, foundMark{pos: len(out), name: name})
		}
		cut = true
		i = closeIdx + 1
	}

	lead, trail := 0, len(out)
	for lead < trail && isJSTrimSpace(out[lead]) {
		lead++
	}
	for trail > lead && isJSTrimSpace(out[trail-1]) {
		trail--
	}
	resRunes := out[lead:trail]
	for idx := range found {
		found[idx].pos = max(0, found[idx].pos-lead)
	}
	var starts []int
	for k := 0; k < len(resRunes); k++ {
		if !isASCIIWs(resRunes[k]) && (k == 0 || isASCIIWs(resRunes[k-1])) {
			starts = append(starts, k)
		}
	}
	marks := make([]CueMark, 0, len(found))
	seen := make(map[string]bool)
	for _, f := range found {
		word := 0
		for word < len(starts) && starts[word] < f.pos {
			word++
		}
		key := fmt.Sprintf("%d:%s", word, f.name)
		if seen[key] {
			continue
		}
		seen[key] = true
		marks = append(marks, CueMark{Word: word, Name: f.name})
		if len(marks) == MaxSayMarks {
			break
		}
	}
	return ParsedCues{Text: string(resRunes), Marks: marks}
}
