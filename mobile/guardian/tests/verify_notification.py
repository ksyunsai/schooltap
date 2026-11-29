"""Run against the disposable Android emulator supplied by the guardian CI job."""
import pathlib
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PACKAGE = "kr.schooltap.parent"


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=30)


def screen():
    adb("shell", "uiautomator", "dump", "/sdcard/guardian-qa.xml")
    return ET.fromstring(adb("exec-out", "cat", "/sdcard/guardian-qa.xml"))


def tap_matching(predicate):
    for _ in range(8):
        for node in screen().iter("node"):
            if not predicate(node):
                continue
            bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
            if bounds:
                left, top, right, bottom = map(int, bounds.groups())
                if right > left and bottom > top:
                    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
                    return
        time.sleep(0.5)
    raise AssertionError("Expected visible Android UI control was not found")


def main(artifact_dir):
    apk, = pathlib.Path(artifact_dir).glob("*.apk")
    assert adb("shell", "getprop", "ro.kernel.qemu").strip() == "1", "QA expects an emulator"
    adb("install", str(apk))
    adb("shell", "pm", "grant", PACKAGE, "android.permission.POST_NOTIFICATIONS")
    adb("shell", "wm", "dismiss-keyguard")
    adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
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
                 PACKAGE + ".test/" + PACKAGE + ".qa.NotificationProbe")
    if "SCHOOLTAP_QA_OK" not in result:
        raise AssertionError(result[-1800:])
    print("Android notification contentIntent launched native AlertActivity")


if __name__ == "__main__":
    main(sys.argv[1])
