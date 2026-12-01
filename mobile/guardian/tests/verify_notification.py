"""Run against the disposable Android emulator supplied by the guardian CI job."""
import pathlib
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PACKAGE = "kr.schooltap.parent"


def adb(*args, timeout=30):
    return subprocess.check_output(["adb", *args], text=True, timeout=timeout)


def screen():
    adb("shell", "uiautomator", "dump", "/sdcard/guardian-qa.xml")
    return ET.fromstring(adb("exec-out", "cat", "/sdcard/guardian-qa.xml"))


def tap_matching(predicate):
    for _ in range(14):
        tree = screen()
        # A freshly booted Pixel image can show its launcher's ANR over the target activity.
        # Dismiss only that OS dialog. An ANR from SchoolTap still fails the test with diagnostics.
        launcher_anr = any(n.get("resource-id") == "android:id/alertTitle"
                           and n.get("text", "").startswith("Pixel Launcher isn")
                           for n in tree.iter("node"))
        for node in tree.iter("node"):
            close_launcher = launcher_anr and node.get("resource-id") == "android:id/aerr_close"
            if not (close_launcher or predicate(node)):
                continue
            bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
            if bounds:
                left, top, right, bottom = map(int, bounds.groups())
                if right > left and bottom > top:
                    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
                    if close_launcher:
                        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
                        break
                    return
        time.sleep(0.5)
    focus = [line.strip() for line in adb("shell", "dumpsys", "window").splitlines()
             if "mCurrentFocus" in line or "mFocusedApp" in line]
    visible = [(n.get("package"), n.get("text"), n.get("resource-id")) for n in screen().iter("node")]
    crashes = adb("logcat", "-b", "crash", "-d", "-t", "50")
    raise AssertionError(f"Guardian setup control unavailable. {focus} {visible[-16:]} {crashes[-2000:]}")


def main(artifact_dir):
    apk, = pathlib.Path(artifact_dir).glob("*.apk")
    assert adb("shell", "getprop", "ro.kernel.qemu").strip() == "1", "QA expects an emulator"
    adb("install", str(apk))
    adb("shell", "pm", "grant", PACKAGE, "android.permission.POST_NOTIFICATIONS")
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000")
    adb("shell", "wm", "dismiss-keyguard")
    adb("shell", "input", "keyevent", "KEYCODE_MENU")
    launched = adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
    assert "Status: ok" in launched, launched
    tap_matching(lambda node: node.get("resource-id") == PACKAGE + ":id/test_notification")

    for _ in range(12):
        active = adb("shell", "dumpsys", "notification", "--noredact")
        record = next((line for line in active.splitlines()
                       if "NotificationRecord(" in line and "pkg=" + PACKAGE in line
                       and "tag=sample" in line and "channel=schooltap_rides" in line), None)
        if record:
            break
        time.sleep(0.5)
    else:
        raise AssertionError("Android did not post the SchoolTap package's sample notification")
    print("Android notification owner verified: kr.schooltap.parent; channel schooltap_rides")

    # The emulator's notification shade and its accessibility tree vary by image.
    # Exercise the contentIntent retrieved from the app's real Android notification record.
    probe, = pathlib.Path("guardian-probe").glob("*.apk")
    adb("install", "-t", str(probe))
    result = adb("shell", "am", "instrument", "-w",
                 PACKAGE + ".test/" + PACKAGE + ".qa.NotificationProbe", timeout=180)
    if "SCHOOLTAP_QA_OK" not in result:
        raise AssertionError(result[-1800:])
    for phase in ("back", "reopen"):
        adb("shell", "am", "force-stop", PACKAGE)
        result = adb("shell", "am", "instrument", "-w", "-e", "pairingPhase", phase,
                     PACKAGE + ".test/" + PACKAGE + ".qa.NotificationProbe", timeout=90)
        if "SCHOOLTAP_PAIRING_OK" not in result:
            raise AssertionError(result[-1800:])
    print("Guardian home and encrypted device credential survived Back and process restart")
    print("Bundled guardian web home, family switch, checklist, settings and native alert verified")


if __name__ == "__main__":
    main(sys.argv[1])
