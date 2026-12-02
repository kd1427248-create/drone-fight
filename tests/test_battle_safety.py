import time
import unittest

import arena
import battle
import gesture_fly
import plans


class BattleSafetyTest(unittest.TestCase):
    def setUp(self):
        battle.configure_arena(arena.normalize({"preset": "rows8", "spacing": 60}))

    def test_cancel_before_takeoff_does_not_open_a_tello_socket(self):
        runner = battle.BattleRunner.__new__(battle.BattleRunner)
        runner._reset()
        runner.phase = "starting"
        runner.stop_reason = "降参して着陸"
        runner.stop_event.set()
        runner._run()
        self.assertEqual(runner.phase, "landed")
        self.assertIsNone(runner.takeoff_at)
        self.assertIsNone(runner.sock)

    def test_charge_stops_inside_arena_edge(self):
        start = battle.STARTS["A"]
        steps = battle.charge_steps((*start[:2], 80, start[2]), battle.STARTS["B"][:2])
        self.assertIn("forward 120", steps)

    def test_gesture_glides_along_the_nose_and_counts_where_it_went(self):
        stick, pose, motion = battle.gesture_tick((-60, 0, 80, 0), 0, 1, 1.0)
        self.assertEqual(stick, "rc 0 35 0 0")
        self.assertEqual((round(pose[0]), round(pose[1])), (-60 + gesture_fly.ASSUMED, 0))
        self.assertGreater(motion["to"][0], motion["from"][0])  # the opponent sees it moving
        stick, pose, _ = battle.gesture_tick((-60, 0, 80, 0), 1, 0, 1.0)
        self.assertEqual(stick, "rc 35 0 0 0")
        self.assertEqual((round(pose[0]), round(pose[1])), (-60, gesture_fly.ASSUMED))
        # Heading 180: the nose points toward -x, so a forward aim goes that way.
        _, pose, _ = battle.gesture_tick((60, 0, 80, 180), 0, 1, 1.0)
        self.assertEqual((round(pose[0]), round(pose[1])), (60 - gesture_fly.ASSUMED, 0))

    def test_gesture_stops_at_the_edge_and_when_centered(self):
        me = (-60, 0, 80, 0)
        self.assertEqual(battle.gesture_tick(me, 0, 0, 1.0), ("rc 0 0 0 0", me, None))
        self.assertEqual(battle.gesture_tick(me, 0.05, 0.05, 1.0)[0], "rc 0 0 0 0")
        edge = (90, 0, 80, 0)
        self.assertEqual(battle.gesture_tick(edge, 0, 1, 1.0), ("rc 0 0 0 0", edge, None))
        # Backing away from the edge is still allowed.
        self.assertEqual(battle.gesture_tick(edge, 0, -1, 1.0)[0], "rc 0 -35 0 0")
        self.assertTrue(plans.check("gesture\n")["ok"])
        choice = next(c for c in battle.choices() if c["key"] == "mode:6_gesture")
        self.assertTrue(choice["gesture"])
        self.assertIn("gesture", battle.plan_lines("mode", "6_gesture"))

    def test_the_stick_follows_how_far_the_photo_is_from_center(self):
        self.assertEqual(gesture_fly.rc_command(0, 1), "rc 0 35 0 0")
        self.assertEqual(gesture_fly.rc_command(-0.5, 0), "rc -18 0 0 0")
        self.assertEqual(gesture_fly.rc_command(0, 0), "rc 0 0 0 0")
        self.assertEqual(gesture_fly.rc_command("x", 1), "rc 0 0 0 0")
        self.assertEqual(gesture_fly.rc_command(float("nan"), 1), "rc 0 0 0 0")
        self.assertEqual(gesture_fly.label(0.7, 0.7), "前右")
        self.assertEqual(gesture_fly.label(0.1, -1), "後ろ")

    def test_a_stale_aim_reads_as_centered(self):
        aim = gesture_fly.Aim()
        aim.set(1, 0)
        self.assertEqual(aim.get(), (1, 0))
        aim.at = time.monotonic() - 5
        self.assertEqual(aim.get(), (0.0, 0.0))

    def test_switching_away_from_the_gesture_mode_brakes_first(self):
        runner = battle.BattleRunner.__new__(battle.BattleRunner)
        runner._reset()
        sent = []
        runner._raw = sent.append
        runner._stick("rc 20 0 0 0")
        self.assertTrue(runner.sticking)
        runner._stop_stick()
        self.assertEqual(sent[-1], "rc 0 0 0 0")
        self.assertFalse(runner.sticking)
        self.assertIsNone(runner.motion)

if __name__ == "__main__":
    unittest.main()
