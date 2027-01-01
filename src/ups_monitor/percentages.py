"""Percentage readings shared by collectors and the monitor."""

from __future__ import annotations

import sys
from typing import Any


def percentage(value: Any, *, battery: bool) -> float | None:
    # Load can exceed the rating. Charge cannot exceed full capacity.
    maximum = 100 if battery else sys.float_info.max
    if type(value) not in (int, float) or not 0 <= value <= maximum:
        return None
    return float(value)
