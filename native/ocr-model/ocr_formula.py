import sys, json
from rapid_latex_ocr import LaTeXOCR
path = sys.argv[1]
model = LaTeXOCR()
latex, score = model(path)
print(json.dumps({"ok": True, "latex": latex, "score": score}, ensure_ascii=False))
