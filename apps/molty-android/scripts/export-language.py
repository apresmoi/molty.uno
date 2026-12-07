"""Export the phone engine's English and Spanish language scores for Android."""
import struct
import sys

import numpy as np
from py3langid.langid import MODEL_FILE, LanguageIdentifier

model = LanguageIdentifier.from_model_file(MODEL_FILE)
model.set_languages(["en", "es"])
en, es = (model.nb_classes.index(language) for language in ("en", "es"))
with open(sys.argv[1], "wb") as out:
    out.write(b"MLNG")
    out.write(struct.pack("<IIIf", len(model.tk_nextmove), len(model.tk_row), len(model.nb_ptc),
                          float(model.nb_pc[en] - model.nb_pc[es])))
    for values in (model.tk_nextmove, model.tk_row, model.tk_output):
        out.write(np.asarray(values, dtype="<i4").tobytes())
    out.write(np.asarray(model.nb_ptc[:, en] - model.nb_ptc[:, es], dtype="<f4").tobytes())
