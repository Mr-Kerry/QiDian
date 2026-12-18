import sys, json, os
from rapid_table import RapidTable, RapidTableInput, ModelType

path = sys.argv[1]
table = RapidTable(RapidTableInput(model_type=ModelType.SLANETPLUS))
result = table(path)
html = (result.pred_htmls or [""])[0]
print(json.dumps({"ok": True, "html": html}, ensure_ascii=False))
