using DroneOps.API;

internal static class FlightControlChecks
{
    public static void Run()
    {
        var now = DateTimeOffset.Parse("2026-11-04T12:00:00Z");
        var passed = 0;
        void Check(bool value, string name) { if (!value) throw new Exception("FAIL: " + name); Console.WriteLine("PASS: " + name); passed++; }
        FlightControlState Ready(bool armed = false) => new() { Stage = "Ready", EvidenceAt = now, PilotAt = now,
            Evidence = new(Guid.NewGuid(), "PX4", armed, 1, true, true, "hash"), CompiledHash = "hash", UploadVerified = true };
        var scheduled = now.AddMinutes(-10);
        Check(MissionAutomationService.InConfirmationWindow(now, scheduled, now.AddMinutes(10)), "late connection can explicitly consent within the approved flight window");
        Check(MissionAutomationService.InConfirmationWindow(now, now.AddMinutes(6), now.AddMinutes(20)), "pilot can confirm and start early before scheduled start while before end time");
        Check(!MissionAutomationService.InConfirmationWindow(now, scheduled, now), "flight-window expiry remains exclusive");
        var state = Ready(true);
        state.Tick(now, true);
        Check(state.Stage == "Ready" && state.LaunchAt == null, "RC/GCS arming never starts a countdown");
        state = Ready();
        var command = state.Queue("Arm", now);
        state.Complete(command.Id, true, null, now);
        Check(state.Stage == "Arming" && state.LaunchAt == null, "undelivered ARM report cannot start countdown");
        command.DeliveredAt = now;
        state.Evidence = state.Evidence! with { Armed = true };
        state.Complete(command.Id, true, null, now);
        Check(state.Stage == "Countdown" && state.LaunchAt == now, "observed ARM makes the verified mission eligible for immediate scheduled START");
        state.EvidenceAt = now.AddSeconds(9); state.PilotAt = now.AddSeconds(9);
        state.Tick(now.AddSeconds(9), true);
        Check(state.Stage == "Countdown" && state.Pending == null, "countdown does not send start before deadline");
        state.Tick(now.AddSeconds(25), true);
        Check(state.Stage == "Cancelled" && state.LaunchAt == null, "stale FC/pilot cancels countdown");
        state.EvidenceAt = now.AddSeconds(26); state.PilotAt = now.AddSeconds(26);
        state.Tick(now.AddSeconds(26), true);
        Check(state.Stage == "Cancelled", "reconnection never resumes countdown");
        foreach (var cause in new[] { "consent", "pilot", "ground", "navigation", "disarmed" })
        {
            state = Ready(true); state.Stage = "Countdown"; state.LaunchAt = now.AddSeconds(10);
            if (cause == "pilot") state.PilotAt = now.AddSeconds(-16);
            if (cause == "ground") state.Evidence = state.Evidence! with { LandedState = null };
            if (cause == "navigation") state.Evidence = state.Evidence! with { NavigationReady = false };
            if (cause == "disarmed") state.Evidence = state.Evidence! with { Armed = false };
            state.Tick(now, cause != "consent");
            Check(state.Stage == "Cancelled" && state.Pending == null, "countdown fails closed on " + cause);
        }
        state = Ready(); command = state.Queue("Arm", now); command.DeliveredAt = now;
        state.Evidence = state.Evidence! with { Armed = true };
        state.Cancel("Pilot cancelled.");
        state.Complete(command.Id, true, null, now);
        Check(state.Stage == "Cancelled" && state.LaunchAt == null && command.Result == "Unknown", "late ACK cannot undo pilot cancellation");
        state = Ready(); command = state.Queue("Arm", now); command.DeliveredAt = now;
        state.EvidenceAt = now.AddSeconds(8); state.PilotAt = now.AddSeconds(8);
        state.Tick(now.AddSeconds(8), true);
        Check(state.Stage == "Arming" && command.Result == null && state.Pending == command, "arm command stays pending within the 15s WAN window");
        state.EvidenceAt = now.AddSeconds(15); state.PilotAt = now.AddSeconds(15);
        state.Tick(now.AddSeconds(15), true);
        Check(state.Stage == "Unknown" && command.Result == "Unknown" && state.Pending == null, "timeout records unknown outcome without replay");
        state = Ready(); command = state.Queue("Upload", now); command.DeliveredAt = now;
        state.Complete(command.Id, true, "different-hash", now);
        Check(state.Stage == "Unknown", "read-back hash mismatch cannot mark upload ready");
        state = Ready(); state.UploadVerified = false; command = state.Queue("Upload", now); command.DeliveredAt = now;
        state.Complete(command.Id, true, "hash", now);
        Check(state.Stage == "Ready" && state.UploadVerified, "verified upload enables readiness without arming");
        state = Ready(true); command = state.Queue("Disarm", now); command.DeliveredAt = now;
        state.Complete(command.Id, true, null, now);
        Check(state.Stage == "Unknown", "DISARM acknowledgement alone cannot assert disarmed motors");
        state = Ready(false); command = state.Queue("Disarm", now); command.DeliveredAt = now;
        state.Complete(command.Id, true, null, now);
        Check(state.Stage == "Ready" && state.LaunchAt == null, "observed DISARM clears countdown");
        state = Ready(true); state.Stage = "Running"; state.Cancel("Too late.");
        Check(state.Stage == "Running", "cancellation never claims to undo an issued start");
        state = Ready(); state.EvidenceAt = now.AddSeconds(1);
        Check(!state.Fresh(now), "future evidence cannot satisfy freshness");
        state = Ready(); state.PilotAt = now.AddSeconds(1);
        Check(!state.PilotPresent(now), "future pilot timestamp cannot satisfy presence");
        Check(FlightControlService.HasReachedPlannedRoute([1, 3, 4, 5, 6, 7, 8, 10], new HashSet<int>([3, 4, 5, 6, 7, 8, 9]), 0, 10, [], true, true),
            "ArduCopter RTL mission completes when NAV_TAKEOFF is omitted from reached and MISSION_CURRENT resets to 0 on disarm");
        Check(FlightControlService.HasReachedPlannedRoute([1, 3, 4, 5, 6, 7, 8, 10], new HashSet<int>([3, 4, 5, 6, 7, 8, 9]), 0, 9, [], true, true),
            "ArduCopter RTL mission completes when final waypoint before RTL was reached and RTL finished between polls");
        Check(!FlightControlService.HasReachedPlannedRoute([1, 3, 4, 5, 6, 7, 8, 10], new HashSet<int>([3, 4, 5, 7, 8, 9]), 0, 10, [], true, true),
            "RTL mission stays aborted if an intermediate waypoint was skipped");
        Check(!FlightControlService.HasReachedPlannedRoute([1, 3, 4, 5, 6, 7, 8, 10], new HashSet<int>([3, 4, 5, 6, 7, 8]), 0, 10, [], true, true),
            "RTL mission stays aborted if the arrival waypoint before RTL was never reached");
        Check(FlightControlService.HasReachedPlannedRoute([1, 3, 4], new HashSet<int>([3]), 0, 4, [], true, false),
            "Land mission completes when terminal LAND seq was observed in MaxMissionCurrent before disarm reset");
        Check(!FlightControlService.HasReachedPlannedRoute([1, 3, 4], new HashSet<int>([3]), 0, 3, [], true, false),
            "Land mission stays aborted if terminal LAND seq was never reached");
        Console.WriteLine($"Flight control checks passed: {passed}");
    }
}
