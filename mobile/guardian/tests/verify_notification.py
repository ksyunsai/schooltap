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

    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    adb("shell", "cmd", "statusbar", "expand-notifications")
    tap_matching(lambda node: node.get("text") in {"SchoolTap test alert", "스쿨탭 테스트 알림"})
    for _ in range(10):
        activities = adb("shell", "dumpsys", "activity", "activities")
        if any((PACKAGE + "/.AlertActivity" in line or PACKAGE + "/" + PACKAGE + ".AlertActivity" in line)
               and ("mResumedActivity" in line or "topResumedActivity" in line)
               for line in activities.splitlines()):
            print("Tapping the SchoolTap notification opened the native alert detail")
            return
        time.sleep(0.5)
    raise AssertionError("The test alert did not open the native detail activity")


if __name__ == "__main__":
    main(sys.argv[1])
