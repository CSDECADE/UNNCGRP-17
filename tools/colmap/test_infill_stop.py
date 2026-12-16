import unittest

import numpy as np

from infill_stop import decide, review


def plan(seconds, shots=3, budget=53.31):
    return dict(added_s=seconds, shots=shots, budget_s=budget, baseline_s=110.244331)


def snapshot(*regions, complete=True):
    return dict(total_m2=10, passed_m2=6, complete=complete,
                components=[dict(indices=ids, plans=plans) for ids, plans in regions])


class InfillStopTest(unittest.TestCase):
    def test_try_shorter_plan_before_skipping_at_exact_rate(self):
        data = snapshot(([0, 1, 2, 3], [plan(6), plan(4, 1)]))
        result = decide(data, 1)
        self.assertEqual(result["action"], "continue")
        self.assertEqual(result["selected"]["plan"], 1)
        self.assertEqual(result["selected"]["max_rate"], 1)
        self.assertEqual(decide(data, 1.1)["reason"], "no_eligible_proposal")

    def test_time_is_for_the_selected_plan_only(self):
        data = snapshot(([0, 1, 2, 3], [plan(6), plan(3, 1)]))
        self.assertEqual(decide(data, .5, remaining_s=3)["selected"]["shots"], 1)
        self.assertEqual(decide(data, .5, remaining_s=0)["reason"], "time_exhausted")
        self.assertEqual(decide(data, .5, goal_percent=60)["reason"], "goal_met")
        self.assertEqual(decide(data, .5, remaining_s=2)["action"], "stop")

    def test_skip_unavailable_and_over_budget_regions(self):
        data = snapshot(([1, 2], [plan(0, 0)]), ([3], [plan(1, 1, .5)]), ([4], [plan(1, 1)]))
        result = decide(data, 1)
        self.assertEqual(result["selected"]["component"], 2)
        self.assertEqual([r["reason"] for r in result["plans"]], ["no_shots", "over_budget", "eligible"])

    def test_partial_search_cannot_claim_exhaustion(self):
        partial = snapshot(([1], [plan(10)]), complete=False)
        self.assertEqual(decide(partial, 1)["action"], "scan_more")
        partial["complete"] = True
        with self.assertRaises(ValueError):
            decide(partial, 1)

    def test_existing_support_pauses_capture_without_claiming_recovery(self):
        data = snapshot(([0, 1, 2, 3], [plan(3)]))
        data["reuse_indices"] = [1, 3, 1]
        result = decide(data, 1)
        self.assertEqual(result["action"], "review_existing")
        self.assertEqual(result["recoverable_m2"], 2)
        self.assertEqual(data["passed_m2"], 6)
        data["reuse_indices"] = [8]
        with self.assertRaises(ValueError):
            decide(data, 1)

    def test_reject_bad_measurements_and_inconsistent_routes(self):
        for bad in [0, -3, float("nan"), float("inf"), False]:
            with self.assertRaises(ValueError):
                decide(snapshot(([1, 2, 3, 4], [plan(bad)])), 1)
        with self.assertRaises(ValueError):
            decide(snapshot(([1, 2], [plan(1)]), ([2, 3], [plan(1)])), 1)
        with self.assertRaises(ValueError):
            decide(snapshot(([1, 2, 3, 4], [plan(6), dict(plan(1), baseline_s=12)])), 1)

    def test_low_return_is_local_and_adjacent_gains_do_not_count(self):
        before = np.zeros((10, 100), dtype=bool)
        after = before.copy()
        after[0, :50] = True
        after[4:7, :90] = True
        feedback = review([0, 1], before, after, 2, 1)
        self.assertEqual(feedback["realized_rate"], .5)
        self.assertEqual(feedback["action"], "switch_region")
        data = snapshot(([1], [plan(.5, 1)]), ([2, 3, 7], [plan(2)]))
        data["previous"] = feedback
        self.assertEqual(decide(data, 1)["selected"]["component"], 1)
        self.assertEqual(review([0, 1], before, after, 1, 1)["action"], "rescan")

    def test_regression_blocks_automatic_continuation(self):
        a = np.zeros((10, 100), dtype=bool)
        b = a.copy()
        a[7, 1] = True
        b[1, :] = True
        data = snapshot(([0, 2, 5, 8], [plan(1)]))
        data["previous"] = review([1], a, b, 1, 1)
        self.assertEqual(decide(data, 1, goal_percent=50)["action"], "check_fusion")
        with self.assertRaises(ValueError):
            review([1], b, b, 1, 1)


if __name__ == "__main__":
    unittest.main()
