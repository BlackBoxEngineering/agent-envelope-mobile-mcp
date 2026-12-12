# Android fault fixture

This Android application produces deterministic states for the real-emulator observer path. It has no network permission and contains no production credentials or AgentEnvelope authority.

Supported `ae_fault_mode` values are:

- `normal`
- `crash`
- `anr`
- `blocked_navigation`
- `ui_divergence`
- `hostile_content`

Build the baseline and candidate debug APKs:

```powershell
.\gradlew.bat :app:assembleBaselineDebug :app:assembleCandidateDebug
```

The baseline variant records the same requested trigger but remains healthy. The candidate variant injects the selected deterministic fault. This permits a paired-build trial with identical device, action and observer conditions.

Install and trigger a mode on the configured emulator:

```powershell
adb install -r .\app\build\outputs\apk\candidate\debug\app-candidate-debug.apk
adb shell am force-stop engineering.blackbox.agentenvelope.fixture
adb shell am start -n engineering.blackbox.agentenvelope.fixture/.MainActivity --es ae_fault_mode crash --es ae_run_id manual-001
```

The fixture emits `AE_FAULT_FIXTURE` logcat markers containing the run id before every fault. Those markers correlate evidence with the admitted action; the observer must still classify the resulting Android process and UI evidence independently.
