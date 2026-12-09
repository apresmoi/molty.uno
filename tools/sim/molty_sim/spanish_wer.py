"""Audit Spanish phone transcripts without the English aligner's alphabet."""

from __future__ import annotations

import re
import unicodedata

VOWEL_ACCENTS = str.maketrans("áéíóú", "aeiou")
NUMBERS = (
    "cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince "
    "dieciseis diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres "
    "veinticuatro veinticinco veintiseis veintisiete veintiocho veintinueve"
).split()
TENS = ("", "", "veinte", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa")


def tokens(text: str, *, normalize: bool = True) -> list[str]:
    text = unicodedata.normalize("NFC", text.casefold())
    if not normalize:
        return re.findall(r"[^\W_]+", text)
    text = text.translate(VOWEL_ACCENTS)
    words = re.findall(r"[^\W_]+", text)
    text = re.sub(r"\b(?:pe erre|p r)\b", "pr", " ".join(words))
    result = []
    for word in text.split():
        if word.isascii() and word.isdecimal() and len(word) <= 2:
            number = int(word)
            if number < 30:
                result.append(NUMBERS[number])
            else:
                tens, units = divmod(number, 10)
                result.append(TENS[tens])
                if units:
                    result.extend(("y", NUMBERS[units]))
        else:
            result.append(word)
    return result


def edits(reference: list[str], hypothesis: list[str]) -> list[tuple[str, str]]:
    """One minimum-cost word alignment, preferring substitutions on ties."""
    distance = [[i + j for j in range(len(hypothesis) + 1)] for i in range(len(reference) + 1)]
    for i, expected in enumerate(reference, 1):
        for j, observed in enumerate(hypothesis, 1):
            distance[i][j] = min(
                distance[i - 1][j - 1] + (expected != observed),
                distance[i - 1][j] + 1,
                distance[i][j - 1] + 1,
            )
    i, j = len(reference), len(hypothesis)
    changes = []
    while i or j:
        if i and j and distance[i][j] == distance[i - 1][j - 1] + (reference[i - 1] != hypothesis[j - 1]):
            if reference[i - 1] != hypothesis[j - 1]:
                changes.append((reference[i - 1], hypothesis[j - 1]))
            i -= 1
            j -= 1
        elif i and distance[i][j] == distance[i - 1][j] + 1:
            changes.append((reference[i - 1], ""))
            i -= 1
        else:
            changes.append(("", hypothesis[j - 1]))
            j -= 1
    return changes[::-1]
