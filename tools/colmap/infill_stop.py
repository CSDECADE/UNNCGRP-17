"""Offline stop check for local infill on a fixed grid of full 1 m² cells.

Run with a JSON snapshot and --min-rate in target m² per added fleet second.
The snapshot has total_m2, passed_m2, complete, and a list of components.
Each component contains indices (unmet cell IDs) and plans (native v2 infill
objects in preference order, e.g. 3, 2, 1 shot caps). A plan's potential is
an upper bound for that component only. It is not a reconstruction forecast.
Optional reuse_indices mark cells that would pass using already validated
points. Review those points and rebuild the snapshot before planning again.
"""
import argparse
import json
import math
from pathlib import Path


def _number(x, *, integer=False):
    if type(x) not in (int, float) or (integer and type(x) is not int) or not math.isfinite(x) or x < 0:
        raise ValueError("Expected a finite non-negative count or measurement")
    return x


def review(indices, before, after, added_s, min_rate):
    """Assess a completed batch. IDs and occupancy bits must refer to the same grid."""
    import numpy as np

    if _number(added_s) == 0 or _number(min_rate) == 0:
        raise ValueError("A completed batch needs a positive duration and rate threshold")
    a, b = np.asarray(before), np.asarray(after)
    if a.ndim != 2 or a.shape[1] != 100 or a.shape != b.shape or a.dtype != bool or b.dtype != bool:
        raise ValueError("Expected two matching boolean grids with 100 fine cells per m²")
    ids = [_number(i, integer=True) for i in indices]
    if not ids or len(set(ids)) != len(ids) or max(ids) >= len(a) or (a[ids].sum(axis=1) >= 50).any():
        raise ValueError("Target cells must be distinct and deficient before capture")
    lost = int((a & ~b).sum())
    gained = int((b[ids].sum(axis=1) >= 50).sum())
    rate = gained / added_s
    return dict(target_gain_m2=gained, realized_rate=rate, lost_fine_cells=lost,
                action="check_fusion" if lost else "switch_region" if rate < min_rate else "rescan",
                defer_indices=ids if not lost and rate < min_rate else [])


def decide(snapshot, min_rate, *, remaining_s=None, goal_percent=None):
    """Keep the supplied C plan order. Never infer exhaustion from a partial scan."""
    if _number(min_rate) == 0:
        raise ValueError("Provide a positive minimum target gain per second")
    total = _number(snapshot["total_m2"], integer=True)
    passed = _number(snapshot["passed_m2"], integer=True)
    if not total or passed > total or type(snapshot["complete"]) is not bool:
        raise ValueError("Invalid grid area or scan status")
    if goal_percent is not None and not 0 < _number(goal_percent) <= 100:
        raise ValueError("Goal must be in (0, 100]")
    if remaining_s is not None:
        _number(remaining_s)
    previous = snapshot.get("previous")
    if previous and previous["lost_fine_cells"]:
        return dict(action="check_fusion", reason="previous_grid_regressed")
    if passed == total or (goal_percent is not None and passed * 100 >= total * goal_percent):
        return dict(action="stop", reason="goal_met")
    deferred = set(previous["defer_indices"]) if previous else set()
    seen, rows = set(), []
    baseline = None
    for index, region in enumerate(snapshot["components"]):
        ids = [_number(i, integer=True) for i in region["indices"]]
        if not ids or len(set(ids)) != len(ids) or seen.intersection(ids) or max(ids) >= total:
            raise ValueError("Components must contain disjoint, non-empty, in-range cell IDs")
        seen.update(ids)
        if not region["plans"]:
            raise ValueError("An unplanned region is not evidence of infeasibility")
        for variant, plan in enumerate(region["plans"]):
            start = _number(plan["baseline_s"])
            if baseline is not None and not math.isclose(baseline, start, abs_tol=1e-6, rel_tol=0):
                raise ValueError("Proposals have different baseline routes")
            baseline = start
            shots = _number(plan["shots"], integer=True)
            seconds, budget = _number(plan["added_s"]), _number(plan["budget_s"])
            if shots and seconds == 0:
                raise ValueError("Missing added time for proposed shots")
            bound = len(ids) / seconds if shots else None
            if deferred.issuperset(ids):
                reason = "previous_low_return"
            elif not shots:
                reason = "no_shots"
            elif seconds > budget or (remaining_s is not None and seconds > remaining_s):
                reason = "over_budget"
            elif bound < min_rate:
                reason = "upper_bound_too_low"
            else:
                reason = "eligible"
            rows.append(dict(component=index, plan=variant, area_m2=len(ids), shots=shots,
                             added_s=seconds, max_rate=bound, reason=reason))
    if len(seen) > total - passed or (snapshot["complete"] and len(seen) != total - passed):
        raise ValueError("Gap area does not match the reported grid")
    reuse = {_number(i, integer=True) for i in snapshot.get("reuse_indices", [])}
    if not reuse.issubset(seen):
        raise ValueError("Existing evidence must refer to the current gaps")
    if reuse:
        return dict(action="review_existing", recoverable_m2=len(reuse),
                    reason="reassess_gaps_before_new_capture")
    if remaining_s == 0:
        return dict(action="stop", reason="time_exhausted")
    eligible = next((row for row in rows if row["reason"] == "eligible"), None)
    if eligible:
        return dict(action="continue", selected=eligible, plans=rows)
    if not snapshot["complete"]:
        return dict(action="scan_more", reason="partial_scan", plans=rows)
    return dict(action="stop", reason="no_eligible_proposal", plans=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--min-rate", type=float, required=True)
    parser.add_argument("--remaining-s", type=float)
    parser.add_argument("--goal-percent", type=float)
    args = parser.parse_args()
    result = decide(json.loads(args.snapshot.read_bytes()), args.min_rate,
                    remaining_s=args.remaining_s, goal_percent=args.goal_percent)
    print(json.dumps(result, indent=2, allow_nan=False))
