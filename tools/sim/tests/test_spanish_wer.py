from molty_sim.spanish_wer import edits, tokens


def test_spanish_numbers_and_spelled_acronym_match():
    assert tokens("¿Mirá el P.R.? Hace 22 grados.") == tokens("Mira el pe erre. Hace veintidós grados.")


def test_spanish_normalization_keeps_voseo_and_enye_distinct():
    assert edits(tokens("Querés el caño"), tokens("Quieres el cano")) == [
        ("queres", "quieres"), ("caño", "cano"),
    ]


def test_error_alignment_includes_insertions_and_deletions():
    assert edits("a b c d".split(), "x a b d".split()) == [("", "x"), ("c", "")]
