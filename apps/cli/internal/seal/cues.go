// SPDX-License-Identifier: MIT
package seal

import (
	"fmt"
	"strings"
	"unicode"
)

const (
	cueMaxChars = 24
	MaxSayMarks = 16
)

var cueNames = map[string]bool{
	// Moods
	"idle":      true,
	"listening": true,
	"thinking":  true,
	"speaking":  true,
	"happy":     true,
	"sleepy":    true,
	"surprised": true,
	"working":   true,
	// Actions
	"wiggle":       true,
	"nod":          true,
	"shake_head":   true,
	"bounce":       true,
	"peek":         true,
	"glance_left":  true,
	"glance_right": true,
	"blink":        true,
	"wobble":       true,
	"stretch":      true,
	"look_up":      true,
	"yawn":         true,
	"inspect":      true,
	"paddle":       true,
}

// CueMark is one [word, name] mark extracted from inline cues.
type CueMark struct {
	Word int
	Name string
}

// ParsedCues is the result of ParseCues.
type ParsedCues struct {
	Text  string
	Marks []CueMark
}

func isASCIIWs(r rune) bool {
	return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\v' || r == '\f'
}

func normalizeCueName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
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
		b.WriteRune(r)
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

	remove := func() { cut = true }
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
			remove()
			i++
			continue
		}
		if c != '[' {
			appendRune(c)
			i++
			continue
		}
		closeIdx := -1
		for j := i + 1; j <= i+cueMaxChars+1 && j < len(runes); j++ {
			d := runes[j]
			if d == ']' {
				if j > i+1 {
					closeIdx = j
				}
				break
			}
			if d == '[' || d == '\n' || d == '\r' {
				break
			}
			if d == '\\' && j+1 < len(runes) && (runes[j+1] == '[' || runes[j+1] == ']') {
				break
			}
		}
		if closeIdx < 0 {
			remove()
			i++
			continue
		}
		name := normalizeCueName(string(runes[i+1 : closeIdx]))
		if cueNames[name] {
			found = append(found, foundMark{pos: len(out), name: name})
		}
		remove()
		i = closeIdx + 1
	}

	// Trim Unicode whitespace just like JS String.prototype.trim / trimStart.
	lead := 0
	for lead < len(out) && unicode.IsSpace(out[lead]) {
		lead++
	}
	trail := len(out)
	for trail > lead && unicode.IsSpace(out[trail-1]) {
		trail--
	}
	resRunes := out[lead:trail]
	for idx := range found {
		if found[idx].pos > lead {
			found[idx].pos -= lead
		} else {
			found[idx].pos = 0
		}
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
