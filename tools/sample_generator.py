#!/usr/bin/env python3
"""
PerceptaForge — sample_generator.py
----------------------------------------------------------------------------
Standalone, standard-library-only sample data generator + local NDJSON stream
server for the PerceptaForge training monitor.

It speaks the SAME wire schema as src/sampleData.js (one JSON object per line):
    {"v":1,"type":"metric","seq":N,"session":S,"round":R,"micro":M,"burst":B,
     "loss":x,"accuracy":y,"classes":[...],"confusion":[[...]],"total":T}
plus {"type":"reset","classes":[...]} for the 3->5 class-change scenario and a
terminal {"type":"done",...}.

Examples:
    python tools/sample_generator.py generate --out data/sample_metrics.jsonl
    python tools/sample_generator.py generate --scenario class-change \
        --out data/sample_metrics_class-change.jsonl
    python tools/sample_generator.py serve --port 8765
    # then open http://127.0.0.1:8765/ and choose source "HTTP NDJSON 流"

The Node generator (tools/sample_generator.js) is the canonical, zero-extra-
runtime path and is what the in-page built-in source mirrors; this Python
variant is provided for Python-centric acceptance environments.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

REPO_ROOT = Path(__file__).resolve().parent.parent

CLASS_SETS = {
    "three": ["cat", "dog", "bird"],
    "four": ["cat", "dog", "bird", "fish"],
    "five": ["cat", "dog", "bird", "fish", "rabbit"],
    "eight": ["zero", "one", "two", "three", "four", "five", "six", "seven"],
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jsonl": "application/x-ndjson; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


def mulberry32(seed: int):
    a = seed & 0xFFFFFFFF

    def nxt() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = (a ^ (a >> 15)) * (1 | a) & 0xFFFFFFFF
        t = (t + ((t ^ (t >> 7)) * (61 | t))) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return nxt


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def r3(v):
    return round(v, 3)


def build_round_matrix(rng, classes, round_idx, epoch_total, acc_target):
    k = len(classes)
    total_pred = 160 + min(round_idx, epoch_total) * 6
    row_totals = []
    for i in range(k):
        base = total_pred // k
        rem = total_pred - base * k
        rt = base + (1 if i < rem else 0) + round((rng() - 0.5) * 2)
        row_totals.append(max(8, rt))
    diff = total_pred - sum(row_totals)
    row_totals[0] = max(8, row_totals[0] + diff)

    matrix = []
    for r in range(k):
        bias = (rng() - 0.5) * 0.18 + (0.02 if r == r % k else 0.0)
        recall = clamp(acc_target + bias + (rng() - 0.5) * 0.03, 0.04, 0.995)
        correct = round(row_totals[r] * recall)
        row = [0] * k
        row[r] = correct
        remaining = row_totals[r] - correct
        weights = []
        wsum = 0.0
        for c in range(k):
            if c == r:
                weights.append(0.0)
                continue
            dist = abs(c - r)
            w = (1.0 / (1 + dist * 1.6)) * (0.7 + rng() * 0.6)
            weights.append(w)
            wsum += w
        assigned = 0
        for c in range(k):
            if c == r:
                continue
            share = math.floor(remaining * weights[c] / wsum) if wsum > 0 else 0
            row[c] = share
            assigned += share
        left = remaining - assigned
        if left > 0:
            best, best_w = -1, -1.0
            for c in range(k):
                if c != r and weights[c] > best_w:
                    best_w, best = weights[c], c
            if best >= 0:
                row[best] += left
        matrix.append(row)
    return matrix


def matrix_total(m):
    return sum(sum(row) for row in m)


def generate_records(seed=20261207, scenario="fixed", epochs=36, burst=10,
                     change_after=8, classes=None):
    rng = mulberry32(seed)
    seq = 0
    records = []

    def push(rec):
        nonlocal seq
        rec["v"] = 1
        rec["seq"] = seq
        seq += 1
        records.append(rec)

    def run_session(session, labels, round_count, prev_loss=None, prev_acc=None):
        k = len(labels)
        loss_carry = prev_loss if prev_loss is not None else math.log(k) + 0.75
        acc_carry = prev_acc if prev_acc is not None else clamp(0.22 + (0.1 if k == 3 else 0.0), 0, 0.5)
        for r in range(1, round_count + 1):
            acc_target = clamp(0.30 + 0.66 * (1 - math.exp(-r / 8.5)) + (rng() - 0.5) * 0.02,
                               0.05, 0.985)
            loss_target = max(0.08, (math.log(k) + 0.55) * math.exp(-r / 7.5) + 0.10
                              + (rng() - 0.5) * 0.03)
            final_matrix = build_round_matrix(rng, labels, r, round_count, acc_target)
            for m in range(burst):
                f = (m + 1) / burst
                ease = 1 - (1 - f) ** 2
                if m == burst - 1:
                    confusion = [row[:] for row in final_matrix]
                else:
                    confusion = [[math.floor(v * f) for v in row] for row in final_matrix]
                loss = r3(loss_carry + (loss_target - loss_carry) * ease + (rng() - 0.5) * 0.004)
                acc = r3(clamp(acc_carry + (acc_target - acc_carry) * ease, 0, 1))
                push({
                    "type": "metric", "session": session, "round": r, "micro": m,
                    "burst": burst, "loss": loss, "accuracy": acc,
                    "classes": labels[:], "confusion": confusion,
                    "total": matrix_total(confusion),
                })
            loss_carry, acc_carry = loss_target, acc_target

    if scenario == "class-change":
        first = CLASS_SETS["three"]
        run_session(0, first, change_after)
        push({
            "type": "reset", "session": 1, "round": 1, "reason": "class-set-changed",
            "classes": CLASS_SETS["five"][:], "previousClasses": first[:],
        })
        run_session(1, CLASS_SETS["five"], max(1, epochs - change_after))
    else:
        labels = classes if classes else CLASS_SETS["four"]
        run_session(0, labels, epochs)

    push({"type": "done", "session": 1 if scenario == "class-change" else 0,
          "reason": "generator-complete"})
    return records


def schedule_delay(prev, nxt, round_gap=420, micro_gap=6, reset_gap=800):
    if nxt is None:
        return 0
    if nxt.get("type") == "reset":
        return reset_gap
    if prev is not None and prev.get("type") == "reset":
        return reset_gap
    if nxt.get("type") == "done":
        return 0
    if nxt.get("micro", 0) == 0:
        if prev is not None and prev.get("type") == "metric" and prev.get("round") == nxt.get("round"):
            return micro_gap
        return round_gap
    return micro_gap


def write_jsonl(records, out_path: Path):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return out_path.stat().st_size


def build_options_from_query(q: dict):
    def first(key, default=None):
        return q.get(key, [default])[0]

    scenario_raw = first("scenario", "fixed")
    scenario = "class-change" if scenario_raw == "class-change" else "fixed"
    classes = None
    if scenario_raw in ("three", "five", "eight"):
        classes = CLASS_SETS[scenario_raw]
    return {
        "seed": int(first("seed", "20261207")),
        "scenario": scenario,
        "epochs": max(1, int(first("epochs", "36"))),
        "burst": max(1, int(first("burst", "10"))),
        "change_after": max(1, int(first("changeAfter", "8"))),
        "classes": classes,
        "round_gap": int(first("roundMs", first("roundGapMs", "420"))),
        "micro_gap": int(first("microMs", first("microGapMs", "6"))),
        "reset_gap": int(first("resetMs", first("resetGapMs", "800"))),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "PerceptaForgeSample/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[py-sample] %s - %s\n" % (self.address_string(), fmt % args))

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        pathname = parsed.path
        q = parse_qs(parsed.query)
        try:
            if pathname == "/api/health":
                self._send_json({"ok": True, "service": "perceptaforge-py-sample-stream",
                                 "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
                return
            if pathname == "/api/metrics":
                opts = build_options_from_query(q)
                recs = generate_records(**{k: v for k, v in opts.items()
                                          if k in ("seed", "scenario", "epochs", "burst",
                                                   "change_after", "classes")})
                self._send_json(recs)
                return
            if pathname == "/api/stream":
                self._stream(q)
                return
            self._static(pathname)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:  # noqa: BLE001
            try:
                self._send_json({"error": str(exc)}, status=500)
            except Exception:
                pass

    def _stream(self, q):
        opts = build_options_from_query(q)
        recs = generate_records(
            seed=opts["seed"], scenario=opts["scenario"], epochs=opts["epochs"],
            burst=opts["burst"], change_after=opts["change_after"], classes=opts["classes"])
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        prev = None
        for rec in recs:
            delay = schedule_delay(prev, rec, opts["round_gap"], opts["micro_gap"], opts["reset_gap"])
            if delay > 0:
                time.sleep(delay / 1000.0)
            line = json.dumps(rec, ensure_ascii=False) + "\n"
            try:
                self.wfile.write(line.encode("utf-8"))
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return
            prev = rec

    def _static(self, pathname):
        root = self.server.root  # type: ignore[attr-defined]
        rel = "/" if pathname == "/" else pathname
        target = (root / rel.lstrip("/")).resolve()
        try:
            target.relative_to(root.resolve())
        except ValueError:
            self.send_error(403, "Forbidden")
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            self.send_error(404, "Not found: %s" % pathname)
            return
        body = target.read_bytes()
        ext = target.suffix.lower()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache" if ext == ".html" else "public, max-age=60")
        self.end_headers()
        self.wfile.write(body)


def cmd_generate(args):
    scenario_raw = args.scenario
    scenario = "class-change" if scenario_raw == "class-change" else "fixed"
    classes = CLASS_SETS[scenario_raw] if scenario_raw in ("three", "five", "eight") else None
    records = generate_records(seed=args.seed, scenario=scenario, epochs=args.epochs,
                               burst=args.burst, change_after=args.change_after, classes=classes)
    out = Path(args.out).resolve() if args.out else REPO_ROOT / "data" / "sample_metrics.jsonl"
    size = write_jsonl(records, out)
    metrics = sum(1 for r in records if r["type"] == "metric")
    resets = sum(1 for r in records if r["type"] == "reset")
    print("[py-sample] wrote %s" % out)
    print("[py-sample] scenario=%s seed=%s epochs=%s burst=%s" %
          (scenario_raw, args.seed, args.epochs, args.burst))
    print("[py-sample] records=%d (metric=%d, reset=%d) bytes=%d" %
          (len(records), metrics, resets, size))


def cmd_serve(args):
    root = Path(args.root).resolve() if args.root else REPO_ROOT
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.root = root  # type: ignore[attr-defined]
    print("╔══════════════════════════════════════════════════════════╗")
    print("║  PerceptaForge Python sample server (stdlib only)       ║")
    print("╠══════════════════════════════════════════════════════════╣")
    print("║  Dashboard : http://%s:%d/" % (args.host, args.port))
    print("║  NDJSON    : http://%s:%d/api/stream" % (args.host, args.port))
    print("║  Snapshot  : http://%s:%d/api/metrics" % (args.host, args.port))
    print("║  Root      : %s" % root)
    print("║  Stop      : Ctrl+C")
    print("╚══════════════════════════════════════════════════════════╝")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[py-sample] shutting down…")
        server.shutdown()


def main(argv=None):
    parser = argparse.ArgumentParser(description="PerceptaForge sample data generator / stream server")
    sub = parser.add_subparsers(dest="command")

    g = sub.add_parser("generate", help="write deterministic JSONL sample file")
    g.add_argument("--out", default=None)
    g.add_argument("--scenario", default="fixed",
                   choices=["fixed", "class-change", "three", "five", "eight"])
    g.add_argument("--seed", type=int, default=20261207)
    g.add_argument("--epochs", type=int, default=36)
    g.add_argument("--burst", type=int, default=10)
    g.add_argument("--change-after", type=int, default=8)
    g.set_defaults(func=cmd_generate)

    s = sub.add_parser("serve", help="serve dashboard + /api/stream")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8765)
    s.add_argument("--root", default=None)
    s.set_defaults(func=cmd_serve)

    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 0
    args.func(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
