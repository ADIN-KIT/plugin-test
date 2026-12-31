#!/usr/bin/env python3
"""원본과 리포트 파일의 합계, 누락, 중복을 대조한다. 파일 내용은 외부로 전송하지 않는다.

사용 예: verify.py 원본.csv 리포트.csv --key 키워드ID --metrics 비용 전환=전환수
열 이름이 서로 다르면 원본열=리포트열 형식으로 지정한다.
"""
import argparse
import csv
import io
import json
from collections import Counter
from decimal import Decimal, InvalidOperation
from pathlib import Path

LIMIT = 20  # 결과가 길어지지 않도록 목록은 앞부분만 표시하고 전체 건수를 함께 적는다.


def load(path):
    if Path(path).suffix.lower() in (".xlsx", ".xlsm"):
        try:
            import openpyxl
        except ImportError:
            raise SystemExit("엑셀 파일을 읽을 수 없어요. CSV로 저장한 뒤 다시 실행해 주세요.")
        sheet = openpyxl.load_workbook(path, data_only=True, read_only=True).active
        head, *rows = [list(r) for r in sheet.iter_rows(values_only=True)]
        return [dict(zip([str(h).strip() for h in head], r)) for r in rows if any(v is not None for v in r)]
    raw = Path(path).read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp949")
    return [{(k or "").strip(): v for k, v in r.items()} for r in csv.DictReader(io.StringIO(text))]


def number(value):
    try:
        n = Decimal(str(value).replace(",", "").replace("₩", "").replace("원", "").strip())
        return n if n.is_finite() else None
    except InvalidOperation:
        return None


def pair(text):
    a, _, b = text.partition("=")
    return a, b or a


def listing(items):
    items = list(items)
    return {"count": len(items), "items": items[:LIMIT]}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("source")
    p.add_argument("report")
    p.add_argument("--key", required=True)
    p.add_argument("--metrics", nargs="+", required=True)
    a = p.parse_args()
    src, rep = load(a.source), load(a.report)
    key, metrics = pair(a.key), [pair(m) for m in a.metrics]
    for rows, i, where in ((src, 0, "원본"), (rep, 1, "리포트")):
        if not rows:
            raise SystemExit(f"{where}에 데이터 행이 없어요.")
        lost = [c for c in [key[i], *[m[i] for m in metrics]] if c not in rows[0]]
        if lost:
            raise SystemExit(f"{where}에서 열을 찾지 못했어요: {', '.join(lost)}. 실제 열: {', '.join(rows[0])}")

    invalid, totals = [], []

    def total(rows, col, where):
        s = Decimal(0)
        for i, r in enumerate(rows, 2):
            n = number(r[col])
            if n is None:
                invalid.append({"where": where, "row": i, "column": col, "value": r[col]})
            else:
                s += n
        return s

    for x, y in metrics:
        s, r = total(src, x, "원본"), total(rep, y, "리포트")
        totals.append({"metric": x, "source": str(s), "report": str(r), "difference": str(r - s), "match": r == s})

    def keys(rows, col):
        return [str(r[col]).strip() for r in rows if r[col] is not None and str(r[col]).strip()]

    # 키가 빈 행의 합계는 리포트에서 제외된 행이 차이의 원인인지 확인할 때 사용한다.
    def empty(rows, i):
        lines = [(n, r) for n, r in enumerate(rows, 2) if r[key[i]] is None or not str(r[key[i]]).strip()]
        return {"count": len(lines), "rows": [n for n, _ in lines[:LIMIT]], "totals": {m[0]: str(sum((number(r[m[i]]) or Decimal(0) for _, r in lines), Decimal(0))) for m in metrics}}

    ks, kr = Counter(keys(src, key[0])), Counter(keys(rep, key[1]))

    # 행마다 값을 비교해 합계가 우연히 일치하는 경우도 확인한다.
    def by_key(rows, i):
        out = {}
        for r in rows:
            k = str(r[key[i]] or "").strip()
            if k:
                out.setdefault(k, [Decimal(0)] * len(metrics))
                out[k] = [v + (number(r[m[i]]) or 0) for v, m in zip(out[k], metrics)]
        return out

    vs, vr = by_key(src, 0), by_key(rep, 1)
    changed = [{"key": k, "metric": m[0], "source": str(x), "report": str(y)} for k in vs if k in vr for m, x, y in zip(metrics, vs[k], vr[k]) if x != y]
    print(json.dumps({
        "rows": {"source": len(src), "report": len(rep)},
        "totals": totals,
        "missingInReport": listing(k for k in ks if k not in kr),
        "onlyInReport": listing(k for k in kr if k not in ks),
        "duplicateInReport": listing(k for k, n in kr.items() if n > max(1, ks[k])),
        "differentValues": listing(changed),
        "emptyKeyRows": {"source": empty(src, 0), "report": empty(rep, 1)},
        "invalidNumbers": listing(invalid),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
