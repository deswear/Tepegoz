"""Load pre-registered research specs. The JSON files are the frozen rules."""
from __future__ import annotations

import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ARTIFACTS = os.path.join(ROOT, "artifacts")

OFF = {"", "0", "false", "off", "no", "none"}


def load_spec(filename: str) -> dict:
    path = os.path.join(ARTIFACTS, filename)
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def depth_spec() -> dict:
    return load_spec("candidate_depth_oi.json")


def kronos_spec() -> dict:
    return load_spec("candidate_kronos.json")


def timesfm_spec() -> dict:
    return load_spec("candidate_timesfm.json")


def flag_on(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() not in OFF


def flag_value(name: str) -> str:
    return os.environ.get(name, "").strip()
